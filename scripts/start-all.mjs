// 一键启动 QQ 小肥鱼（幂等：已经在跑的部分自动跳过，重复双击不会起第二份）
// 由 start-all-hidden.vbs 以隐藏窗口调用。
//
// 正确的启动顺序（2026-11-03 修订）：
//   QQ.exe        →  QQ 客户端本体，SnowLuma 是靠注入它来挂钩的，没有 QQ 就没有 3000/3001
//   SnowLuma      →  Hook 宿主 + OneBot 网关（自带 node.exe，必须用它自己那个，别用 DSH 的 node）
//                    5099 = WebUI（一起就是就绪信号），3000/3001 = OneBot HTTP/WS
//   gsv-server    →  GPT-SoVITS api_v2，9880（语音克隆）
//   guard.mjs     →  看门狗，它自己拉 bridge.js，3100
//
// 幂等判断用「端口 + 进程可执行路径」双保险：SnowLuma 只要 WebUI 5099 在监听就不再起第二份，
// 因为两份会抢 3000/3001 报 EADDRINUSE，抢输的那份会让 bridge 连不上、看起来像「一直在闪」。
import net from 'node:net';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { guardAlreadyRunning } from '../guard.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const NODE = process.execPath;
const LOG = path.join(ROOT, 'state', 'start-all.log');
const localConfig = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8').replace(/^\uFEFF/, '')) ?? {}; }
  catch { return {}; }
})();
const port = Number(localConfig.consolePort);
const bridgePort = Number.isInteger(port) && port > 0 && port <= 65535 ? port : 3100;
const SNOWLUMA_DIR = process.env.SNOWLUMA_HOME || localConfig.snowluma?.homeDir || 'E:\\SnowLuma';
const SNOWLUMA_NODE = path.join(SNOWLUMA_DIR, 'node.exe');
const QQ_EXE = 'E:\\QQNT\\QQ.exe';

// 【2026-11-17】PowerShell 统一走 pwsh 7：
//   5.1 的控制台是 GBK，读没有 BOM 的中文 .ps1 会按 ANSI 解析直接语法报错，
//   输出中文也全是乱码；pwsh 7 默认 UTF-8，不需要 BOM。
//   ⚠ C:\Users\...\WindowsApps\pwsh.exe 是 Store 的应用执行别名（特殊重解析点），
//   fs.existsSync 对它恒返回 false，所以只能真跑一次来判断，别用存在性探测。
const PS_EXE = (() => {
  if (process.env.PWSH_EXE) return process.env.PWSH_EXE;
  const classic = 'C:\\Program Files\\PowerShell\\7\\pwsh.exe';
  try { if (fs.existsSync(classic)) return classic; } catch { /* 忽略无权限 */ }
  try {
    const probe = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', 'exit 0'],
      { windowsHide: true, timeout: 8000, stdio: 'ignore' });
    if (probe.status === 0) return 'pwsh';
  } catch { /* 没装 pwsh 就回退 */ }
  return 'pwsh';
})();

// 所有 -Command 调用都带上：pwsh 重定向到管道时 [Console]::OutputEncoding 跟系统 OEM
// 代码页（中文 Windows = 936/GBK），node 按 utf8 解码会把中文读成乱码，含中文的路径/命令行尤其明显。
const PS_PRELUDE = '[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false); ';

function log(msg) {
  const line = `[${new Date().toLocaleString('sv-SE')}] ${msg}`;
  try { fs.appendFileSync(LOG, line + '\n', 'utf8'); } catch { /* ignore */ }
  console.log(line);
}

function isOpen(port, host = '127.0.0.1', timeout = 700) {
  return new Promise((resolve) => {
    const sock = net.connect({ port, host });
    let settled = false;
    const done = (v) => { if (!settled) { settled = true; sock.destroy(); resolve(v); } };
    sock.setTimeout(timeout);
    sock.once('connect', () => done(true));
    sock.once('timeout', () => done(false));
    sock.once('error', () => done(false));
  });
}

async function waitPort(port, ms = 30000, step = 800) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await isOpen(port)) return true;
    await new Promise((r) => setTimeout(r, step));
  }
  return false;
}

/** 用 PowerShell 查进程：按名字或按可执行路径（相对路径启动的进程只能靠路径认出来） */
function psCount(script) {
  try {
    const out = execFileSync(PS_EXE, ['-NoProfile', '-NonInteractive', '-Command', PS_PRELUDE + script], {
      encoding: 'utf8', timeout: 15000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore']
    });
    return Number(String(out).trim()) || 0;
  } catch { return 0; }
}

function spawnHidden(cmd, args, cwd, label, logPath) {
  const stdio = logPath ? ['ignore', 'ignore', 'ignore'] : 'ignore';
  const child = spawn(cmd, args, { cwd, windowsHide: true, stdio, detached: true });
  child.once('error', (error) => log(`启动 ${label} 失败：${error.message}`));
  child.once('spawn', () => log(`启动 ${label} pid=${child.pid}`));
  child.unref();
  return child;
}

/** 启动 console 程序并真正隐藏窗口（QQ/DSH 这种 GUI 程序用上面的 spawnHidden 就行）。
 *  【2026-11-17】不能用 spawn + detached:true：Windows 上 DETACHED_PROCESS 会给 console
 *  程序单独开一个新控制台，和 windowsHide(CREATE_NO_WINDOW) 冲突时前者赢 —— 结果就是
 *  每拉一次 ComfyUI 就闪一个黑框。改走 Start-Process -WindowStyle Hidden：
 *  进程独立、窗口不显示，也不需要 detached。 */
function spawnHiddenConsole(exe, args, cwd, label) {
  const q = (s) => `'${String(s).replace(/'/g, "''")}'`;
  const argList = `@(${args.map((arg) => q(`"${arg}"`)).join(', ')})`;
  const script = `$p = Start-Process -FilePath ${q(exe)} -ArgumentList ${argList} -WorkingDirectory ${q(cwd)} -WindowStyle Hidden -PassThru; $p.Id`;
  try {
    const out = execFileSync(PS_EXE, ['-NoProfile', '-NonInteractive', '-Command', PS_PRELUDE + script], {
      encoding: 'utf8', timeout: 20_000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
    });
    const pid = Number(String(out).trim()) || 0;
    log(`启动 ${label} pid=${pid}（窗口已隐藏）`);
    return pid;
  } catch (error) {
    log(`启动 ${label} 失败：${error?.message ?? error}`);
    return 0;
  }
}

// 0) QQ 客户端本体 —— 没它 SnowLuma 注入不了，OneBot 网关就永远不开
const qqRunning = psCount("(Get-Process QQ -ErrorAction SilentlyContinue | Measure-Object).Count");
if (qqRunning > 0) {
  log(`QQ 已在运行（${qqRunning} 个进程），跳过`);
} else if (!fs.existsSync(QQ_EXE)) {
  log(`没找到 ${QQ_EXE}，QQ 起不来（SnowLuma 也就挂不上）`);
} else {
  spawnHidden(QQ_EXE, [], 'E:\\QQNT', 'QQ.exe');
  log('等 QQ 起来（auto-login 一般 5~20 秒）…');
  for (let i = 0; i < 30; i++) {
    if (psCount("(Get-Process QQ -ErrorAction SilentlyContinue | Measure-Object).Count") > 0) break;
    await new Promise((r) => setTimeout(r, 1000));
  }
}

// 1) SnowLuma —— 单实例只看 5099（WebUI 一起来就监听；3000/3001 要等账号挂上 QQ 才开）
if (await isOpen(5099)) {
  log('5099 已监听，SnowLuma 跳过（已有实例）');
} else if (!fs.existsSync(SNOWLUMA_NODE)) {
  log(`没找到 ${SNOWLUMA_NODE}，SnowLuma 起不来`);
} else {
  // SnowLuma 是 console 程序：用 spawnHidden(detached) 会给它开新控制台（它再 inherit 给 hook 子进程，
  // 就是一个 WindowsTerminal 黑框）。改走 Start-Process -WindowStyle Hidden，父进程无控制台，子进程也就没有。
  spawnHiddenConsole(SNOWLUMA_NODE, [path.join(SNOWLUMA_DIR, 'index.mjs')], SNOWLUMA_DIR, 'SnowLuma');
  const up = await waitPort(5099, 30000);
  log(up ? 'SnowLuma WebUI 就绪（5099）' : 'SnowLuma 30 秒内没起来（看 E:\\SnowLuma\\logs）');
  if (up) {
    const acc = await waitPort(3000, 180000, 1500);
    log(acc ? 'QQ 账号已挂上（3000 已监听）' : 'QQ 账号 180 秒没挂上：多半是 QQ 没登录 / hookAutoLoad 关了');
  }
}

// 1.5) 藏黑框守护：SnowLuma 的 index.mjs 起来后会**再 spawn 一个自己**（hook 宿主），
//      那个子进程带自己的控制台窗口（标题 E:\SnowLuma\node.exe），我们 spawn 时的
//      windowsHide 管不到它。hide-console-watch.ps1 常驻轮询，按标题精确匹配后 SW_HIDE。
//      它自己用 state/hide-console.pid 做单实例，重复调用不会堆一堆。
// 注意 -notmatch 'Get-CimInstance'：这条查询自己的命令行里也带 hide-console-watch.ps1，
// 不排掉就会永远数到自己（恒 >=1），于是 hider 一次都不会被拉起来——踩过。
const hiderAlive = psCount("(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match 'hide-console-watch\.ps1' -and $_.CommandLine -notmatch 'Get-CimInstance' } | Measure-Object).Count");
if (hiderAlive > 0) log(`hide-console 已在跑（${hiderAlive} 个），不重复起`);
// 走计划任务：从这里直接 spawn 的 powershell 会被连带结束（连脚本第一行都跑不到），
// 放进任务里，父级是任务调度服务，不受 start-all 退出影响。
else { spawnHidden('schtasks.exe', ['/run', '/tn', 'QQBridge-HideConsole'], ROOT, 'hide-console-task'); }

// 2) GPT-SoVITS —— 走计划任务 QQBridge-TTS，不再用 gsv-server.ps1 那个 while 守护。
//    守护的老毛病：多个实例同时 Tee-Object -Append 同一个日志会撞锁静默失败，
//    于是「看起来没在跑」，而且它自己一旦卡在某个分支，端口永远起不来、还不报错。
//    计划任务由服务端直接 CreateProcess，脱离任何 shell 的进程树，也不会有黑框。
//    api_v2 加载模型要 30~60 秒，所以这里起完只等 25 秒确认「任务跑起来了」，
//    真正的端口就绪由后面的桥接自己重连（克隆失败会回退 edge，不会哑）。
const gsvCommand = String.raw`^\s*"?F:\\tts\\gsv\\Scripts\\python\.exe"?\s+"?(?:F:\\tts\\GPT-SoVITS-main\\|\.\\)?api_v2\.py"?(?:\s|$)`;
const apiAlive = psCount(String.raw`(Get-CimInstance Win32_Process -Filter "Name='python.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine.Replace('/', '\') -match '${gsvCommand}' } | Measure-Object).Count`);
// 2026-12-02：默认不再预启动。爸爸要求「平时关着，用的时候再起，省显存」。
// api_v2 常驻要 2GB，而现在 src/voice-ensure.js 会在真正合成前按需拉起
// （实测冷启动 6~17 秒），代价远小于让 2GB 显存在空闲时白占着。
// 仍想开机预热的话：set GSV_PREWARM=1 再跑 start-all。
if (await isOpen(15080)) log('15080 已监听，GPT-SoVITS 跳过');
else if (apiAlive > 0) log(`api_v2 已在跑（${apiAlive} 个）但 15080 还没起来，可能在加载模型，不重复起`);
else if (process.env.GSV_PREWARM === '1') {
  spawnHidden('schtasks.exe', ['/run', '/tn', 'QQBridge-TTS'], ROOT, 'tts-task');
  log('已触发计划任务 QQBridge-TTS（GSV_PREWARM=1 预启动；模型加载 30~60 秒）');
} else {
  log('GPT-SoVITS 不预启动：按需唤醒（首次合成冷启动 6~17 秒），省 2GB 显存');
}

// 2.9) SnowLuma SDK 固定补丁（2026-12-04 加·拆雷）
//   起因：@snowluma/sdk 发布包里 dist 的相对导入缺 .js 扩展名，纯 Node ESM 解析不了
//   （实测报 ERR_MODULE_NOT_FOUND: ...\@snowluma\sdk\dist\client\api-client）。
//   package.json 的 postinstall 本来会补，但「npm install <某个包>」重装 @snowluma 之后
//   根项目 postinstall 不一定跟着跑，dist 回到裸状态 → 桥接每次启动 code=1、guard 每 2 秒
//   重拉、日志刷满、QQ 直接断十来分钟（2026-12-04 真踩过）。
//   补丁脚本是幂等的（已打过会输出「修补了 0 个文件」），所以每次启动前无脑补一次，约 200ms。
//   必须放在 guard 之前：guard 一起来就立刻拉 bridge，晚一步就白等一轮。
try {
  const r = spawnSync(NODE, [path.join(ROOT, 'scripts', 'patch-snowluma-sdk.mjs')], {
    cwd: ROOT, encoding: 'utf8', timeout: 30000, windowsHide: true,
  });
  const out = String(r.stdout || '').trim().split(/\r?\n/).filter(Boolean);
  const tailLine = out.length ? out[out.length - 1] : '';
  const errLine = String(r.stderr || '').trim().split(/\r?\n/).filter(Boolean)[0] || '';
  if (r.status === 0) log('snowluma SDK 补丁就绪' + (tailLine ? '（' + tailLine + '）' : ''));
  else log('⚠️ snowluma SDK 补丁失败（code=' + (r.status ?? 'null') + '）：' + (tailLine || errLine || '无输出'));
} catch (e) {
  log('⚠️ snowluma SDK 补丁跑不起来：' + (e?.message ?? e));
}

// 3) guard（它自己会拉 bridge，并且有单实例锁 + 端口探测，重复起不会双开）
if (guardAlreadyRunning()) log('本项目守护已运行');
else spawnHiddenConsole(NODE, [path.join(ROOT, 'guard.mjs')], ROOT, 'guard.mjs');

// 3.5) GSV 空闲回收（2026-12-08 改）：不再由这里拉 gsv-idle.mjs 常驻。
//      主人要求「TTS 不要常驻」——回收搬进桥接进程（src/voice-ensure.js 的 armVoiceIdleStop），
//      每次合成后重排计时，默认 2 分钟没人用就优雅停 api_v2（配置 socialV2.voice.tts.idleStopMinutes）。
const idleAlive = psCount(String.raw`(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine -match 'gsv-idle\.mjs' } | Measure-Object).Count`);
if (idleAlive > 0) log(`GSV 空闲管家已在跑（${idleAlive} 个）`);
else log('未发现 gsv-idle，TTS 回收由桥接内置计时器负责（默认 2 分钟）');

// 3.6) ComfyUI 软管家（2026-11-29）：出完图空闲 5 分钟就把模型卸掉，省显存和 RAM，
//      用 /queue 判忙闲，正在出图不会被打断。comfy_ctl.py 不带单实例锁，所以先查进程再起。
const COMFY_CTL = 'E:/program/tools/comfy_ctl.py';
const PYTHONW = path.join(process.env.USERPROFILE || 'C:/Users/TaiNiu', '.dsh', 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'python', 'pythonw.exe');
if (!fs.existsSync(COMFY_CTL) || !fs.existsSync(PYTHONW)) log('ComfyUI 软管家：comfy_ctl.py 或 pythonw 不存在，跳过');
else {
  const ctlAlive = psCount(String.raw`(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine -match 'comfy_ctl\.py\s+daemon' } | Measure-Object).Count`);
  if (ctlAlive > 0) log(`ComfyUI 软管家已在跑（${ctlAlive} 个）`);
  else spawnHidden(PYTHONW, [COMFY_CTL, 'daemon', '--idle', '300', '--floor', '2500'], ROOT, 'comfy-ctl');
}

// 3.7) LoRA 常驻建表（2026-12-03）：每 20 秒看一次 LoRA 目录指纹，变了才真正建表。
//      原来靠计划任务 QQBridge-LoraWatch 每 5 分钟跑一次 --once（已删除），
//      爸爸要求改成常驻、跟着「启动全部」一起起，跟着 stop-all 一起停。
//      幂等判据与 --once 手工补跑区分开：命令行里有 lora_watch.py 且没有 --once 才算本守护。
const LORA_WATCH = path.join(ROOT, 'tools', 'lora_watch.py');
const TTS_PYTHONW = 'F:\\tts\\venv\\Scripts\\pythonw.exe';
// pythonw 没有控制台，spawn 不闪黑框，也不会像 node 那样被连带起新窗口。
const loraWatchExe = fs.existsSync(TTS_PYTHONW) ? TTS_PYTHONW : PYTHONW;
const loraWatchAlive = psCount(String.raw`(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine -match 'lora_watch\.py' -and $_.CommandLine -notmatch '--once' -and $_.CommandLine -notmatch 'Get-CimInstance' } | Measure-Object).Count`);
if (!fs.existsSync(LORA_WATCH)) log('LoRA 常驻建表：tools/lora_watch.py 不存在，跳过');
else if (!fs.existsSync(loraWatchExe)) log(`LoRA 常驻建表：找不到 pythonw（${loraWatchExe}），跳过`);
else if (loraWatchAlive > 0) log(`LoRA 常驻建表已在跑（${loraWatchAlive} 个）`);
else spawnHidden(loraWatchExe, [LORA_WATCH], ROOT, 'lora-watch');

// 6) DSH（DeepSeek Harness）—— AI 宿主本体。只负责「没在跑就拉起来」，已经在跑就跳过。
//    ⚠ 重启 DSH 等于杀掉当前 AI 会话，所以这一条只在 start 里做幂等拉起；
//    restart-all 默认不碰它，要真重启必须显式 --with-dsh。
const DSH_EXE = path.join(process.env.LOCALAPPDATA || 'C:\\Users\\TaiNiu\\AppData\\Local',
  'Programs', 'DeepSeek Harness', 'DeepSeek Harness.exe');
const dshAlive = psCount("(Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'DeepSeek Harness.exe' } | Measure-Object).Count");
if (dshAlive > 0) {
  log(`DSH 已在运行（${dshAlive} 个进程），跳过`);
} else if (!fs.existsSync(DSH_EXE)) {
  log(`没找到 ${DSH_EXE}，DSH 起不来`);
} else {
  spawnHidden(DSH_EXE, [], path.dirname(DSH_EXE), 'DSH');
  log('DSH 已拉起（窗口出现要几秒；它起来后会自动把 MCP 子进程一起带起来）');
}

// ComfyUI 由守护统一启动，可以与 DSH 启动同时等待。
const [bridgeUp, comfyUp] = await Promise.all([waitPort(bridgePort, 35000), waitPort(8188, 120000, 2000)]);
log(bridgeUp ? `桥接控制台已监听（${bridgePort}）` : `桥接控制台未就绪（${bridgePort}），查看 state/guard.log`);
log(comfyUp ? 'ComfyUI 就绪（8188）' : 'ComfyUI 未监听 8188，查看 state/guard.log');
log('启动流程结束');
