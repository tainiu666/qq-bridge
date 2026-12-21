#!/usr/bin/env node
/**
 * 一键「安全重启」QQ 小肥鱼的全部服务。
 *
 * 为什么单独写一个编排器，而不是在 bridge 里 process.exit：
 *   stop-all.ps1 的杀名单里就有 bridge.js 和 guard.mjs。任何"住在被重启服务内部"的
 *   代码，执行到一半就把自己杀了，后面的启动和探活根本没机会跑。所以真正的执行者
 *   必须由任务计划服务（QQBridge-Restart → restart-all-hidden.vbs）直接创建，
 *   既不在任何 shell 的进程树里，也不匹配 stop-all 的任何一层关键词。
 *
 * 安全重启的定义（本文件就是这四条的实现）：
 *   1. 先停，再等端口"真的"全关（唯一放行条件，不是 sleep 猜时间）；
 *   2. 等不到就重新核对进程归属、再停一轮；
 *   3. 全部关干净后才按依赖序启动（QQ → SnowLuma → hider → TTS → guard）；
 *   4. 每个服务独立探活、独立超时、独立记分，单个失败不拖累整批。
 *
 * 用法：
 *   node scripts/restart-all.mjs                  # 真重启
 *   node scripts/restart-all.mjs --dry-run        # 只列目标，报告写入 state/restart-all.dry-run.json
 *   node scripts/restart-all.mjs --json           # 只输出 JSON 报告（给上层解析）
 *   node scripts/restart-all.mjs --trigger=bridge # 记录是谁发起的
 * 退出码：0 全绿 / 1 有关键服务失败 / 2 降级（非关键服务没起来）/ 3 已在重启中
 */
import net from 'node:net';
import {operate,acknowledge} from './ops-control.mjs';
import {desktopPid} from './dsh-supervisor.mjs';
let operation;
const phaseText={baseline:'记录基线',stopping:'关闭服务',releasing:'核对端口释放',launching:'启动服务',verifying:'检查服务就绪',done:'验收完成'};
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync, execFile, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { shouldPrewarmGsv, START_PORTS } from './start-lifecycle.mjs';
import { isBridgeProcess, parseLockPid, windowsProcess } from './stop-bridge-instance.mjs';
import {
  LOCK_STALE_MS, lockIsBusy, createRestartControl, readReportFile,
} from './restart-control.mjs';

// 兼容旧导入面：常量/判定/报告读取由 restart-control.mjs 提供，restart-all 继续转出。
export { parseLockPid, LOCK_STALE_MS, lockIsBusy, readReportFile };


const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const NODE = process.execPath;

// 【2026-11-17】统一走 pwsh 7：5.1 的控制台是 GBK，读没有 BOM 的中文 .ps1 会按 ANSI
//   解析直接语法报错，输出中文也全是乱码。pwsh 7 默认 UTF-8，不需要 BOM。
//   ⚠ WindowsApps\pwsh.exe 是 Store 的应用执行别名，fs.existsSync 恒为 false，
//   只能真跑一次来判断；跑不起来才回退 powershell.exe。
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
const STATE_DIR = path.join(ROOT, 'state');
const STOP_SCRIPT = path.join(HERE, 'stop-all.ps1');
const START_SCRIPT = path.join(HERE, 'start-all.mjs');

const argv = process.argv.slice(2);
const DRY_RUN = argv.includes('--dry-run');
const JSON_ONLY = argv.includes('--json');
// 两个控制台都用正式锁和报告显示重启进度。预演独立保存，避免占用正在执行的重启。
const stateStem = DRY_RUN ? 'restart-all.dry-run' : 'restart-all';
const REPORT_PATH = path.join(STATE_DIR, stateStem + '.json');
const LOG_PATH = path.join(STATE_DIR, stateStem + '.log');
const LOCK_PATH = path.join(STATE_DIR, stateStem + '.lock');
// 2026-11-17：DSH 是 AI 宿主本体，重启它 = 杀掉当前 AI 会话（正在跟你说话的这个）。
// 所以默认不碰它：routine 重启只重画图/桥接那套，要连 DSH 一起重启必须显式 --with-dsh。
const WITH_DSH = argv.includes('--with-dsh');
// 预演保留停止目标清单；正式重启两种模式都验收 DSH。
const activeServices = () => (!DRY_RUN || WITH_DSH ? SERVICES : SERVICES.filter((s) => s.key !== 'dsh'));
// 计划任务的 Action 是固定的（wscript → restart-all.mjs --trigger=task），单看 argv
// 分不清这次是控制台 7799、桥接 3100 页面，还是有人手敲的。发起方在 /run 之前把
// 真实来源写进 state/restart-trigger.json，编排器启动时认领一次就删掉；
// 超过 2 分钟没人认领当过期，免得上一轮的残留在下一次自动触发时串味。
const TRIGGER_HINT_PATH = path.join(STATE_DIR, 'restart-trigger.json');
// 【本次新增】计划任务下发结果的回执（bridge 侧写）：{ attempt, ok, error?, at }。
//   页面点了"安全重启"但 schtasks 没拉起来时，只有这份回执能把失败说出来。
const LAUNCH_PATH = path.join(STATE_DIR, 'restart-all-launch.json');
const LAUNCH_READ_LIMIT = 64 * 1024;

// 【本次新增】提示文件里 attempt 的合法形状：小写字母/数字/短横线，1~40 字。
//   为什么限死：它会原样进报告、被页面拿去和 launch 回执对齐，什么都收就等着串味。
export const ATTEMPT_RE = /^[a-z0-9-]{1,40}$/;

/** 从提示文件对象里取合法 attempt，拿不到就是 null（纯函数，无 IO，方便离线测）。 */
export function reportAttemptOf(hint) {
  if (!hint || typeof hint !== 'object') return null;
  const raw = hint.attempt;
  if (typeof raw !== 'string') return null;
  const attempt = raw.trim();
  return ATTEMPT_RE.test(attempt) ? attempt : null;
}

// 本轮真正从提示文件认领到的原象（认领失败/被命令行覆盖时为 null）。
//   为什么不改 resolveTrigger 的返回类型：scripts/test-restart-all.mjs 是冻结的验收测试，
//   只认"返回来源名字"这一种语义；新增的 attempt 走旁路模块变量，零侵入。
let RESOLVED_HINT = null;

export function resolveTrigger(cliTrigger, opts = {}) {
  const hintPath = opts.hintPath || TRIGGER_HINT_PATH;
  // 每次调用先清空：本函数可能被测试反复调用，旁路变量绝不能残留上一轮的结果。
  RESOLVED_HINT = null;
  const now = Number.isFinite(opts.now) ? opts.now : Date.now();
  const maxAgeMs = Number.isFinite(opts.maxAgeMs) ? opts.maxAgeMs : 120_000;
  const fallback = String(cliTrigger || 'cli');
  // 命令行已经说清楚来源（cli / dry-run）就不去覆盖它
  if (fallback !== 'task') return fallback;
  let hint = null;
  try { hint = JSON.parse(fs.readFileSync(hintPath, 'utf8').replace(/^﻿/, '')); } catch { return fallback; }
  const name = String(hint?.trigger || '').trim();
  const at = Number(hint?.at || 0);
  const fresh = Number.isFinite(at) && now - at >= 0 && now - at <= maxAgeMs;
  // 不论认不认领都清掉：过期或非法的残留留着只会误导下一次
  try { fs.rmSync(hintPath, { force: true }); } catch {}
  // 只有"真认领"（名字合法 + 时间新鲜）才算数：这时才记下 hint，
  //   报告里的 attempt 也只在此时才有值，命令行/回落值一律当没有本次尝试。
  if (!(/^[a-z0-9_-]{1,32}$/i.test(name) && fresh)) return fallback;
  RESOLVED_HINT = hint;
  return name;
}

/**
 * 判断"本轮被计划任务下发失败"（纯函数，无 IO）。
 * 只认 attempt 完全相等且 ok === false 的回执：别的轮次/旧文件的失败跟我们无关，
 * 拿它会把这一轮误判成失败。返回 null 或 { ok:false, error, at }。
 */
export function launchFailureOf(launch, attempt) {
  if (typeof attempt !== 'string' || attempt === '') return null;
  if (!launch || typeof launch !== 'object' || Array.isArray(launch)) return null;
  if (launch.attempt !== attempt) return null;
  if (launch.ok !== false) return null;
  const error = typeof launch.error === 'string' ? launch.error.trim().slice(0, 300) : '';
  const at = Number.isFinite(Number(launch.at)) ? Number(launch.at) : null;
  return { ok: false, error: error || '未知错误', at };
}

/**
 * 防御性读下发回执：文件不存在 / 超大 / 坏 JSON / 字段类型不对，一律当没有。
 * 只读前 64KB：这文件本该只有几百字节，超出部分必然是垃圾，没必要整个吞进内存。
 */
function readLaunchFile(filePath = LAUNCH_PATH) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(LAUNCH_READ_LIMIT);
    const n = fs.readSync(fd, buf, 0, LAUNCH_READ_LIMIT, 0);
    const text = buf.subarray(0, n).toString('utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* 关不掉也不影响判定 */ } }
  }
}

const cliTrigger = argv.find((a) => a.startsWith('--trigger='))?.slice('--trigger='.length) || 'cli';
// 预演即使指定 --trigger=task 也要为正式计划任务保留来源和 attempt。
const TRIGGER = DRY_RUN ? cliTrigger : resolveTrigger(cliTrigger);
const fullAttempt = TRIGGER==='console' && !DRY_RUN
  ? reportAttemptOf({attempt:argv.find(a=>a.startsWith('--attempt='))?.slice(10)}) : null;

// ── 时间参数 ────────────────────────────────────────────────────────────────────
// 停止脚本自身最多跑这么久（它内部连杀 3 轮、每轮 sleep 0.9s，正常 10 秒内结束）
const STOP_TIMEOUT_MS = 90_000;
// 停止后等端口释放：这是启动的硬闸门。guard 有 3 秒复活窗口，给它留够余量。
export const RELEASE_WAIT_MS = 45_000;
const RELEASE_STEP_MS = 700;
// 强杀兜底后再等的时长
const FORCE_WAIT_MS = 10_000;
// 锁超过这么久还没有进程活着就认为持有者已经崩了，允许接手（定义在 restart-control.mjs，这里保持导出）

// ── 本次流程真正负责的端口（与 stop-all.ps1 的 $ports 对齐）────────────────────
const bridgePort = (() => {
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8').replace(/^\uFEFF/, ''));
    const port = Number(cfg.consolePort);
    if (Number.isInteger(port) && port > 0 && port <= 65535) return port;
  } catch {}
  return 3100;
})();
export const STOP_PORTS = [...new Set([bridgePort, START_PORTS.gsv, 9880, 9881, 3000, 3001, 5099, 8188])];

// 明确声明"不归本流程管"的端口，写进报告里，省得以后看着不全绿以为漏了
export const NOT_MANAGED = [
  { port: 3010, label: '备用号1 HTTP', why: 'stop-all.ps1 不杀、start-all.mjs 不起，独立管理' },
  { port: 3011, label: '备用号1 WS', why: '同上' },
  { port: 3020, label: '备用号2 HTTP', why: '同上' },
  { port: 3021, label: '备用号2 WS', why: '同上' },
  { port: 9880, label: 'ASR HTTP', why: 'stop 覆盖、start 不覆盖，重启后按需手动拉起' },
  { port: 9881, label: 'ASR WS', why: '同上' },
  { port: 7799, label: '控制台自身', why: '观察者不能自杀，重启全程不碰' },
];

// ── 服务清单 ────────────────────────────────────────────────────────────────────
// severity: required = 它失败整轮算失败；degraded = 它失败只降级；info = 只提示
// slowAfterMs: 超过这个时长才算就绪的，标 slow（模型加载慢不等于失败）
export const SERVICES = [
  { key: 'qq', label: 'QQ 客户端', probe: 'proc', pattern: 'QQ', timeoutMs: 40_000, severity: 'degraded', slowAfterMs: 25_000 },
  { key: 'snowluma', label: 'SnowLuma WebUI', probe: 'port', port: 5099, timeoutMs: 60_000, severity: 'required', slowAfterMs: 30_000 },
  { key: 'onebotHttp', label: '小肥鱼 HTTP', probe: 'port', port: 3000, timeoutMs: 200_000, severity: 'degraded', slowAfterMs: 150_000 },
  { key: 'onebotWs', label: '小肥鱼 WS', probe: 'port', port: 3001, timeoutMs: 200_000, severity: 'degraded', slowAfterMs: 150_000 },
  { key: 'bridge', label: '桥接 HTTP', probe: 'port', port: bridgePort, timeoutMs: 90_000, severity: 'required', slowAfterMs: 60_000 },
  { key: 'tts', label: '语音克隆 GSV', probe: 'port', port: START_PORTS.gsv, timeoutMs: 150_000, severity: 'degraded', slowAfterMs: 60_000 },
  { key: 'guard', label: '看门狗', probe: 'proc', pattern: 'guard\\.mjs', timeoutMs: 30_000, severity: 'required', slowAfterMs: 15_000 },
  { key: 'hider', label: '藏黑框', probe: 'proc', pattern: 'hide-console-watch\\.ps1', timeoutMs: 20_000, severity: 'info', slowAfterMs: 12_000 },
  // 2026-11-17 新增：本地画图引擎。只影响出图，不影响聊天，所以 degraded。
  { key: 'comfyui', label: 'ComfyUI 画图', probe: 'port', port: 8188, timeoutMs: 150_000, severity: 'degraded', slowAfterMs: 90_000 },
  // 仅完整重启停止宿主，两个入口均要求桌面进程和桥接就绪。
  { key: 'dsh', label: 'DSH 宿主', probe: 'proc', pattern: 'DeepSeek Harness\\.exe', timeoutMs: 180_000, severity: 'degraded', slowAfterMs: 60_000 },
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stamp = () => new Date().toLocaleString('sv-SE');

function log(msg) {
  const line = `[${stamp()}] ${msg}`;
  try { fs.appendFileSync(LOG_PATH, line + '\n', 'utf8'); } catch { /* 日志写不进去也不能中断重启 */ }
  if (!JSON_ONLY) console.log(line);
}

// ── 端口探测（与 start-all.mjs 同口径）──────────────────────────────────────────
function isOpen(port, host = '127.0.0.1', timeout = 700) {
  return new Promise((resolve) => {
    const sock = net.connect({ port, host });
    let settled = false;
    const done = (v) => { if (!settled) { settled = true; try { sock.destroy(); } catch {} resolve(v); } };
    sock.setTimeout(timeout);
    sock.once('connect', () => done(true));
    sock.once('timeout', () => done(false));
    sock.once('error', () => done(false));
  });
}

/** 所有端口都关了吗 —— 安全重启的唯一放行条件。 */
export function allPortsClosed(states) {
  return Array.isArray(states) && states.length > 0 && states.every((s) => !s.open);
}

async function waitAllClosed(ports, budgetMs, stepMs = RELEASE_STEP_MS) {
  const startedAt = Date.now();
  let last = [];
  while (Date.now() - startedAt < budgetMs) {
    last = await Promise.all(ports.map(async (p) => ({ port: p, open: await isOpen(p) })));
    if (allPortsClosed(last)) return { ok: true, waitedMs: Date.now() - startedAt, ports: last };
    await sleep(stepMs);
  }
  last = await Promise.all(ports.map(async (p) => ({ port: p, open: await isOpen(p) })));
  return { ok: allPortsClosed(last), waitedMs: Date.now() - startedAt, ports: last };
}

/** 用 PowerShell 数进程。命令里带 Get-CimInstance 时要把查询自己的那行排掉，否则永远数到 1。 */
function psCount(nameOrPattern, isRegex = false) {
  const script = isRegex
    ? `(Get-CimInstance Win32_Process | Where-Object { ($_.CommandLine -match '${nameOrPattern}' -or $_.ExecutablePath -match '${nameOrPattern}') -and $_.CommandLine -notmatch 'Get-CimInstance' } | Measure-Object).Count`
    : `(Get-Process ${nameOrPattern} -ErrorAction SilentlyContinue | Measure-Object).Count`;
  try {
    const out = execFileSync(PS_EXE, ['-NoProfile', '-NonInteractive', '-Command', PS_PRELUDE + script], {
      encoding: 'utf8', timeout: 20_000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore']
    });
    return Number(String(out).trim()) || 0;
  } catch { return 0; }
}

function runFile(file, args, timeout) {
  return new Promise((resolve) => {
    execFile(file, args, { cwd: ROOT, timeout, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
      (error, stdout, stderr) => {
        resolve({
          ok: !error,
          code: error?.code ?? 0,
          killed: Boolean(error?.killed),
          timedOut: Boolean(error?.killed),
          stdout: String(stdout || ''),
          stderr: String(stderr || ''),
          error: error ? (error.message || '') : ''
        });
      });
  });
}

// 本地重启锁的原子读写与生命周期策略在 restart-control.mjs（独占创建、陈旧锁清理、
// 降级放行、只释放本进程的锁）；这里只绑定本编排器的路径、PID、触发来源与日志。
const control = createRestartControl({
  stateDir: STATE_DIR,
  reportPath: REPORT_PATH,
  lockPath: LOCK_PATH,
  pid: process.pid,
  trigger: TRIGGER,
  log,
});

/** 读取本编排器的重启锁（保持旧导出：无参，读 state/restart-all.lock）。 */
export function readLock() {
  return control.readLock();
}

/** 取锁：协议与降级/陈旧锁清理策略由 restart-control 统一实现。 */
function acquireLock() {
  return control.acquireLock();
}

/** 释放锁：只删除仍属于本进程的锁，策略由 restart-control 统一实现。 */
function releaseLock() {
  return control.releaseLock();
}


// ── 报告 ────────────────────────────────────────────────────────────────────────
const report = {
  schema: 1,
  phase: 'init',
  result: null,
  // 【本次新增】"本次尝试"的关联 id：只有真的认领了提示文件才有值，否则 null。
  //   为什么：3100 页面拿 attempt 对齐本轮，旧报告的 result 不会再被当成本次结果，
  //   也就不会出现"刚点完就显示上一轮已结束/全部正常"。
  //   schema 仍是 1：纯增量字段，旧客户端只读旧字段，完全兼容。
  attempt: fullAttempt || reportAttemptOf(RESOLVED_HINT),
  trigger: TRIGGER,
  dshMode: WITH_DSH ? 'restart' : 'preserve',
  dryRun: DRY_RUN,
  startedAt: new Date().toISOString(),
  finishedAt: null,
  durationMs: null,
  baseline: [],
  release: null,
  forced: [],
  startScript: null,
  services: [],
  notManaged: NOT_MANAGED,
  warnings: []
};

function writeReport() {
  // 原子写（.tmp + rename）和失败日志都在 restart-control.mjs；report JSON 形状不变。
  control.writeReport(report);
}

function setPhase(phase, extra = {}) {
  operation?.update(phase, phaseText[phase]||phase);
  report.phase = phase;
  Object.assign(report, extra);
  writeReport();
}

/** 整轮结论：关键服务失败 = failed，非关键失败/慢 = degraded，其余 ok。 */
export function classifyResult(services) {
  const list = Array.isArray(services) ? services : [];
  if (list.some((s) => s.severity === 'required' && s.start === 'failed')) return 'failed';
  if (list.some((s) => s.start === 'failed')) return 'degraded';
  if (list.some((s) => s.start === 'slow' && s.severity !== 'info')) return 'degraded';
  return 'ok';
}

export function exitCodeFor(result) {
  if (result === 'ok') return 0;
  if (result === 'degraded') return 2;
  if (result === 'busy') return 3;
  return 1;
}

/** 给人看的一行：桥接 HTTP · 停止 closed · 启动 ready · 6.2s */
export function formatServiceLine(svc) {
  const parts = [svc.label];
  if (svc.stop) parts.push(`停止 ${svc.stop}`);
  parts.push(`启动 ${svc.start}`);
  if (Number.isFinite(svc.readyInMs)) parts.push(`${(svc.readyInMs / 1000).toFixed(1)}s`);
  if (svc.detail) parts.push(svc.detail);
  return parts.join(' · ');
}

async function serviceReady(svc) {
  if (svc.key==='dsh') {
    const {desktopPid,bridgeReady}=await import('./dsh-supervisor.mjs');
    try {return await desktopPid()>0 && await bridgeReady(ROOT,bridgePort);}
    catch {return false;}
  }
  return svc.probe === 'port' ? isOpen(svc.port) : psCount(svc.pattern, true) > 0;
}

export async function verifyServiceStart(svc, {
  env = process.env, probe = serviceReady, now = Date.now, wait = sleep,
} = {}) {
  // 停机时仍要确认旧实例已经释放端口。只有启动后的预热检查可以跳过。
  if (svc.key === 'tts' && !shouldPrewarmGsv(env)) {
    return { start: 'skipped', readyInMs: null, detail: '按需唤醒，跳过预热检查' };
  }
  const began = now();
  let consecutive=0;
  while (now() - began < svc.timeoutMs) {
    consecutive=await probe(svc) ? consecutive+1 : 0;
    if (consecutive>=(svc.key==='dsh'?2:1)) {
      const readyInMs = now() - began;
      const slow = Number.isFinite(svc.slowAfterMs) && readyInMs > svc.slowAfterMs;
      return {
        start: slow ? 'slow' : 'ready', readyInMs,
        detail: slow ? `就绪偏慢（>${(svc.slowAfterMs / 1000).toFixed(0)}s）` : '',
      };
    }
    await wait(svc.probe === 'port' ? 900 : 1500);
  }
  const reason = svc.key==='dsh' ? '桌面进程或桥接接口未持续就绪' : svc.probe === 'port' ? `没监听 ${svc.port}` : '没看到进程';
  return { start: 'failed', readyInMs: now() - began, detail: `${(svc.timeoutMs / 1000).toFixed(0)}s 内${reason}` };
}

function emit(payload) {
  if (JSON_ONLY) console.log(JSON.stringify(payload, null, 2));
}

// ── 主流程 ──────────────────────────────────────────────────────────────────────
async function run() {
  const lock = acquireLock();
  if (!lock.ok) {
    const holder = lock.holder || {};
    report.phase = 'done';
    report.result = 'busy';
    report.finishedAt = new Date().toISOString();
    report.durationMs = 0;
    report.warnings.push(`已有重启流程在跑（pid ${holder.pid ?? '?'}，${holder.startedAt ? new Date(Number(holder.startedAt)).toLocaleString('sv-SE') : '时间未知'}），本次不下手${lock.reason ? `（${lock.reason}）` : ''}。`);
    // 只有锁持有者能更新进度。并发调用通过退出码和 --json 获知 busy。
    log(`跳过：${report.warnings[0]}`);
    emit(report);
    return exitCodeFor('busy');
  }

  try {
    log(`===== ${WITH_DSH?"完整":"安全"}重启开始（trigger=${TRIGGER}${DRY_RUN ? '，dry-run' : ''}，attempt=${report.attempt ?? '无'}）=====`);

    // 【本次新增】先看计划任务下发回执：连任务都没拉起来，这一轮其实没发生。
    //   立刻收尾成 failed + 写明原因，比让页面一直转圈"永远等本轮"清楚得多。
    //   只认 attempt 与本轮相同的那份回执，旧回执一律无视。
    const launchFailure = launchFailureOf(readLaunchFile(), report.attempt);
    if (launchFailure) {
      const why = `计划任务下发失败：${launchFailure.error}`;
      report.startScript = { ok: false, skipped: true, error: why };
      report.warnings.push(why);
      setPhase('done', { result: 'failed', finishedAt: new Date().toISOString(), durationMs: Date.now() - Date.parse(report.startedAt) });
      log(why);
      emit(report);
      return exitCodeFor('failed');
    }

    // B) 基线：先看清"现在谁在跑"，停完才知道哪些本来就该关着的
    report.baseline = await Promise.all(STOP_PORTS.map(async (p) => ({ port: p, open: await isOpen(p) })));
    if(!DRY_RUN)report.dshBefore=await desktopPid().catch(()=>null);
    setPhase('baseline');
    log(`基线：${report.baseline.map((b) => `${b.port}=${b.open ? '开' : '关'}`).join(' ')}`);

    // C) 停：交给 stop-all.ps1 核对项目进程并按依赖顺序停止。
    setPhase('stopping');
    log(DRY_RUN ? '执行 stop-all.ps1 -DryRun（只看目标，不动进程）' : '执行 stop-all.ps1');
    const stopRun = await runFile(PS_EXE,
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', STOP_SCRIPT, '-Managed', ...(DRY_RUN ? ['-DryRun'] : []), ...(WITH_DSH ? ['-WithDsh'] : [])],
      STOP_TIMEOUT_MS);
    report.stopScript = {
      ok: stopRun.ok, timedOut: stopRun.timedOut,
      tail: stopRun.stdout.split(/\r?\n/).filter(Boolean).slice(-18),
      error: stopRun.error || stopRun.stderr.trim().slice(0, 400) || ''
    };
    writeReport();
    if (!stopRun.ok) report.warnings.push(`stop-all.ps1 非正常结束（${stopRun.timedOut ? '超时' : stopRun.error || '未知'}）`);
    for (const line of report.stopScript.tail.slice(-6)) log(`[stop] ${line}`);

    if (DRY_RUN) {
      setPhase('done', { result: stopRun.ok ? 'ok' : 'failed', finishedAt: new Date().toISOString(), durationMs: Date.now() - Date.parse(report.startedAt) });
      report.services = activeServices().map((s) => ({ key: s.key, label: s.label, port: s.port ?? null, severity: s.severity, stop: 'dry-run', start: 'skipped' }));
      report.warnings.push('dry-run：未停止、未启动任何进程');
      writeReport();
      emit(report);
      log('dry-run 结束，什么都没动');
      return exitCodeFor(report.result);
    }

    // D) 等死透：唯一放行条件。端口还在开就绝不启动，否则 SnowLuma 双开抢 3000/3001。
    setPhase('releasing');
    const release = await waitAllClosed(STOP_PORTS, RELEASE_WAIT_MS);
    report.release = { ok: release.ok, waitedMs: release.waitedMs, ports: release.ports };
    writeReport();
    log(`等端口释放：${release.ok ? '全部关闭' : '仍有占用'}（${(release.waitedMs / 1000).toFixed(1)}s）`);

    // 再用同一套进程归属校验处理停止后重生的进程。端口占用只用于报告。
    let stopVerified = stopRun.ok;
    if (!release.ok || !stopVerified) {
      const stillOpen = release.ports.filter((p) => p.open).map((p) => p.port);
      const retry = await runFile(PS_EXE, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', STOP_SCRIPT, '-Managed', ...(WITH_DSH ? ['-WithDsh'] : [])], STOP_TIMEOUT_MS);
      stopVerified = retry.ok;
      report.stopScript.retry = { ok: retry.ok, error: retry.error || retry.stderr.trim().slice(0, 400) || '' };
      if (stillOpen.length) {
        const afterForce = await waitAllClosed(stillOpen, FORCE_WAIT_MS);
        report.forced = afterForce.ports.filter((p) => !p.open).map((p) => p.port);
        setPhase('releasing', { release: { ...report.release, afterForce } });
      }
    }

    // 把每个端口的停止结果落到服务条目上
    const finalStates = await Promise.all(STOP_PORTS.map(async (p) => ({ port: p, open: await isOpen(p) })));
    const baselineOf = (port) => Boolean(report.baseline.find((b) => b.port === port)?.open);
    const wasForced = (port) => report.forced.includes(port);
    const closedOf = (port) => !finalStates.find((s) => s.port === port)?.open;
    const occupiedPorts = new Set(finalStates.filter((p) => p.open).map((p) => p.port));
    report.dshStopped=await desktopPid().catch(()=>null);
    if(WITH_DSH && report.dshStopped!==0)stopVerified=false;
    report.services = activeServices().map((s) => {
      const base = { key: s.key, label: s.label, port: s.port ?? null, severity: s.severity, start: 'pending' };
      if (s.key==='dsh') return {...base,stop:WITH_DSH?(report.dshStopped!==0?'timeout':report.dshBefore===0?'was-down':'closed'):(report.dshBefore===0?'was-down':report.dshBefore>0&&report.dshStopped===report.dshBefore?'preserved':'unknown')};
      if (s.probe !== 'port') return { ...base, stop: 'n/a' };
      const stop = !closedOf(s.port) ? 'timeout' : !baselineOf(s.port) ? 'was-down' : wasForced(s.port) ? 'forced' : 'closed';
      return { ...base, stop };
    });

    if (!stopVerified || occupiedPorts.size) {
      const reason = occupiedPorts.size
        ? '启动前仍有端口被占用：' + [...occupiedPorts].join('/')
        : '停止脚本未确认本项目进程已经退出';
      report.startScript = { ok: false, skipped: true, error: reason };
      report.services = report.services.map((svc) => ({ ...svc, start: 'skipped', detail: reason }));
      report.warnings.push(reason);
      setPhase('done', { result: 'failed', finishedAt: new Date().toISOString(), durationMs: Date.now() - Date.parse(report.startedAt) });
      log(reason);
      emit(report);
      return exitCodeFor(report.result);
    }

    // F) 起：spawn 完就走，不 await —— start-all.mjs 内部会 waitPort(3000,180000)，
    //    等它跑完等于把 3 分钟全花在阻塞上，探活由下面并行做，口径更统一。
    setPhase('launching');
    // 起之前先自愈：锁里记的 PID 若已被回收给别的进程，guard 会误判"桥接还在跑"而不拉起。
    const lockVerdict = sanitizeBridgeLock();
    if (lockVerdict && lockVerdict.state === 'stale') {
      report.warnings.push('清掉了残留桥接锁 pid=' + lockVerdict.pid + '（' + lockVerdict.reason + '）');
    }
    let child = null,startCompletion;
    try {
      child = spawn(NODE, [START_SCRIPT,'--parent-operation='+operation.attempt], { cwd: ROOT, windowsHide: true, stdio: 'ignore', detached: process.platform !== 'win32' });
      await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
      startCompletion = new Promise(resolve=>child.once('exit',code=>resolve(code)));
      report.startScript = { ok: true, pid: child.pid ?? null, script: path.relative(ROOT, START_SCRIPT) };
      log(`已触发 start-all.mjs（pid=${child.pid ?? '?'}），进入探活`);
    } catch (e) {
      report.startScript = { ok: false, error: e?.message ?? String(e) };
      report.warnings.push(`start-all.mjs 起不来：${e?.message ?? e}`);
      log(`start-all.mjs 起不来：${e?.message ?? e}`);
    }
    writeReport();

    // G) 探活：并行、独立超时、独立记分。任何一个超时都不影响其它人的判定。
    setPhase('verifying');
    const probes = await Promise.allSettled(report.services.map((entry) =>
      verifyServiceStart(SERVICES.find((svc) => svc.key === entry.key))
    ));
    report.services = report.services.map((entry, index) => {
      const probe = probes[index];
      if (probe.status === 'rejected') {
        return { ...entry, start: 'failed', readyInMs: null, detail: '探针异常' };
      }
      return { ...entry, ...probe.value };
    });

    if(startCompletion){
      report.startScript.exitCode=await startCompletion;
      if(report.startScript.exitCode!==0)report.warnings.push('启动编排未正常完成');
    }
    report.dshAfter=await desktopPid().catch(()=>null);
    const desktop=report.services.find(s=>s.key==='dsh');
    if (desktop && desktop.start!=='failed' && !await serviceReady(desktop)) {
      desktop.start='failed';
      desktop.detail='收尾复查时 DSH 已离线';
    }
    if (desktop?.start==='failed') report.warnings.push('DSH 未就绪，检查守护日志及桌面程序');

    // H) 收尾
    if(desktop)desktop.detail=[desktop.detail,'PID '+(report.dshBefore??'?')+' → '+(report.dshAfter??'?')].filter(Boolean).join(' · ');
    const result = !report.startScript.ok||report.startScript.exitCode!==0?'failed':classifyResult(report.services);
    const qqUp = (psCount('QQ') > 0);
    if (!qqUp) report.warnings.push('QQ.exe 没在跑：3000/3001 不会开，SnowLuma 也挂不上账号');
    setPhase('done', {
      result,
      finishedAt: new Date().toISOString(),
      durationMs: Date.now() - Date.parse(report.startedAt)
    });
    log(`===== ${WITH_DSH?"完整":"安全"}重启结束：${result}（${(report.durationMs / 1000).toFixed(1)}s）=====`);
    for (const line of report.services) log(` • ${formatServiceLine(line)}`);
    for (const w of report.warnings) log(` ! ${w}`);
    emit(report);
    return exitCodeFor(result);
  } catch (error) {
    report.phase = 'done';
    report.result = 'failed';
    report.finishedAt = new Date().toISOString();
    report.durationMs = Date.now() - Date.parse(report.startedAt);
    report.warnings.push(`编排器异常：${error?.message ?? error}`);
    writeReport();
    log(`编排器异常：${error?.stack ?? error}`);
    emit(report);
    return 1;
  } finally {
    releaseLock();
  }
}

/**
 * 锁文件内容的判定（纯函数，便于回归测试）：
 *   none  = 没有锁 / 内容不是合法 PID
 *   live  = 该 PID 现在确实是桥接
 *   stale = PID 已不存在，或者已被 Windows 回收给了别的进程
 *   unverified = 无法查询进程，保留原锁交给桥接的启动检查。
 */
export function bridgeLockState(rawLock, processAt) {
  const pid = parseLockPid(rawLock);
  if (pid === null) return { pid: null, state: 'none' };
  try {
    const proc = processAt(pid);
    if (!proc) return { pid, state: 'stale', reason: '进程已不存在' };
    if (!proc.name || !proc.commandLine) return { pid, state: 'unverified', reason: '进程信息不完整' };
    if (isBridgeProcess(proc, ROOT)) return { pid, state: 'live' };
    return { pid, state: 'stale', reason: 'PID 已被其它进程占用' };
  } catch { return { pid, state: 'unverified', reason: '无法查询进程归属' }; }
}

/** 起之前先把残留锁拆掉：否则 guard 会以为桥接还在跑，直接跳过拉起。 */
function sanitizeBridgeLock() {
  const lockPath = path.join(STATE_DIR, 'bridge.lock');
  let raw = null;
  try { raw = fs.readFileSync(lockPath, 'utf8'); } catch { return null; }
  const verdict = bridgeLockState(raw, (pid) => windowsProcess(pid, PS_EXE));
  if (verdict.state !== 'stale') return verdict;
  try {
    if (fs.readFileSync(lockPath, 'utf8') !== raw) return null;
    fs.rmSync(lockPath, { force: true });
  } catch { return null; }
  log('清掉残留桥接锁 pid=' + verdict.pid + '（' + verdict.reason + '）');
  return verdict;
}

const invokedDirectly = (() => {
  try { return path.resolve(process.argv[1] || '') === fileURLToPath(import.meta.url); } catch { return false; }
})();

if (invokedDirectly) {
  const execute=async()=>{
    if(DRY_RUN)return run();
    return operate(ROOT,WITH_DSH?'restartFull':'restart',report.attempt,async ctx=>{
      operation=ctx;
      const code=await run();
      return {result:report.result||'failed',detail:['全部服务通过验收','关键服务失败','部分服务降级','已有重启任务'][code]||'检查重启报告'};
    },acknowledge);
  };
  execute().then((code) => process.exit(code)).catch((e) => {
    console.error(e?.stack ?? e);
    process.exit(1);
  });
}
