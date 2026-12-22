// GPU 租约统一仲裁层（state/gpu-lease.json）。
//
// 背景：8G 卡上 ComfyUI（画图）/ GPT-SoVITS（合成）/ 唱歌（demucs + SVC）
// 只能有一个主角。这里把「谁在占显存」登记成一张小 JSON：
//   { holder: 'tts' | 'sing' | 'draw', note, at, [ttlMs] }
// 所有写 / 换 / 删都在同一把跨进程文件锁里做「读—判—改」，锁超过 5 秒视为
// 进程崩溃残留直接破掉。默认租约文件为 <repo>/state/gpu-lease.json，
// 可用环境变量 QQB_GPU_LEASE_FILE 覆盖；单测可用 createGpuLease({ root }) 或
// 各接口的可选 file / deps.file 指向临时目录，不碰正式 state。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MODULE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function envPositiveNumber(name, fallback) {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

// 唱歌租约有效期 15 分钟（与 guard 看门狗默认窗口一致）。
export const SING_LEASE_TTL_MS = 15 * 60000;

// TTS 启动等待窗口；与 voice-ensure 共用同一个环境变量 GSV_BOOT_WAIT_MS。
export const BOOT_WAIT_MS = envPositiveNumber('GSV_BOOT_WAIT_MS', 90000);

// 画图租约默认 10 分钟，可用 QQB_DRAW_LEASE_TTL_MS 覆盖；也可写进 lease.ttlMs。
export const DRAW_LEASE_TTL_MS = envPositiveNumber('QQB_DRAW_LEASE_TTL_MS', 10 * 60000);

const LEASE_LOCK_STALE_MS = 5000;
const LOCK_SPIN_MS = 8;

/** 读租约，读失败 / 坏 JSON / 空文件一律当没有（不能让旧状态把调用方带崩）。 */
function readLeaseFile(file) {
  // Match Python. Missing is free, unreadable is busy, malformed ages out after one TTL.
  const unknown = { holder: 'unknown', note: 'unreadable' };
  try {
    const lease = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    if (['draw','sing','tts'].includes(lease?.holder) && typeof lease.at !== 'boolean' &&
        Number.isFinite(Number(lease.at)) && Number(lease.at) > 0) return lease;
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    if (!(err instanceof SyntaxError)) return unknown;
  }
  try {
    return Date.now() - fs.statSync(file).mtimeMs < DRAW_LEASE_TTL_MS ? unknown : null;
  } catch { return unknown; }
}

function safeRead(read) {
  try { return read(); } catch { return null; }
}

/** 原子写租约：同目录临时文件 + rename；仅在需要时带 ttlMs（draw 自定义有效期）。 */
function storeLeaseFile(file, holder, note, ttlMs) {
  try { fs.mkdirSync(path.dirname(file), { recursive: true }); } catch {}
  const record = { holder, note, at: Date.now() };
  const ttl = Number(ttlMs);
  if (ttlMs !== undefined && ttlMs !== null && Number.isFinite(ttl) && ttl > 0) record.ttlMs = ttl;
  const temporary = file + '.' + process.pid + '.tmp';
  try {
    fs.writeFileSync(temporary, JSON.stringify(record), 'utf8');
    fs.renameSync(temporary, file);
  } finally {
    try { fs.rmSync(temporary, { force: true }); } catch {}
  }
}

/**
 * 租约文件跨进程互斥锁（锁文件 = 租约文件 + '.lock'）。
 * 同步自旋（Atomics.wait 不占 CPU）；超过 5 秒的残留锁直接破掉。
 */
function withLeaseLock(file, fn, timeoutMs = 500) {
  const lockFile = file + '.lock';
  try { fs.mkdirSync(path.dirname(lockFile), { recursive: true }); } catch {}
  const started = Date.now();
  let fd = null;
  while (Date.now() - started < timeoutMs) {
    try { fd = fs.openSync(lockFile, 'wx'); break; }
    catch {
      try {
        if (Date.now() - fs.statSync(lockFile).mtimeMs > LEASE_LOCK_STALE_MS) {
          fs.rmSync(lockFile, { force: true });
          continue;
        }
      } catch {}
      try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, LOCK_SPIN_MS); } catch {}
    }
  }
  if (fd === null) return { ok: false, value: undefined };
  try { return { ok: true, value: fn() }; }
  finally {
    try { fs.closeSync(fd); } catch {}
    try { fs.rmSync(lockFile, { force: true }); } catch {}
  }
}

/** 唱歌租约是否仍活跃（旧格式缺时间戳算无法证明活跃，允许回收）。 */
export function isActiveSingLease(lease, now = Date.now()) {
  if (!lease || lease.holder !== 'sing') return false;
  const at = Number(lease.at);
  if (!Number.isFinite(at) || at <= 0) return false;
  return now - at < SING_LEASE_TTL_MS;
}

/** TTS 是否正处于启动窗口（woke 后的常驻租约没有 TTL，由停止/对账路径交还）。 */
export function isStartingTtsLease(lease, now = Date.now()) {
  if (lease?.holder !== 'tts' || lease.note !== 'starting') return false;
  const at = Number(lease.at);
  return at > 0 && now >= at && now - at < BOOT_WAIT_MS;
}

/** 活跃 / 启动中的 TTS 租约：画图不能被在跑的 TTS 抢占。 */
export function isActiveTtsLease(lease, now = Date.now()) {
  if (!lease || lease.holder !== 'tts') return false;
  if (lease.note === 'starting') return isStartingTtsLease(lease, now);
  const at = Number(lease.at);
  return Number.isFinite(at) && at > 0;
}

/** 画图租约是否仍活跃；自定义 ttlMs 优先，否则用 DRAW_LEASE_TTL_MS 默认值。 */
export function isActiveDrawLease(lease, now = Date.now()) {
  if (!lease || lease.holder !== 'draw') return false;
  const at = Number(lease.at);
  if (!Number.isFinite(at) || at <= 0) return false;
  const custom = Number(lease.ttlMs);
  const ttl = Number.isFinite(custom) && custom > 0 ? custom : DRAW_LEASE_TTL_MS;
  return now - at < ttl;
}

/** 释放判定：只释放自己的 holder；活跃 sing / active draw / 启动中 tts 不被误清。 */
function canReleaseLease(lease, expected, now = Date.now()) {
  if (!lease || !lease.holder || lease.holder === 'unknown') return false;
  if (expected && lease.holder !== expected) return false;
  if (expected !== 'sing' && isActiveSingLease(lease, now)) return false;
  if (expected !== 'draw' && isActiveDrawLease(lease, now)) return false;
  if (isStartingTtsLease(lease, now)) return false;
  return true;
}

function normalizeDeps(deps) {
  return typeof deps === 'string' ? { file: deps } : (deps && typeof deps === 'object' ? deps : {});
}

function normalizeDrawInput(input, waitMs, ttlMs, file) {
  if (typeof input === 'string') return { note: input, waitMs, ttlMs, file };
  return input && typeof input === 'object' ? input : { waitMs, ttlMs, file };
}

/**
 * 创建一个绑定到指定 root 的租约客户端（voice-ensure 用自己 ROOT 创建，
 * 这样测试把 voice-ensure.js 单独拷到临时目录时，租约仍落在临时 state 下）。
 * options: { root?, log? }。显式 file / 环境变量优先于 root 默认路径。
 */
export function createGpuLease(options = {}) {
  const root = options.root ? path.resolve(String(options.root)) : MODULE_ROOT;
  const defaultFile = path.join(root, 'state', 'gpu-lease.json');
  const log = typeof options.log === 'function' ? options.log : () => {};

  function fileOf(arg) {
    let explicit;
    if (typeof arg === 'string') explicit = arg;
    else if (arg && typeof arg === 'object') explicit = arg.file;
    if (explicit) return path.resolve(String(explicit));
    const envFile = process.env.QQB_GPU_LEASE_FILE;
    if (envFile) return path.resolve(String(envFile));
    return defaultFile;
  }

  function readGpuLease(fileArg) {
    return readLeaseFile(fileOf(fileArg));
  }

  function releaseGpuLease(expectedHolder, note = '', deps = {}) {
    const d = normalizeDeps(deps);
    const file = fileOf(d.file);
    const read = typeof d.readLease === 'function' ? d.readLease : () => readLeaseFile(file);
    const write = typeof d.writeLease === 'function' ? d.writeLease : null;
    const expected = String(expectedHolder || '');
    const canRelease = (lease) => canReleaseLease(lease, expected) &&
      (d.expectedNote === undefined || lease.note === d.expectedNote);
    // 单测注入路径：判定逻辑与生产完全一致，只是不碰盘。
    if (write) {
      if (!canRelease(safeRead(read))) return false;
      if (!canRelease(safeRead(read))) return false;
      write('', note);
      return true;
    }
    // 生产路径：锁内「读—判—删」。
    try {
      const r = withLeaseLock(file, () => {
        if (!canRelease(readLeaseFile(file))) return false;
        fs.rmSync(file, { force: true });
        return true;
      });
      return r.ok === true && r.value === true;
    } catch { return false; }
  }

  function writeGpuLease(holder, note = '', opts = {}) {
    const o = normalizeDeps(opts);
    const file = fileOf(o.file);
    try {
      if (!holder) return releaseGpuLease('', note, o);
      const result = withLeaseLock(file, () => {
        const current = readLeaseFile(file);
        if (current?.holder === 'unknown') return false;
        // 任何非 draw 写入都不能覆盖活跃画图租约。
        if (holder !== 'draw' && isActiveDrawLease(current)) return false;
        // draw 写入不能覆盖活跃唱歌 / 活跃或启动中的 TTS。
        if (holder === 'draw' && (isActiveSingLease(current) || isActiveTtsLease(current))) return false;
        if (holder !== 'sing' && isActiveSingLease(current)) return false;
        if (holder === 'sing' && isStartingTtsLease(current)) return false;
        const ttl = holder === 'draw'
          ? (o.ttlMs !== undefined ? o.ttlMs : (current?.holder === 'draw' ? current.ttlMs : undefined))
          : undefined;
        storeLeaseFile(file, holder, note, ttl);
        return true;
      });
      return result.ok && result.value === true;
    } catch { return false; }
  }

  function claimTtsLease(note = 'tts', deps = {}) {
    const d = normalizeDeps(deps);
    const file = fileOf(d.file);
    const read = typeof d.readLease === 'function' ? d.readLease : () => readLeaseFile(file);
    const write = typeof d.writeLease === 'function' ? d.writeLease : null;
    const first = safeRead(read);
    if (isActiveSingLease(first) || isActiveDrawLease(first)) return false;
    function claim(latest, save) {
      if (latest?.holder === 'unknown') return false;
      if (isActiveSingLease(latest) || isActiveDrawLease(latest)) return false;
      // 预热和连续合成共用同一服务。复用只刷新心跳，不能覆盖其他启动者或唱歌的租约。
      if (latest?.holder === 'tts' && latest.note !== 'starting') return note === 'already-up';
      if (note === 'starting' && isStartingTtsLease(latest)) return false;
      return save('tts', note) !== false;
    }
    if (write) return claim(safeRead(read), write);
    try {
      const r = withLeaseLock(file, () => claim(readLeaseFile(file), (holder, n) => {
        storeLeaseFile(file, holder, n);
        return true;
      }));
      return r.ok === true && r.value === true;
    } catch { return false; }
  }

  function claimSingingLease(options = {}) {
    const opts = typeof options === 'string' ? { file: options } : (options && typeof options === 'object' ? options : {});
    const file = fileOf(opts.file);
    const waitRaw = Number(opts.waitMs);
    const waitMs = Number.isFinite(waitRaw) && waitRaw >= 0 ? waitRaw : BOOT_WAIT_MS;
    const pollRaw = Number(opts.pollMs);
    const pollMs = Number.isFinite(pollRaw) && pollRaw > 0 ? pollRaw : 250;
    const deadline = Date.now() + waitMs;
    return (async () => {
      while (!writeGpuLease('sing', 'singSong', { file })) {
        const current = readLeaseFile(file);
        if (isActiveSingLease(current) || Date.now() >= deadline) return false;
        // 等 TTS 启动窗口 / 画图租约让位；其它情况不空等。
        if (current?.holder !== 'tts' && !isActiveDrawLease(current)) return false;
        const left = deadline - Date.now();
        if (left <= 0) return false;
        await new Promise((resolve) => setTimeout(resolve, Math.min(pollMs, left)));
      }
      return true;
    })();
  }

  function clearReclaimableLease(reason, deps = {}) {
    const d = normalizeDeps(deps);
    const file = fileOf(d.file);
    const read = typeof d.readLease === 'function' ? d.readLease : () => readLeaseFile(file);
    const write = typeof d.writeLease === 'function' ? d.writeLease : null;
    const lease = safeRead(read);
    if (!lease || !lease.holder) return { cleared: false, holder: '', kept: false };
    const keepReason = (l) => {
      if (l?.holder === 'unknown') return 'unknown';
      if (isActiveSingLease(l)) return 'sing';
      if (isActiveDrawLease(l)) return 'draw';
      if (isStartingTtsLease(l)) return 'tts-starting';
      return '';
    };
    const keptBy = keepReason(lease);
    if (keptBy) {
      const label = keptBy === 'unknown' ? '租约不可读' : keptBy === 'sing' ? '唱歌租约仍活跃' : (keptBy === 'draw' ? '画图租约仍活跃' : '语音服务正在启动');
      log(label + '，保留不动（' + reason + '）');
      return { cleared: false, holder: lease.holder, kept: true };
    }
    const clear = () => {
      const current = write ? safeRead(read) : readLeaseFile(file);
      if (!current?.holder) return { cleared: false, holder: '', kept: false };
      if (current.holder !== lease.holder || current.at !== lease.at || current.note !== lease.note ||
          isActiveSingLease(current) || isStartingTtsLease(current) || isActiveDrawLease(current)) {
        return { cleared: false, holder: current.holder, kept: true };
      }
      if (write) write('', reason);
      else fs.rmSync(file, { force: true });
      return { cleared: true, holder: current.holder, kept: false };
    };
    if (write) return clear();
    try {
      const result = withLeaseLock(file, clear);
      if (result.ok) return result.value;
    } catch {}
    return { cleared: false, holder: lease.holder, kept: false };
  }

  async function claimDrawLease(input = {}, waitMs, ttlMs, file) {
    const opts = normalizeDrawInput(input, waitMs, ttlMs, file);
    const targetFile = fileOf(opts.file);
    const note = opts.note !== undefined && opts.note !== null ? String(opts.note) : 'draw';
    const waitRaw = Number(opts.waitMs);
    const waitMsUse = Number.isFinite(waitRaw) && waitRaw > 0 ? waitRaw : 0;
    const pollRaw = Number(opts.pollMs);
    const pollMs = Number.isFinite(pollRaw) && pollRaw > 0 ? pollRaw : 200;
    const ttl = opts.ttlMs !== undefined && opts.ttlMs !== null ? opts.ttlMs : undefined;
    const deadline = Date.now() + waitMsUse;
    while (true) {
      try {
        const r = withLeaseLock(targetFile, () => {
          const current = readLeaseFile(targetFile);
          if (current?.holder === 'unknown') return false;
          if (isActiveSingLease(current) || isActiveTtsLease(current) || isActiveDrawLease(current)) return false;
          storeLeaseFile(targetFile, 'draw', note, ttl);
          return true;
        });
        if (r.ok && r.value === true) return true;
      } catch { /* 锁/IO 抖动按占用处理，继续等到 waitMs 上限 */ }
      const left = deadline - Date.now();
      if (left <= 0) return false;
      await new Promise((resolve) => setTimeout(resolve, Math.min(pollMs, left)));
    }
  }

  function releaseDrawLease(note = '', opts = {}) {
    return releaseGpuLease('draw', note, opts);
  }

  function renewGpuLease(holder, note = '', opts = {}) {
    const o = normalizeDeps(opts);
    const file = fileOf(o.file);
    try {
      const r = withLeaseLock(file, () => {
        const current = readLeaseFile(file);
        if (!current || current.holder !== holder) return false;
        if (o.expectedNote !== undefined && current.note !== o.expectedNote) return false;
        const active = holder === 'sing' ? isActiveSingLease(current)
          : (holder === 'draw' ? isActiveDrawLease(current)
            : (holder === 'tts' ? isActiveTtsLease(current) : false));
        if (!active) return false;
        const ttl = holder === 'draw'
          ? (o.ttlMs !== undefined ? o.ttlMs : current.ttlMs)
          : undefined;
        storeLeaseFile(file, holder, note || current.note || '', ttl);
        return true;
      });
      return r.ok === true && r.value === true;
    } catch { return false; }
  }

  return {
    readGpuLease,
    writeGpuLease,
    releaseGpuLease,
    claimTtsLease,
    claimSingingLease,
    clearReclaimableLease,
    claimDrawLease,
    releaseDrawLease,
    renewGpuLease
  };
}

const defaultLease = createGpuLease();

export function readGpuLease(file) { return defaultLease.readGpuLease(file); }
export function writeGpuLease(holder, note = '', opts = {}) { return defaultLease.writeGpuLease(holder, note, opts); }
export function releaseGpuLease(expectedHolder, note = '', deps = {}) { return defaultLease.releaseGpuLease(expectedHolder, note, deps); }
export function claimTtsLease(note = 'tts', deps = {}) { return defaultLease.claimTtsLease(note, deps); }
export function claimSingingLease(options = {}) { return defaultLease.claimSingingLease(options); }
export function clearReclaimableLease(reason, deps = {}) { return defaultLease.clearReclaimableLease(reason, deps); }
export async function claimDrawLease(options = {}, waitMs, ttlMs, file) {
  return defaultLease.claimDrawLease(options, waitMs, ttlMs, file);
}
export function releaseDrawLease(note = '', opts = {}) { return defaultLease.releaseDrawLease(note, opts); }
export function renewGpuLease(holder, note = '', opts = {}) { return defaultLease.renewGpuLease(holder, note, opts); }
