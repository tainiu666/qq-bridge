// 一键启动 QQ 小肥鱼（幂等：已经在跑的部分自动跳过，重复双击不会起第二份）
// 由 start-all-hidden.vbs 以隐藏窗口调用。
//
// 本入口只保留本地配置读取、日志、端口探测和 PowerShell 选型等真实 I/O 适配器；
// 启动顺序、就绪等待、已运行跳过、缺失/超时/失败处理与日志文案由
// scripts/start-lifecycle.mjs 统一编排（SnowLuma、QQ、TTS、guard、ComfyUI、DSH）。
import net from 'node:net';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {operate,acknowledge,currentOperation,atomic} from './ops-control.mjs';
import { requestDesktop,desktopPid,bridgeReady } from './dsh-supervisor.mjs';
import { guardAlreadyRunning } from '../guard.mjs';
import {
  runStartLifecycle,
  waitForPort,
  resolveBridgePort,
  START_PORTS,
  START_WAITS,
} from './start-lifecycle.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const NODE = process.execPath;
const LOG = path.join(ROOT, 'state', 'start-all.log');
const localConfig = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8').replace(/^\uFEFF/, '')) ?? {}; }
  catch { return {}; }
})();
const bridgePort = resolveBridgePort(localConfig);

// PowerShell 统一走 pwsh 7：5.1 的控制台是 GBK，读没有 BOM 的中文 .ps1 会按 ANSI 解析；
// WindowsApps 下的 pwsh.exe 是应用执行别名，fs.existsSync 恒 false，所以只能真跑一次探测。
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

let cancelled=()=>false;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// 立即检查 + 定时轮询都复用纯模块；入口保留 waitPort 签名，供静态口径检查与真实等待。
function waitPort(port, ms = 30000, step = 800) {
  return waitForPort({ port, timeoutMs: ms, intervalMs: step, isOpen: p=>cancelled()||isOpen(p), sleep, now: Date.now });
}

const waiters = {
  snowLumaWebUi: () => waitPort(START_PORTS.snowLumaWebUi, START_WAITS.snowLumaWebUi.timeoutMs, START_WAITS.snowLumaWebUi.stepMs),
  qqAccount: () => waitPort(3000, START_WAITS.qqAccount.timeoutMs, START_WAITS.qqAccount.stepMs),
  bridge: () => waitPort(bridgePort, START_WAITS.bridge.timeoutMs, START_WAITS.bridge.stepMs),
  comfyUi: () => waitPort(START_PORTS.comfyUi, START_WAITS.comfyUi.timeoutMs, START_WAITS.comfyUi.stepMs),
};

// 守护是唯一桌面启动者，显式启动可解除上次正常退出留下的暂停。
async function start(ctx,nested=false){
  cancelled=ctx.cancelled;
  requestDesktop(ROOT);
  const result=await runStartLifecycle({
  cancelled,onStage:(name,status)=>ctx.update('starting','启动阶段 '+name+' · '+status),
  supervisedDesktop:true, independentWatchers:true,
  root: ROOT,
  nodeExe: NODE,
  config: localConfig,
  env: process.env,
  psExe: PS_EXE,
  log,
  pathExists: (target) => fs.existsSync(target),
  execFileSync,
  spawnSync,
  spawn,
  guardAlreadyRunning,
  isOpen,
  waiters,
  sleep,
});

  atomic(ROOT,'ops-start.json',{attempt:ctx.attempt,at:Date.now(),...result});
  if(cancelled()||result.cancelled)return {result:'failed',detail:'启动已取消，转入关闭'};
  if(nested)return {result:'ok',detail:'交由重启编排统一验收'};
  ctx.update('verifying','核对桥接、账号、守护与 DSH 接口');
  const end=Date.now()+90000;
  let count=0;
  while(!cancelled()&&Date.now()<end&&count<2){
    const ok=await desktopPid().catch(()=>0)>0&&await bridgeReady(ROOT,bridgePort);
    count=ok?count+1:0;
    if(count<2)await sleep(1200);
  }
  if(cancelled())return {result:'failed',detail:'启动已取消，转入关闭'};
  const missing=[];
  for(const [name,port] of [['桥接',bridgePort],['SnowLuma',5099],['QQ HTTP',3000],['QQ WS',3001],['画图',8188]]){
    if(!await isOpen(port))missing.push(name);
  }
  if(!guardAlreadyRunning())missing.push('看门狗');
  const failed=missing.some(x=>['桥接','SnowLuma','看门狗'].includes(x));
  if(count<2)missing.push('DSH');
  return {result:failed?'failed':missing.length?'degraded':'ok',detail:missing.length?'未就绪：'+missing.join('、'):'启动完成，服务已就绪'};
}
const parent=process.argv.find(a=>a.startsWith('--parent-operation='))?.split('=')[1];
if(parent){
  const owner=currentOperation(ROOT);
  if(!owner?.running||owner.pid!==process.ppid||owner.attempt!==parent||!['restart','restartFull'].includes(owner.action))throw Error('重启执行权已失效');
  const result=await start({attempt:parent,cancelled:()=>!currentOperation(ROOT)?.running||currentOperation(ROOT)?.attempt!==parent,update:()=>{}},true);
  if(result.result!=='ok')process.exitCode=1;
}else{
  process.exitCode=await operate(ROOT,'start',process.argv.find(a=>a.startsWith('--attempt='))?.slice(10),start,acknowledge);
}
