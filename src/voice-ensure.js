// 语音克隆服务（GPT-SoVITS api_v2）按需唤醒。
//
// 背景（2026-11-29）：GSV 常驻要占 2GB 以上显存，8G 卡上跟出图/视频抢。
// 现在它空闲 IDLE_MIN 分钟就被 scripts/gsv-idle.mjs 回收，真正要合成前由这里
// 重新拉起并等端口就绪。冷启动约 35 秒（模型加载），只在要发语音时才付这个代价。
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PYTHON = process.env.VOICE_CLONE_PY || 'F:/tts/gsv/Scripts/python.exe';
const REPO = process.env.VOICE_CLONE_REPO || 'F:/tts/GPT-SoVITS-main';
const HOST = '127.0.0.1';
const DEFAULT_PORT = 15080;
const BOOT_WAIT_MS = Number(process.env.GSV_BOOT_WAIT_MS || 90000);
const LOG_FILE = path.join(ROOT, 'state', 'gsv-lazy.log');
const HEARTBEAT = path.join(ROOT, 'state', 'gsv-lastuse.json');
const LOCK_FILE = path.join(ROOT, 'state', 'gsv-lazy.lock');

function log(msg) {
  const line = new Date().toLocaleString('sv-SE') + '  ' + msg + '\n';
  try {
    if (fs.existsSync(LOG_FILE) && fs.statSync(LOG_FILE).size > 2 * 1024 * 1024) fs.renameSync(LOG_FILE, LOG_FILE + '.1');
    fs.appendFileSync(LOG_FILE, line, 'utf8');
  } catch { /* 日志写不了不影响主流程 */ }
}

export function clonePort(tc) {
  try {
    const u = new URL(String((tc && tc.cloneUrl) || ''));
    const p = Number(u.port);
    if (Number.isInteger(p) && p > 0) return p;
  } catch { /* 落到默认端口 */ }
  return DEFAULT_PORT;
}

function isOpen(port, ms = 900) {
  return new Promise((resolve) => {
    const s = net.connect({ host: HOST, port });
    let settled = false;
    const done = (v) => { if (settled) return; settled = true; try { s.destroy(); } catch {} resolve(v); };
    s.setTimeout(ms);
    s.once('connect', () => done(true));
    s.once('timeout', () => done(false));
    s.once('error', () => done(false));
  });
}

// 写心跳：gsv-idle.mjs 靠这个文件判断「多久没人用」。每合成一次就刷一次。
export function touchVoiceService(reason = 'use') {
  try { fs.writeFileSync(HEARTBEAT, JSON.stringify({ at: Date.now(), reason }), 'utf8'); } catch {}
}

/** 找某个端口当前的 LISTENING 进程 PID（拿不到返回 0）。 */
function portOwnerPid(port) {
  try {
    const out = execFileSync('netstat', ['-ano'], { encoding: 'utf8', timeout: 15000, windowsHide: true });
    for (const line of out.split(/\r?\n/)) {
      if (!line.includes('LISTENING')) continue;
      if (!line.includes(':' + port + ' ')) continue;
      const parts = line.trim().split(/\s+/);
      const pid = Number(parts[parts.length - 1]);
      if (Number.isInteger(pid) && pid > 0) return pid;
    }
  } catch { /* netstat 不可用就算了 */ }
  return 0;
}

/**
 * 主动停掉 TTS 服务，把 2GB 显存立刻还回去。
 *
 * 用途（2026-12-02）：唱歌要独占显存跑 demucs + SVC，TTS 常驻那 2GB 会让唱转撞 OOM。
 * 以前唱歌前只 stopAsrServer()，没管 TTS，两个模型只能硬挤。
 * 现在唱歌前先把它停了；下次要说话，ensureCloneService 会重新拉起来（冷启动 6~17 秒）。
 *
 * @param {string} reason 写进日志的原因。
 * @returns {{stopped: boolean, pid?: number, reason?: string, error?: string}}
 */
export function stopCloneService(reason = 'stop') {
  const pid = portOwnerPid(DEFAULT_PORT);
  if (!pid) return { stopped: false, reason: 'not-running' };
  try {
    process.kill(pid);
  } catch (error) {
    log('停 api_v2 pid=' + pid + ' 失败：' + String(error?.message ?? error));
    return { stopped: false, pid, error: String(error?.message ?? error) };
  }
  log('主动停掉 api_v2 pid=' + pid + '（' + reason + '）');
  try { fs.rmSync(LOCK_FILE, { force: true }); } catch {}
  return { stopped: true, pid };
}

function readLock() {
  try { return JSON.parse(fs.readFileSync(LOCK_FILE, 'utf8')); } catch { return null; }
}

function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

/**
 * 起 TTS 之前先把 ComfyUI 的模型卸掉。
 *
 * 为什么（2026-12-01）：这张卡 8G，ComfyUI 常驻就能吃到 7.8G，TTS 硬挤进去
 * 第一句合成长达 72 秒（模型层被迫 offload）。让 ComfyUI 主动交还显存之后，
 * 冷启动第一句能回到 5~10 秒。画图任务正在跑时绝不碰它——那是主人正在出的图。
 */
/**
 * 等 ComfyUI 空出来再起 TTS（2026-12-02 修）。
 *
 * 之前是「忙也照起」，结果画图大图时显存只剩几百 MB，api_v2 能把 uvicorn 拉起来、
 * 但 /tts 一进来就卡死在等显存，前端 25 秒超时后降级 edge —— 还留一个僵尸进程占着端口。
 * 现在改成：忙就轮询等，等不到就返回 false，让调用方快速失败走降级，绝不半死不活地挂着。
 *
 * @returns {Promise<true|false|null>} true=已让位可用；false=等超时仍忙；null=ComfyUI 没开（可以照起）
 */
async function waitComfyIdle(maxMs) {
  const base = String(process.env.COMFYUI_BASE || 'http://127.0.0.1:8188').replace(/\/+$/, '');
  const started = Date.now();
  while (Date.now() - started < maxMs) {
    let busy = -1;
    try {
      const q = await fetch(base + '/queue', { signal: AbortSignal.timeout(3000) });
      if (q.ok) {
        const d = await q.json();
        busy = (d?.queue_running?.length ?? 0) + (d?.queue_pending?.length ?? 0);
      }
    } catch {
      return null; // ComfyUI 没开，显存是自由的
    }
    if (busy === 0) {
      try {
        await fetch(base + '/free', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ unload_models: true, free_memory: true }),
          signal: AbortSignal.timeout(10000)
        });
        log('已让 ComfyUI 卸载模型，把显存让给 TTS');
      } catch { /* 卸不掉也照起，反正显存空着 */ }
      return true;
    }
    if (busy > 0 && Date.now() - started < 5000) log('ComfyUI 正在画图（' + busy + ' 个任务），等它空出来');
    await new Promise((r) => setTimeout(r, 5000));
  }
  return false;
}

function spawnService(port) {
  let fd = 'ignore';
  try { fd = fs.openSync(LOG_FILE, 'a'); } catch { fd = 'ignore'; }
  const child = spawn(PYTHON, ['api_v2.py', '-a', HOST, '-p', String(port)], {
    cwd: REPO, windowsHide: true, detached: true, stdio: ['ignore', fd, fd]
  });
  child.on('error', (e) => log('spawn 失败：' + e.message));
  try { child.unref(); } catch {}
  try { fs.writeFileSync(LOCK_FILE, JSON.stringify({ pid: child.pid, at: Date.now() }), 'utf8'); } catch {}
  log('拉起 api_v2 pid=' + child.pid + ' port=' + port);
  return child;
}

let inflight = null;

// 合成前调用：在听就直接过（顺手刷新心跳），不在听就拉起并等到端口就绪。
export function ensureCloneService(tc, opts = {}) {
  if (!inflight) inflight = doEnsure(tc, opts).finally(() => { inflight = null; });
  return inflight;
}

async function doEnsure(tc, opts) {
  const port = clonePort(tc);
  const waitMs = Number(opts.waitMs || BOOT_WAIT_MS);
  if (await isOpen(port)) { touchVoiceService('already-up'); return; }
  const lock = readLock();
  const booting = lock && alive(lock.pid) && Date.now() - Number(lock.at || 0) < waitMs;
  if (booting) log('已有启动中的实例 pid=' + lock.pid + '，等它就绪');
  else {
    const idle = await waitComfyIdle(Number(opts.comfyWaitMs || 60000));
    if (idle === false) {
      log('等 ComfyUI 空闲超时，放弃唤醒（本次走降级音色）');
      throw new Error('ComfyUI 正在画图，暂时腾不出显存放语音服务；等画完再说，或这一条先用降级音色');
    }
    spawnService(port);
  }
  const start = Date.now();
  while (Date.now() - start < waitMs) {
    if (await isOpen(port)) {
      log('服务就绪 port=' + port + '，等了 ' + Math.round((Date.now() - start) / 1000) + ' 秒');
      touchVoiceService('woke');
      return;
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error('语音克隆服务 ' + Math.round(waitMs / 1000) + ' 秒内没起来（' + HOST + ':' + port + '），看 state/gsv-lazy.log');
}
