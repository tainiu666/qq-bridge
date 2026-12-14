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
const bootWait = Number(process.env.GSV_BOOT_WAIT_MS);
const BOOT_WAIT_MS = Number.isFinite(bootWait) && bootWait > 0 ? bootWait : 90000;
const LOG_FILE = path.join(ROOT, 'state', 'gsv-lazy.log');
const HEARTBEAT = path.join(ROOT, 'state', 'gsv-lastuse.json');
const LOCK_FILE = path.join(ROOT, 'state', 'gsv-lazy.lock');
const CONFIG_FILE = path.join(ROOT, 'config.json');

function log(msg) {
  const line = new Date().toLocaleString('sv-SE') + '  ' + msg + '\n';
  try {
    if (fs.existsSync(LOG_FILE) && fs.statSync(LOG_FILE).size > 2 * 1024 * 1024) fs.renameSync(LOG_FILE, LOG_FILE + '.1');
    fs.appendFileSync(LOG_FILE, line, 'utf8');
  } catch { /* 日志写不了不影响主流程 */ }
}

/** 从 cloneUrl 里取端口；取不到就用 fallback（默认 15080）。 */
export function portFromCloneUrl(url, fallback = DEFAULT_PORT) {
  try {
    const p = Number(new URL(String(url || '')).port);
    if (Number.isInteger(p) && p > 0) return p;
  } catch { /* 落到 fallback */ }
  return fallback;
}

/**
 * 读桥接配置里的 socialV2.voice.tts。
 *
 * 【2026-12-08 修】回收 / 探测 / 启动以前全写死 15080，把「实际配置的 cloneUrl 端口」
 * 晾在一边：换了端口就会去杀别人家的进程、还杀不到真的 TTS。这里让 voice-ensure 自己
 * 读 config.json（和桥接同一个文件），调用方不用改签名、也不用改 bridge.js。
 * 配置缺失 / 坏 JSON / 带 BOM 一律当空对象，回默认值。
 *
 * @param {(file: string) => string} [readFile] 只给单测替换读取用。
 * @returns {Record<string, any>}
 */
export function readVoiceTtsConfig(readFile) {
  const rd = typeof readFile === 'function' ? readFile : (file) => fs.readFileSync(file, 'utf8');
  try {
    const raw = JSON.parse(String(rd(CONFIG_FILE)).replace(/^\uFEFF/, ''));
    const tts = raw && raw.socialV2 && raw.socialV2.voice && raw.socialV2.voice.tts;
    return tts && typeof tts === 'object' ? tts : {};
  } catch { return {}; }
}

/** 端口：显式 tc.cloneUrl 优先，其次 config.json 的 cloneUrl，最后回落 15080。 */
export function clonePort(tc) {
  const explicit = tc && tc.cloneUrl ? String(tc.cloneUrl) : '';
  const url = explicit || String(readVoiceTtsConfig().cloneUrl || '');
  return portFromCloneUrl(url);
}

/**
 * idleStopMinutes 归一化（桥接、guard、本模块共用同一套读法）：
 * 缺省 / 非数字 / 0 / 负数 → fallback（默认 2 分钟）；合法值夹到 0.5~60 分钟。
 */
export function normalizeIdleStopMinutes(value, fallback = 2) {
  const base = Number(fallback);
  const def = Math.min(60, Math.max(0.5, Number.isFinite(base) && base > 0 ? base : 2));
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return def;
  return Math.min(60, Math.max(0.5, n));
}

/**
 * 看门狗 / 回收 / 启动自检共用的 TTS 参数：端口 + 空闲阈值。
 * tc 为空时自己读 config.json，保证 guard 与桥接算出同一个值。
 */
export function voiceWatchdogSettings(tc, readFile) {
  const t = tc && typeof tc === 'object' && Object.keys(tc).length ? tc : readVoiceTtsConfig(readFile);
  const idleMinutes = normalizeIdleStopMinutes(t.idleStopMinutes, 2);
  return { port: portFromCloneUrl(t.cloneUrl), idleMinutes, idleMs: Math.round(idleMinutes * 60000) };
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

// 写心跳：桥接内置的空闲回收与 gsv-idle.mjs 都靠这个文件判断「多久没人用」。
// 每合成一次就刷一次，并顺手把回收计时重排（2026-12-08）。
export function touchVoiceService(reason = 'use') {
  try { fs.writeFileSync(HEARTBEAT, JSON.stringify({ at: Date.now(), reason }), 'utf8'); } catch {}
  armVoiceIdleStop();
}

/**
 * 从 netstat -ano 文本里挑出指定端口处于 LISTENING 的 PID（纯函数，单测直接覆盖）。
 * 只认本机回环 / 通配地址，避免把同名端口的远端连接算进来。
 */
export function listenerPids(netstatText, port) {
  const want = Number(port);
  if (!Number.isInteger(want) || want <= 0) return [];
  const pids = new Set();
  for (const line of String(netstatText || '').split(/\r?\n/)) {
    const m = line.match(/^\s*TCP\s+(\S+):(\d+)\s+\S+\s+LISTENING\s+(\d+)\s*$/i);
    if (!m || Number(m[2]) !== want) continue;
    const pid = Number(m[3]);
    if (Number.isInteger(pid) && pid > 0) pids.add(pid);
  }
  return [...pids];
}

/**
 * 命令行是不是我们的 GPT-SoVITS api_v2（python + api_v2）。
 * 【2026-12-08 修】以前「谁占着 15080 就杀谁」，别的服务/别的 python 恰好占了这个端口
 * 就会被当成 TTS 杀掉。现在必须同时满足「进程名是 python」+「命令行带 api_v2」。
 */
export function isTtsCommandLine(proc) {
  if (!proc) return false;
  const name = String(proc.name || '');
  const cmd = String(proc.commandLine || '');
  if (!cmd) return false;
  if (!/^python(?:w)?(?:\.exe)?$/i.test(name)) return false;
  return /api_v2/i.test(cmd);
}

/** 当前所有命令行带 api_v2 的 python PID；查不到返回 null（= 无法确认归属）。 */
function apiV2Pids() {
  const ps = "Get-CimInstance Win32_Process | Where-Object { $_.Name -like 'python*' -and $_.CommandLine -match 'api_v2' } | ForEach-Object { $_.ProcessId }";
  try {
    const out = execFileSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', ps],
      { encoding: 'utf8', timeout: 20000, windowsHide: true });
    const pids = String(out).split(/\r?\n/).map((s) => Number(s.trim())).filter((n) => Number.isInteger(n) && n > 0);
    return new Set(pids);
  } catch { return null; }
}

function netstatText() {
  return execFileSync('netstat', ['-ano'], { encoding: 'utf8', timeout: 15000, windowsHide: true });
}

/**
 * 指定端口上「确属 TTS」的 PID。
 *
 * 返回 { pids, verified, onPort?, error? }：
 *   - pids     确认是 api_v2 的 PID（可以停）
 *   - verified 归属是否查清；false 表示端口上有人但认不出是谁 → 调用方必须跳过，不许乱杀
 *   - onPort   端口上实际在听的 PID（诊断用）
 *
 * deps 只给单测用：netstat() 返回文本、apiPids() 返回 Set<pid> 或 null。
 */
export function ttsListenerPids(port, deps = {}) {
  const netstat = typeof deps.netstat === 'function' ? deps.netstat : netstatText;
  let text;
  try { text = netstat(); }
  catch (error) { return { pids: [], verified: false, error: String(error?.message ?? error) }; }
  const onPort = listenerPids(text, port);
  if (!onPort.length) return { pids: [], verified: true, onPort };
  const owners = typeof deps.apiPids === 'function' ? deps.apiPids() : apiV2Pids();
  if (!owners) return { pids: [], verified: false, onPort, error: '无法确认进程归属' };
  return { pids: onPort.filter((pid) => owners.has(pid)), verified: true, onPort };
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
export function stopCloneService(reason = 'stop', opts = {}) {
  const port = stopPort(opts);
  const found = ttsListenerPids(port, opts);
  if (!found.pids.length) {
    if (!found.verified) log('停 api_v2 跳过：端口 ' + port + ' 上的进程认不出归属（' + (found.error || '未知') + '）');
    releaseGpuLease('tts', reason + '-hard', opts);
    return { stopped: false, reason: found.verified ? 'not-running' : 'unverified', port };
  }
  const killed = [];
  for (const pid of found.pids) {
    try {
      process.kill(pid);
      killed.push(pid);
      log('主动停掉 api_v2 pid=' + pid + '（' + reason + '，port=' + port + '）');
    } catch (error) {
      log('停 api_v2 pid=' + pid + ' 失败：' + String(error?.message ?? error));
    }
  }
  if (!killed.length) return { stopped: false, pid: found.pids[0], port, error: 'kill-failed' };
  clearLockFor(killed);
  releaseGpuLease('tts', reason + '-hard', opts);
  return { stopped: true, pid: killed[0], pids: killed, port };
}

// ── GPU 租约（2026-12-08）────────────────────────────────────────────────
// 8G 卡上 ComfyUI / TTS / 唱转只能有一个主角。TTS 与唱转都归桥接管，
// 用一张小文件登记「现在谁在占」，避免唱歌到一半被 ensureCloneService 拉起 TTS 抢显存。
const LEASE_FILE = path.join(ROOT, 'state', 'gpu-lease.json');

const LEASE_LOCK = LEASE_FILE + '.lock';

/**
 * 租约文件的一把跨进程互斥锁（桥接 / guard / 唱转都会改同一张租约）。
 *
 * 【2026-12-08 补】光靠「读两次再删」挡不住真正的并发：两次读之间唱歌刚登记了
 * sing 租约，我们再把文件删掉 —— 唱歌的租约照样被抢走。现在所有「写 / 换 / 删」
 * 都在这把锁里做「读—判—改」。同步自旋（Atomics.wait 不占 CPU），
 * 超过 5 秒的残留锁（进程被结束）直接破掉，避免一次崩溃把租约永久锁死。
 */
function withLeaseLock(fn, timeoutMs = 500) {
  try { fs.mkdirSync(path.dirname(LEASE_LOCK), { recursive: true }); } catch {}
  const started = Date.now();
  let fd = null;
  while (Date.now() - started < timeoutMs) {
    try { fd = fs.openSync(LEASE_LOCK, 'wx'); break; }
    catch {
      try {
        if (Date.now() - fs.statSync(LEASE_LOCK).mtimeMs > 5000) {
          fs.rmSync(LEASE_LOCK, { force: true });
          continue;
        }
      } catch {}
      try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 8); } catch {}
    }
  }
  if (fd === null) return { ok: false, value: undefined };
  try { return { ok: true, value: fn() }; }
  finally {
    try { fs.closeSync(fd); } catch {}
    try { fs.rmSync(LEASE_LOCK, { force: true }); } catch {}
  }
}

/** 读租约，读失败当没有（旧状态 / 坏 JSON 都不能把调用方带崩）。 */
function safeReadLease(read) {
  try { return read(); } catch { return null; }
}

function storeGpuLease(holder, note) {
  const temporary = LEASE_FILE + '.' + process.pid + '.tmp';
  try {
    fs.writeFileSync(temporary, JSON.stringify({ holder, note, at: Date.now() }), 'utf8');
    fs.renameSync(temporary, LEASE_FILE);
  } finally {
    try { fs.rmSync(temporary, { force: true }); } catch {}
  }
}

export function writeGpuLease(holder, note = '') {
  try {
    if (!holder) return releaseGpuLease('', note);
    const result = withLeaseLock(() => {
      const current = readGpuLease();
      if (holder !== 'sing' && isActiveSingLease(current)) return false;
      if (holder === 'sing' && isStartingTtsLease(current)) return false;
      storeGpuLease(holder, note);
      return true;
    });
    return result.ok && result.value;
  } catch { return false; }
}

export function readGpuLease() {
  try { return JSON.parse(fs.readFileSync(LEASE_FILE, 'utf8').replace(/^\uFEFF/, '')); } catch { return null; }
}

// 唱歌租约的有效期（与 ensureCloneService 里等让位的窗口一致）。
export const SING_LEASE_TTL_MS = 15 * 60000;

/**
 * 唱歌租约是否仍然活跃。
 * holder 必须是 sing 且带得上时间戳；旧格式（没有 at）算「不可证明活跃」，允许回收，
 * 但旧格式的 tts 租约同样能识别出来，不会因为解析习惯不同就卡住。
 */
export function isActiveSingLease(lease, now = Date.now()) {
  if (!lease || lease.holder !== 'sing') return false;
  const at = Number(lease.at);
  if (!Number.isFinite(at) || at <= 0) return false;
  return now - at < SING_LEASE_TTL_MS;
}

export function isStartingTtsLease(lease, now = Date.now()) {
  if (lease?.holder !== 'tts' || lease.note !== 'starting') return false;
  const at = Number(lease.at);
  return at > 0 && now >= at && now - at < BOOT_WAIT_MS;
}

export async function claimSingingLease() {
  const deadline = Date.now() + BOOT_WAIT_MS;
  while (!writeGpuLease('sing', 'singSong')) {
    const current = readGpuLease();
    if (isActiveSingLease(current) || current?.holder !== 'tts' || Date.now() >= deadline) return false;
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  return true;
}

/**
 * 按 holder 交还租约：只清「本来就是我这条路径占的」那一份。
 *
 * 【2026-12-08 修】以前 TTS 的每条停止路径都 writeGpuLease('', ...) 无条件删文件，
 * 于是唱歌期间只要 TTS 停止路径跑一次，sing 租约就没了 —— ensureCloneService 随后
 * 半路把 TTS 拉起来抢显存。现在：
 *   - expectedHolder 不匹配 → 不动；
 *   - 非 sing 的路径遇到活跃 sing 租约 → 不动（不管是不是自己的）；
 *   - 清之前再读一次，防异步并发（对账/看门狗/合成三条路径同时跑）。
 *
 * @param {string} expectedHolder 'tts' / 'sing'；空串表示不校验（仅清理陈旧文件的场景）。
 * @param {string} note 写日志用。
 * @param {{readLease?: Function, writeLease?: Function}} [deps] 只给单测替换。
 * @returns {boolean} 是否真的清掉了。
 */
export function releaseGpuLease(expectedHolder, note = '', deps = {}) {
  const read = typeof deps.readLease === 'function' ? deps.readLease : readGpuLease;
  const write = typeof deps.writeLease === 'function' ? deps.writeLease : null;
  const expected = String(expectedHolder || '');
  const canRelease = (lease) => {
    if (!lease || !lease.holder) return false;
    if (expected && lease.holder !== expected) return false;
    if (expected !== 'sing' && isActiveSingLease(lease)) return false;
    if (isStartingTtsLease(lease)) return false;
    return true;
  };
  // 单测路径：注入读写，判定逻辑与生产完全一致，只是不碰盘。
  if (write) {
    if (!canRelease(safeReadLease(read))) return false;
    if (!canRelease(safeReadLease(read))) return false;
    write('', note);
    return true;
  }
  // 生产路径：锁内「读—判—删」。唱歌登记与自己交还排在同一把锁上，
  // 所以不会出现「读到旧 tts 租约 → 唱歌登记 → 我们删掉 sing」的抢租约。
  try {
    const r = withLeaseLock(() => {
      if (!canRelease(readGpuLease())) return false;
      fs.rmSync(LEASE_FILE, { force: true });
      return true;
    });
    return r.ok === true && r.value === true;
  } catch { return false; }
}

/**
 * 登记 TTS 租约：占卡的是活跃 sing 租约时绝不覆盖。
 *
 * 【2026-12-08 补】ensureCloneService 原来直接 writeGpuLease('tts')，唱歌期间的
 * 「等待 — 超时 — 拉起」链路上只要走到写租约，就把 sing 就地改写成了 tts，
 * 之后所有基于租约的判定都会误以为卡是 TTS 的。现在这条路径一律走 claim。
 *
 * @returns {boolean} 是否真的写成 tts（锁不可用也算没写成；租约只是协调用）。
 */
export function claimTtsLease(note = 'tts', deps = {}) {
  const read = typeof deps.readLease === 'function' ? deps.readLease : readGpuLease;
  const write = typeof deps.writeLease === 'function' ? deps.writeLease : null;
  const current = safeReadLease(read);
  if (isActiveSingLease(current) || (current?.holder === 'tts' && current.note !== 'starting')) return false;
  if (write) {
    const latest = safeReadLease(read);
    if (isActiveSingLease(latest) || (latest?.holder === 'tts' && latest.note !== 'starting')) return false;
    write('tts', note);
    return true;
  }
  try {
    const r = withLeaseLock(() => {
      const latest = readGpuLease();
      if (isActiveSingLease(latest) || (latest?.holder === 'tts' && latest.note !== 'starting')) return false;
      storeGpuLease('tts', note);
      return true;
    });
    return r.ok === true && r.value === true;
  } catch { return false; }
}

/**
 * 只清理「已证明是陈旧」的租约：活跃的 sing 租约一律保留。
 * TTS 不在听时（启动对账 / guard 看门狗 / 停止路径）都走这里，统一 holder 判定。
 *
 * @param {string} reason 写日志用。
 * @param {{readLease?: Function, writeLease?: Function}} [deps]
 * @returns {{cleared: boolean, holder: string, kept: boolean}}
 */
export function clearReclaimableLease(reason, deps = {}) {
  const read = typeof deps.readLease === 'function' ? deps.readLease : readGpuLease;
  const write = typeof deps.writeLease === 'function' ? deps.writeLease : null;
  const lease = safeReadLease(read);
  if (!lease || !lease.holder) return { cleared: false, holder: '', kept: false };
  if (isActiveSingLease(lease) || isStartingTtsLease(lease)) {
    log((lease.holder === 'sing' ? '唱歌租约仍活跃' : '语音服务正在启动') + '，保留不动（' + reason + '）');
    return { cleared: false, holder: lease.holder, kept: true };
  }
  const clear = () => {
    const current = write ? safeReadLease(read) : readGpuLease();
    if (!current?.holder) return { cleared: false, holder: '', kept: false };
    if (current.holder !== lease.holder || current.at !== lease.at || current.note !== lease.note ||
        isActiveSingLease(current) || isStartingTtsLease(current)) {
      return { cleared: false, holder: current.holder, kept: true };
    }
    if (write) write('', reason);
    else fs.rmSync(LEASE_FILE, { force: true });
    return { cleared: true, holder: current.holder, kept: false };
  };
  if (write) return clear();
  try {
    const result = withLeaseLock(clear);
    if (result.ok) return result.value;
  } catch {}
  return { cleared: false, holder: lease.holder, kept: false };
}

/** 停止路径用的端口：显式 opts.port > opts.tc.cloneUrl > config.json。 */
function stopPort(opts = {}) {
  const n = Number(opts.port);
  if (Number.isInteger(n) && n > 0 && n <= 65535) return n;
  return clonePort(opts.tc);
}

/** 只有确认是被我们停掉的那个实例的锁才清；别的实例正在起就不动它的锁。 */
function clearLockFor(pids = []) {
  const lock = readLock();
  const lockPid = Number((lock && lock.pid) || 0);
  if (lockPid && !pids.includes(lockPid)) return;
  try { fs.rmSync(LOCK_FILE, { force: true }); } catch {}
}

/**
 * 优雅停：先让 api_v2 自己退（POST /control {"command":"exit"}），它会把模型和
 * 显存放干净再退；6 秒内没退再硬杀。
 *
 * 为什么（2026-12-08）：直接 process.kill 在 Windows 上会留下半死的 uvicorn 和碎片显存，
 * 而唱歌（demucs + SVC）峰值要 2~3GB，最怕「以为释放了其实没释放」，一撞就是 OOM。
 * 同步版 stopCloneService 保留：gsv-idle 那种「只管杀」的场景用它可以，唱歌前必须走优雅停。
 */
export async function stopCloneServiceGraceful(reason = 'stop', opts = {}) {
  const port = stopPort(opts);
  const found = ttsListenerPids(port, opts);
  if (!found.pids.length) {
    if (!found.verified) log('停 api_v2 跳过：端口 ' + port + ' 上的进程认不出归属（' + (found.error || '未知') + '）');
    releaseGpuLease('tts', reason + '-none', opts);
    return { stopped: false, reason: found.verified ? 'not-running' : 'unverified', port };
  }
  const pids = found.pids;
  const pid = pids[0];
  let graceful = false;
  // 【2026-12-08 实测】GPT-SoVITS api_v2 的控制端点是 GET /control?command=exit；
  // 先发的 POST /control 会被回 405 Method Not Allowed（日志里抓到过），所以 GET 优先、POST 兜底。
  // 端口按实际配置（cloneUrl）走，不能写死 15080，否则换了端口就停不掉真的那个。
  const controlUrl = 'http://' + HOST + ':' + port + '/control';
  let accepted = false;
  try {
    const g = await fetch(controlUrl + '?command=exit', { method: 'GET', signal: AbortSignal.timeout(5000) });
    accepted = g.ok;
  } catch { /* 服务不支持 GET，试 POST */ }
  if (!accepted) {
    try {
      const p = await fetch(controlUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ command: 'exit' }),
        signal: AbortSignal.timeout(5000)
      });
      accepted = p.ok;
    } catch { /* 老版本 api_v2 没有 /control，往下走硬杀 */ }
  }
  const allDead = () => !pids.some((p) => alive(p));
  try {
    const t0 = Date.now();
    while (Date.now() - t0 < 6000) {
      if (allDead()) { graceful = true; break; }
      await new Promise((r) => setTimeout(r, 300));
    }
  } catch {}
  if (!graceful) {
    let failed = null;
    for (const target of pids) {
      try { process.kill(target); } catch (error) {
        failed = error;
        log('停 api_v2 pid=' + target + ' 失败：' + String(error?.message ?? error));
      }
    }
    if (failed && pids.every((p) => alive(p))) {
      return { stopped: false, pid, port, error: String(failed?.message ?? failed) };
    }
    const t1 = Date.now();
    while (Date.now() - t1 < 3000) {
      if (allDead()) break;
      await new Promise((r) => setTimeout(r, 200));
    }
  }
  log('主动停掉 api_v2 pid=' + pids.join(',') + '（' + reason + (graceful ? '，优雅退出' : '，强制结束') + '，port=' + port + '）');
  clearLockFor(pids);
  releaseGpuLease('tts', reason + '-stopped', opts);
  return { stopped: true, pid, pids, graceful, port };
}

// ── 空闲回收（2026-12-08，主人要求「TTS 不要常驻」）──────────────────────
// 以前靠 scripts/gsv-idle.mjs 常驻守护每 60 秒 tick 一次，默认 5 分钟才回收，
// 而且那个 node 进程自己就是「常驻」。现在改成桥接进程内的定时器：
// 谁在用谁负责收，每次 touchVoiceService 都会重排计时，默认 2 分钟没人用就优雅停掉 api_v2。
let idleTimer = null;
let idleMinutes = 2;
// 心跳文件缺失时的宽限起点（2026-12-08）：0 表示还没开始计时。
let noHeartbeatSince = 0;
const NO_HEARTBEAT_GRACE_MS = 15 * 60000;

export function setVoiceIdleMinutes(minutes) {
  const n = Number(minutes);
  if (Number.isFinite(n) && n > 0) idleMinutes = Math.min(60, Math.max(0.5, n));
  return idleMinutes;
}

export function readLastUseMs() {
  try {
    const j = JSON.parse(fs.readFileSync(HEARTBEAT, 'utf8'));
    const at = Number(j && j.at);
    return Number.isFinite(at) ? at : 0;
  } catch { return 0; }
}

/**
 * 该不该回收（纯函数，单测直接覆盖）：心跳缺失一律不动 —— 手动起的实例不该被杀。
 * 留 5 秒宽容，避免「刚合成完就判闲置」。
 */
export function shouldReapVoiceService({ lastUse, thresholdMs, now = Date.now() } = {}) {
  if (!lastUse) return false;
  if (!Number.isFinite(Number(thresholdMs)) || Number(thresholdMs) <= 0) return false;
  return now - Number(lastUse) >= Number(thresholdMs) - 5000;
}

/**
 * 安排一次空闲回收。到点先复查心跳：确实一直没人用才停，否则续下一轮。
 * deps 只给单测用（ms/isOpen/lastUse/stopFn），生产路径不传。
 * 返回本轮等待毫秒数。
 */
export function armVoiceIdleStop(minutes = idleMinutes, deps = {}) {
  if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
  const useMin = normalizeIdleStopMinutes(minutes, idleMinutes);
  const ms = Number.isFinite(Number(deps.ms)) && Number(deps.ms) > 0 ? Number(deps.ms) : Math.round(useMin * 60000);
  const probe = typeof deps.isOpen === 'function' ? deps.isOpen : isOpen;
  const lastUseOf = typeof deps.lastUse === 'function' ? deps.lastUse : readLastUseMs;
  const leaseOf = typeof deps.readLease === 'function' ? deps.readLease : readGpuLease;
  const reaper = typeof deps.stopFn === 'function' ? deps.stopFn : stopCloneServiceGraceful;
  // 探测也走实际配置端口（cloneUrl），不再写死 15080。
  const probePort = Number.isInteger(Number(deps.port)) && Number(deps.port) > 0 ? Number(deps.port) : clonePort();
  idleTimer = setTimeout(() => {
    idleTimer = null;
    void (async () => {
      try {
        // 唱歌正在占卡：哪怕 TTS 还活着、心跳也过期了，本轮都不许回收，等它唱完。
        const lease = leaseOf();
        if (isActiveSingLease(lease) || isStartingTtsLease(lease)) {
          log('唱转或语音启动中，本轮不回收 TTS');
          armVoiceIdleStop(useMin, deps);
          return;
        }
        if (!(await probe(probePort, 600))) return; // 端口不在听，本来就没在跑
        const at = lastUseOf();
        if (!at) {
          // 【2026-12-08 实测踩过】心跳文件缺失（被清理 / 从未写）原来会永远 return，
          // 结果是服务被拉起来以后永久占 2.5GB 没人收。现在给一段宽限期，过了就按
          // 「端口在听但长期没有任何使用记录」回收；心跳一回来立刻清零。
          const graceMs = Number.isFinite(Number(deps.graceMs)) && Number(deps.graceMs) > 0 ? Number(deps.graceMs) : NO_HEARTBEAT_GRACE_MS;
          if (!noHeartbeatSince) {
            noHeartbeatSince = Date.now();
            log('TTS 在听但没有心跳记录，' + Math.round(graceMs / 60000) + ' 分钟后若仍无人用就回收');
            armVoiceIdleStop(useMin, deps);
            return;
          }
          if (Date.now() - noHeartbeatSince < graceMs) { armVoiceIdleStop(useMin, deps); return; }
          const rNoHeart = await reaper('无心跳超时 ' + Math.round(graceMs / 60000) + ' 分钟回收');
          if (rNoHeart && rNoHeart.stopped) {
            noHeartbeatSince = 0;
            log('[tts] 无心跳回收：已停 api_v2 pid=' + rNoHeart.pid + (rNoHeart.graceful ? '（优雅）' : '（强制）'));
          }
          return;
        }
        noHeartbeatSince = 0;
        const idle = Date.now() - at;
        if (!shouldReapVoiceService({ lastUse: at, thresholdMs: ms })) { armVoiceIdleStop(useMin, deps); return; }
        const r = await reaper('空闲 ' + Math.round(idle / 60000) + ' 分钟回收');
        if (r && r.stopped) log('[tts] 空闲回收：已停 api_v2 pid=' + r.pid + (r.graceful ? '（优雅）' : '（强制）'));
      } catch (e) {
        log('[tts] 空闲回收失败：' + String(e?.message ?? e).slice(0, 120));
      }
    })();
  }, ms);
  if (idleTimer.unref) idleTimer.unref();
  return ms;
}

export function cancelVoiceIdleStop() {
  if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
}

/**
 * 桥接启动自检（2026-12-08）：回收定时器活在进程里，桥接/guard 一挂就丢，
 * 于是出现「TTS 被拉起、没人收、还留下 stale gpu-lease（唱歌要白等 90 秒）」。
 * 启动时对一次账：端口不在听却还挂着租约 → 清掉；端口在听 → 重新排计时。
 * deps 只给单测用（isOpen/readLease/writeLease/ms/lastUse/stopFn/graceMs）。
 */
export async function reconcileVoiceState(deps = {}) {
  const probe = typeof deps.isOpen === 'function' ? deps.isOpen : isOpen;
  const readLease = typeof deps.readLease === 'function' ? deps.readLease : readGpuLease;
  const settings = voiceWatchdogSettings(deps.tc, deps.readConfig);
  const port = Number.isInteger(Number(deps.port)) && Number(deps.port) > 0 ? Number(deps.port) : settings.port;
  const out = { listening: false, cleanedLease: false, keptLease: false, armed: false, port };
  try {
    out.listening = !!(await probe(port, 600));
    const lease = readLease();
    if (!out.listening && lease && lease.holder) {
      const result = clearReclaimableLease('reconcile-stale-lease', deps);
      out.keptLease = result.kept;
      out.cleanedLease = result.cleared;
      if (result.cleared) log('[tts] 启动自检：' + port + ' 没在听，清掉残留租约（holder=' + result.holder + '）');
    }
    if (out.listening) {
      armVoiceIdleStop(settings.idleMinutes, deps);
      out.armed = true;
    }
  } catch (e) {
    log('[tts] 启动自检失败：' + String(e?.message ?? e).slice(0, 120));
  }
  return out;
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
  const env = { ...process.env };
  const localJapaneseDict = path.join(ROOT, 'state', 'voice-runtime', 'open_jtalk_dic_utf_8-1.11');
  if (!String(env.OPEN_JTALK_DICT_DIR || '').trim() && fs.existsSync(path.join(localJapaneseDict, 'sys.dic'))) {
    env.OPEN_JTALK_DICT_DIR = localJapaneseDict;
  }
  // 2026-12-07：不能 detached。Windows 上 detached 走 DETACHED_PROCESS，会盖掉
  // windowsHide(CREATE_NO_WINDOW)，python.exe 自己再开一个新控制台——就是标题
  // "F:/tts/gsv/Scripts/python.exe" 那个黑框。去掉 detached 后子进程照样独立存活。
  const child = spawn(PYTHON, ['api_v2.py', '-a', HOST, '-p', String(port)], {
    cwd: REPO, env, windowsHide: true, stdio: ['ignore', fd, fd]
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
  if (opts.onlyIfRunning) return doEnsure(tc, opts);
  if (!inflight) inflight = doEnsure(tc, opts).finally(() => { inflight = null; });
  return inflight;
}

async function doEnsure(tc, opts) {
  const port = clonePort(tc);
  // deps 只给单测注入（isOpen/spawn/readLease/writeLease/singWaitMs/singPollMs），生产不传。
  const probe = typeof opts.isOpen === 'function' ? opts.isOpen : isOpen;
  const spawnFn = typeof opts.spawn === 'function' ? opts.spawn : spawnService;
  const readLease = typeof opts.readLease === 'function' ? opts.readLease : readGpuLease;
  const leaseDeps = { readLease };
  if (typeof opts.writeLease === 'function') leaseDeps.writeLease = opts.writeLease;
  const waitMs = Number(opts.waitMs || BOOT_WAIT_MS);
  function reserveClone(note) {
    if (!claimTtsLease(note, leaseDeps)) throw new Error('语音服务未拿到显存租约（唱歌可能正在占用），本次先用降级音色');
  }
  // 唱转在占卡（demucs + SVC 峰值 2~3GB）：等它唱完再起 TTS，别硬挤出一句「降级音色」。
  // 最多等 90 秒。等满还在唱就明确抛错走已有的 edge 降级 —— 绝不硬起 TTS 跟唱转抢显存，
  // 也绝不用 tts 租约覆盖 sing 租约（那条 2~3GB 的边界一破就是 OOM）。
  if (isActiveSingLease(safeReadLease(readLease))) {
    if (opts.onlyIfRunning) throw new Error('唱转正在使用显存，跳过补热');
    const singWaitMs = Number.isFinite(Number(opts.singWaitMs)) && Number(opts.singWaitMs) >= 0
      ? Number(opts.singWaitMs) : 90000;
    const pollMs = Number(opts.singPollMs) > 0 ? Number(opts.singPollMs) : 2000;
    log('唱转正在占显存，等它结束再唤醒 TTS（最多 ' + Math.round(singWaitMs / 1000) + ' 秒）');
    const t0 = Date.now();
    while (Date.now() - t0 < singWaitMs) {
      if (!isActiveSingLease(safeReadLease(readLease))) break;
      await new Promise((r) => setTimeout(r, pollMs));
    }
    if (isActiveSingLease(safeReadLease(readLease))) {
      log('等唱转让出显存超时，本次走降级音色（不拉起 TTS）');
      throw new Error('唱歌（唱转）正在独占显存，等 ' + Math.round(singWaitMs / 1000)
        + ' 秒还没让出来；这一条先用降级音色说，唱完再发');
    }
  }
  if (await probe(port)) { reserveClone('already-up'); touchVoiceService('already-up'); return; }
  if (opts.onlyIfRunning) throw new Error('语音服务未运行，跳过补热');
  const lock = readLock();
  const booting = lock && alive(lock.pid) && Date.now() - Number(lock.at || 0) < waitMs;
  if (booting) log('已有启动中的实例 pid=' + lock.pid + '，等它就绪');
  else {
    // 单测注入 comfyIdle，避免测试去碰共享 ComfyUI（真实路径不退让模型）。
    const idle = typeof opts.comfyIdle === 'function'
      ? await opts.comfyIdle(Number(opts.comfyWaitMs || 60000))
      : await waitComfyIdle(Number(opts.comfyWaitMs || 60000));
    if (idle === false) {
      log('等 ComfyUI 空闲超时，放弃唤醒（本次走降级音色）');
      throw new Error('ComfyUI 正在画图，暂时腾不出显存放语音服务；等画完再说，或这一条先用降级音色');
    }
    // 等待 ComfyUI 的期间可能已开始唱歌，拉起进程前必须重新抢占租约。
    reserveClone('starting');
    spawnFn(port);
  }
  const start = Date.now();
  while (Date.now() - start < waitMs) {
    if (await probe(port)) {
      log('服务就绪 port=' + port + '，等了 ' + Math.round((Date.now() - start) / 1000) + ' 秒');
      reserveClone('woke');
      touchVoiceService('woke');
      return;
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error('语音克隆服务 ' + Math.round(waitMs / 1000) + ' 秒内没起来（' + HOST + ':' + port + '），看 state/gsv-lazy.log');
}
