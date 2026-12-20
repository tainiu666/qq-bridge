// scripts/start-lifecycle.mjs
// QQ 小肥鱼启动流程的纯编排模块。
// 不在导入时做任何 I/O：进程、端口、文件、日志与时钟都由 start-all.mjs 通过 deps 注入。
// 顺序、就绪等待、已运行跳过、缺失/超时/失败处理与日志文案全部集中在这里。
import path from 'node:path';

export const START_PORTS = Object.freeze({
  qqAccount: 3000,
  snowLumaWebUi: 5099,
  gsv: 15080,
  defaultBridge: 3100,
  comfyUi: 8188,
});

export const DEFAULT_BRIDGE_PORT = START_PORTS.defaultBridge;

export const START_WAITS = Object.freeze({
  qqSpawnChecks: 30,
  qqSpawnStepMs: 1000,
  snowLumaWebUi: Object.freeze({ timeoutMs: 30000, stepMs: 800 }),
  qqAccount: Object.freeze({ timeoutMs: 180000, stepMs: 1500 }),
  bridge: Object.freeze({ timeoutMs: 35000, stepMs: 800 }),
  comfyUi: Object.freeze({ timeoutMs: 120000, stepMs: 2000 }),
});

export const PS_PRELUDE = '[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false); ';

const QQ_EXE = 'E:\\QQNT\\QQ.exe';
const QQ_CWD = 'E:\\QQNT';
const SNOWLUMA_FALLBACK_DIR = 'E:\\SnowLuma';
const COMFY_CTL = 'E:/program/tools/comfy_ctl.py';
const TTS_PYTHONW = 'F:\\tts\\venv\\Scripts\\pythonw.exe';

const QQ_QUERY = "(Get-Process QQ -ErrorAction SilentlyContinue | Measure-Object).Count";
const HIDER_QUERY = "(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match 'hide-console-watch\.ps1' -and $_.CommandLine -notmatch 'Get-CimInstance' } | Measure-Object).Count";
const GSV_COMMAND = String.raw`^\s*"?F:\\tts\\gsv\\Scripts\\python\.exe"?\s+"?(?:F:\\tts\\GPT-SoVITS-main\\|\.\\)?api_v2\.py"?(?:\s|$)`;
const GSV_QUERY = String.raw`(Get-CimInstance Win32_Process -Filter "Name='python.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine.Replace('/', '\') -match '${GSV_COMMAND}' } | Measure-Object).Count`;
const IDLE_QUERY = String.raw`(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine -match 'gsv-idle\.mjs' } | Measure-Object).Count`;
const COMFY_CTL_QUERY = String.raw`(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine -match 'comfy_ctl\.py\s+daemon' } | Measure-Object).Count`;
const LORA_WATCH_QUERY = String.raw`(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine -match 'lora_watch\.py' -and $_.CommandLine -notmatch '--once' -and $_.CommandLine -notmatch 'Get-CimInstance' } | Measure-Object).Count`;
function buildRefsWatchQuery(root) {
  const script = String(root ?? '').replace(/'/g, "''") + '\\tools\\refs_watch.py';
  return String.raw`(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine.Replace('/', '\') -match [regex]::Escape('${script}') -and $_.CommandLine -notmatch '--once' -and $_.CommandLine -notmatch 'Get-CimInstance' } | Measure-Object).Count`;
}
const DSH_QUERY = "(Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'DeepSeek Harness.exe' } | Measure-Object).Count";

function errorText(error) { return error?.message ?? String(error); }
const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function resolveBridgePort(config) {
  const port = Number(config?.consolePort);
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : DEFAULT_BRIDGE_PORT;
}

// 启动器和重启验收共用同一个预热开关。默认由首条语音请求唤醒服务。
export function shouldPrewarmGsv(env) {
  return env?.GSV_PREWARM === '1';
}

export async function waitForPort({ port, timeoutMs = 30000, intervalMs = 800, isOpen, sleep = defaultSleep, now = Date.now }) {
  const end = now() + timeoutMs;
  while (now() < end) {
    let open = false;
    try { open = Boolean(await isOpen(port)); } catch { open = false; }
    if (open) return true;
    await sleep(intervalMs);
  }
  return false;
}

function psCount(deps, script) {
  try {
    const out = deps.execFileSync(deps.psExe, ['-NoProfile', '-NonInteractive', '-Command', PS_PRELUDE + script], {
      encoding: 'utf8', timeout: 15000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore']
    });
    return Number(String(out).trim()) || 0;
  } catch { return 0; }
}

function spawnHidden(deps, cmd, args, cwd, label, logPath) {
  const stdio = logPath ? ['ignore', 'ignore', 'ignore'] : 'ignore';
  let child;
  try {
    child = deps.spawn(cmd, args, { cwd, windowsHide: true, stdio, detached: true });
  } catch (error) {
    deps.log(`启动 ${label} 失败：${error?.message ?? error}`);
    return null;
  }
  child.once('error', (error) => deps.log(`启动 ${label} 失败：${error?.message ?? error}`));
  child.once('spawn', () => deps.log(`启动 ${label} pid=${child.pid}`));
  if (typeof child.unref === 'function') child.unref();
  return child;
}

function spawnHiddenConsole(deps, exe, args, cwd, label) {
  const q = (s) => `'${String(s).replace(/'/g, "''")}'`;
  const argList = `@(${args.map((arg) => q(`"${arg}"`)).join(', ')})`;
  const script = `$p = Start-Process -FilePath ${q(exe)} -ArgumentList ${argList} -WorkingDirectory ${q(cwd)} -WindowStyle Hidden -PassThru; $p.Id`;
  try {
    const out = deps.execFileSync(deps.psExe, ['-NoProfile', '-NonInteractive', '-Command', PS_PRELUDE + script], {
      encoding: 'utf8', timeout: 20_000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
    });
    const pid = Number(String(out).trim()) || 0;
    deps.log(`启动 ${label} pid=${pid}（窗口已隐藏）`);
    return { ok: true, pid };
  } catch (error) {
    deps.log(`启动 ${label} 失败：${error?.message ?? error}`);
    return { ok: false, pid: 0 };
  }
}

function applySdkPatch(deps) {
  try {
    const r = deps.spawnSync(deps.nodeExe, [path.join(deps.root, 'scripts', 'patch-snowluma-sdk.mjs')], {
      cwd: deps.root, encoding: 'utf8', timeout: 30000, windowsHide: true,
    });
    const out = String(r.stdout || '').trim().split(/\r?\n/).filter(Boolean);
    const tailLine = out.length ? out[out.length - 1] : '';
    const errLine = String(r.stderr || '').trim().split(/\r?\n/).filter(Boolean)[0] || '';
    if (r.status === 0) deps.log('snowluma SDK 补丁就绪' + (tailLine ? '（' + tailLine + '）' : ''));
    else deps.log('⚠️ snowluma SDK 补丁失败（code=' + (r.status ?? 'null') + '）：' + (tailLine || errLine || '无输出'));
    return { status: r.status === 0 ? 'ready' : 'failed', code: r.status ?? null };
  } catch (error) {
    deps.log('⚠️ snowluma SDK 补丁跑不起来：' + errorText(error));
    return { status: 'failed', error: errorText(error) };
  }
}

async function collectStage(stages, key, deps, fn) {
  let result;
  try {
    result = await fn();
  } catch (error) {
    const detail = errorText(error);
    deps.log(`⚠️ 启动阶段 ${key} 失败：${detail}`);
    result = { status: 'failed', detail };
  }
  stages[key] = result ?? { status: 'done' };
  return result;
}

async function waitReady(waiters, key) {
  try { return Boolean(await waiters?.[key]?.()); } catch { return false; }
}

async function checkPort(isOpen, port) {
  try { return Boolean(await isOpen(port)); } catch { return false; }
}

export async function runStartLifecycle(deps) {
  const { root, nodeExe, psExe, log, pathExists, execFileSync, spawnSync, spawn, isOpen, guardAlreadyRunning, sleep } = deps;
  const config = deps.config ?? {};
  const env = deps.env ?? {};
  const waiters = deps.waiters ?? {};
  const bridgePort = resolveBridgePort(config);
  const snowLumaDir = env.SNOWLUMA_HOME || config.snowluma?.homeDir || SNOWLUMA_FALLBACK_DIR;
  const snowLumaNode = path.join(snowLumaDir, 'node.exe');
  const snowLumaIndex = path.join(snowLumaDir, 'index.mjs');
  const pythonw = path.join(env.USERPROFILE || 'C:/Users/TaiNiu', '.dsh', 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'python', 'pythonw.exe');
  const dshExe = path.join(env.LOCALAPPDATA || 'C:\\Users\\TaiNiu\\AppData\\Local', 'Programs', 'DeepSeek Harness', 'DeepSeek Harness.exe');
  const loraWatch = path.join(root, 'tools', 'lora_watch.py');
  const refsWatch = path.join(root, 'tools', 'refs_watch.py');
  const patchScript = path.join(root, 'scripts', 'patch-snowluma-sdk.mjs');
  const guardScript = path.join(root, 'guard.mjs');
  const safeDeps = { root, nodeExe, psExe, log, execFileSync, spawnSync, spawn };
  const exists = (target) => {
    try { return Boolean(pathExists(target)); } catch { return false; }
  };
  const stages = {};

  await collectStage(stages, 'qq', safeDeps, async () => {
    const qqRunning = psCount(safeDeps, QQ_QUERY);
    if (qqRunning > 0) {
      log(`QQ 已在运行（${qqRunning} 个进程），跳过`);
      return { status: 'skipped', processes: qqRunning };
    }
    if (!exists(QQ_EXE)) {
      log(`没找到 ${QQ_EXE}，QQ 起不来（SnowLuma 也就挂不上）`);
      return { status: 'missing', path: QQ_EXE };
    }
    const child = spawnHidden(safeDeps, QQ_EXE, [], QQ_CWD, 'QQ.exe');
    if (!child) return { status: 'failed' };
    log('等 QQ 起来（auto-login 一般 5~20 秒）…');
    let confirmed = false;
    for (let i = 0; i < START_WAITS.qqSpawnChecks; i++) {
      if (psCount(safeDeps, QQ_QUERY) > 0) { confirmed = true; break; }
      await sleep(START_WAITS.qqSpawnStepMs);
    }
    return { status: 'started', confirmed };
  });

  await collectStage(stages, 'snowLuma', safeDeps, async () => {
    if (await checkPort(isOpen, START_PORTS.snowLumaWebUi)) {
      log('5099 已监听，SnowLuma 跳过（已有实例）');
      return { status: 'skipped', webUiReady: true, accountReady: null };
    }
    if (!exists(snowLumaNode)) {
      log(`没找到 ${snowLumaNode}，SnowLuma 起不来`);
      return { status: 'missing', path: snowLumaNode, webUiReady: null, accountReady: null };
    }
    const launched = spawnHiddenConsole(safeDeps, snowLumaNode, [snowLumaIndex], snowLumaDir, 'SnowLuma');
    const up = await waitReady(waiters, 'snowLumaWebUi');
    log(up ? 'SnowLuma WebUI 就绪（5099）' : 'SnowLuma 30 秒内没起来（看 E:\\SnowLuma\\logs）');
    let acc = null;
    if (up) {
      acc = await waitReady(waiters, 'qqAccount');
      log(acc ? 'QQ 账号已挂上（3000 已监听）' : 'QQ 账号 180 秒没挂上：多半是 QQ 没登录 / hookAutoLoad 关了');
    }
    return { status: launched.ok || up ? 'started' : 'failed', webUiReady: up, accountReady: acc };
  });

  await collectStage(stages, 'hideConsole', safeDeps, async () => {
    const hiderAlive = psCount(safeDeps, HIDER_QUERY);
    if (hiderAlive > 0) {
      log(`hide-console 已在跑（${hiderAlive} 个），不重复起`);
      return { status: 'skipped', processes: hiderAlive };
    }
    const child = spawnHidden(safeDeps, 'schtasks.exe', ['/run', '/tn', 'QQBridge-HideConsole'], root, 'hide-console-task');
    return { status: child ? 'started' : 'failed' };
  });

  await collectStage(stages, 'gsv', safeDeps, async () => {
    const apiAlive = psCount(safeDeps, GSV_QUERY);
    if (await checkPort(isOpen, START_PORTS.gsv)) {
      log('15080 已监听，GPT-SoVITS 跳过');
      return { status: 'skipped', reason: 'port', processes: apiAlive };
    }
    if (apiAlive > 0) {
      log(`api_v2 已在跑（${apiAlive} 个）但 15080 还没起来，可能在加载模型，不重复起`);
      return { status: 'skipped', reason: 'loading', processes: apiAlive };
    }
    if (shouldPrewarmGsv(env)) {
      const child = spawnHidden(safeDeps, 'schtasks.exe', ['/run', '/tn', 'QQBridge-TTS'], root, 'tts-task');
      if (!child) return { status: 'failed' };
      log('已触发计划任务 QQBridge-TTS（GSV_PREWARM=1 预启动；模型加载 30~60 秒）');
      return { status: 'started' };
    }
    log('GPT-SoVITS 不预启动：按需唤醒（首次合成冷启动 6~17 秒），省 2GB 显存');
    return { status: 'disabled' };
  });

  await collectStage(stages, 'snowLumaSdkPatch', safeDeps, async () => applySdkPatch(safeDeps));

  await collectStage(stages, 'guard', safeDeps, async () => {
    let running = false;
    let checkError = null;
    try { running = Boolean(guardAlreadyRunning()); } catch (error) { checkError = errorText(error); }
    if (running) {
      log('本项目守护已运行');
      return { status: 'skipped' };
    }
    if (checkError) log(`检查 guard.mjs 失败：${checkError}，尝试拉起`);
    const launched = spawnHiddenConsole(safeDeps, nodeExe, [guardScript], root, 'guard.mjs');
    return { status: launched.ok ? 'started' : 'failed', ...(checkError ? { checkError } : {}) };
  });

  await collectStage(stages, 'gsvIdle', safeDeps, async () => {
    const idleAlive = psCount(safeDeps, IDLE_QUERY);
    if (idleAlive > 0) {
      log(`GSV 空闲管家已在跑（${idleAlive} 个）`);
      return { status: 'present', processes: idleAlive };
    }
    log('未发现 gsv-idle，TTS 回收由桥接内置计时器负责（默认 2 分钟）');
    return { status: 'absent' };
  });

  await collectStage(stages, 'comfyCtl', safeDeps, async () => {
    if (!exists(COMFY_CTL) || !exists(pythonw)) {
      log('ComfyUI 软管家：comfy_ctl.py 或 pythonw 不存在，跳过');
      return { status: 'missing' };
    }
    const ctlAlive = psCount(safeDeps, COMFY_CTL_QUERY);
    if (ctlAlive > 0) {
      log(`ComfyUI 软管家已在跑（${ctlAlive} 个）`);
      return { status: 'skipped', processes: ctlAlive };
    }
    const child = spawnHidden(safeDeps, pythonw, [COMFY_CTL, 'daemon', '--idle', '300', '--floor', '2500'], root, 'comfy-ctl');
    return { status: child ? 'started' : 'failed' };
  });

  await collectStage(stages, 'loraWatch', safeDeps, async () => {
    const loraWatchExe = exists(TTS_PYTHONW) ? TTS_PYTHONW : pythonw;
    const loraWatchAlive = psCount(safeDeps, LORA_WATCH_QUERY);
    if (!exists(loraWatch)) {
      log('LoRA 常驻建表：tools/lora_watch.py 不存在，跳过');
      return { status: 'missing', path: loraWatch };
    }
    if (!exists(loraWatchExe)) {
      log(`LoRA 常驻建表：找不到 pythonw（${loraWatchExe}），跳过`);
      return { status: 'missing', path: loraWatchExe };
    }
    if (loraWatchAlive > 0) {
      log(`LoRA 常驻建表已在跑（${loraWatchAlive} 个）`);
      return { status: 'skipped', processes: loraWatchAlive };
    }
    const child = spawnHidden(safeDeps, loraWatchExe, [loraWatch], root, 'lora-watch');
    return { status: child ? 'started' : 'failed' };
  });

  await collectStage(stages, 'refsWatch', safeDeps, async () => {
    const refsWatchExe = exists(TTS_PYTHONW) ? TTS_PYTHONW : pythonw;
    if (!exists(refsWatch)) {
      log('参考索引监听：tools/refs_watch.py 不存在，跳过');
      return { status: 'missing', path: refsWatch };
    }
    if (!exists(refsWatchExe)) {
      log(`参考索引监听：找不到 pythonw（${refsWatchExe}），跳过`);
      return { status: 'missing', path: refsWatchExe };
    }
    const refsWatchAlive = psCount(safeDeps, buildRefsWatchQuery(root));
    if (refsWatchAlive > 0) {
      log(`参考索引监听已在跑（${refsWatchAlive} 个）`);
      return { status: 'skipped', processes: refsWatchAlive };
    }
    const child = spawnHidden(safeDeps, refsWatchExe, [refsWatch], root, 'refs-watch');
    return { status: child ? 'started' : 'failed' };
  });

  await collectStage(stages, 'dsh', safeDeps, async () => {
    const dshAlive = psCount(safeDeps, DSH_QUERY);
    if (dshAlive > 0) {
      log(`DSH 已在运行（${dshAlive} 个进程），跳过`);
      return { status: 'skipped', processes: dshAlive };
    }
    if (!exists(dshExe)) {
      log(`没找到 ${dshExe}，DSH 起不来`);
      return { status: 'missing', path: dshExe };
    }
    const child = spawnHidden(safeDeps, dshExe, [], path.dirname(dshExe), 'DSH');
    if (!child) return { status: 'failed' };
    log('DSH 已拉起（窗口出现要几秒；它起来后会自动把 MCP 子进程一起带起来）');
    return { status: 'started' };
  });

  // bridge 与 ComfyUI 并行等待，保持原入口的 Promise.all 语义。
  let bridgeUp = false;
  let comfyUp = false;
  await collectStage(stages, 'ready', safeDeps, async () => {
    [bridgeUp, comfyUp] = await Promise.all([waitReady(waiters, 'bridge'), waitReady(waiters, 'comfyUi')]);
    log(bridgeUp ? `桥接控制台已监听（${bridgePort}）` : `桥接控制台未就绪（${bridgePort}），查看 state/guard.log`);
    log(comfyUp ? 'ComfyUI 就绪（8188）' : 'ComfyUI 未监听 8188，查看 state/guard.log');
    log('启动流程结束');
    return { status: bridgeUp && comfyUp ? 'ready' : 'not-ready', bridge: bridgeUp, comfyUi: comfyUp };
  });

  const snow = stages.snowLuma ?? {};
  return {
    bridgePort,
    stages,
    ready: {
      snowLumaWebUi: snow.webUiReady ?? null,
      qqAccount: snow.accountReady ?? null,
      bridge: Boolean(stages.ready?.bridge),
      comfyUi: Boolean(stages.ready?.comfyUi),
    },
  };
}
