// ── 原子文件 / JSON 配置读写工具（从 bridge.js 抽出） ────────────────────────
// 纯 fs/path/crypto 依赖；同步接口无模块级状态，行为、错误文案、持久化格式与抽出前一致。
//   · readJsonSafe：兼容 UTF-8 BOM；required=true 时读取/解析失败直接抛错（启动必需配置 fail-fast）。
//   · renameWithRetry：Windows 上 rename 覆盖被占用目标会 EPERM/EBUSY/EACCES，退避重试至多 attempts 次。
//   · atomicWrite*：同目录随机临时名（pid + 随机字节）→ 0600 → 写入 → fsync → rename；失败清理临时文件。
//   · createAsyncConfigWriter / atomicWrite*Async / flushAsyncWrites：按文件串行、合并同文件的待写内容，
//     最后一次入队的内容胜出（旧结果不会覆盖新结果）；默认同样 fsync 后 rename，失败清理临时文件。
//     统计只保留聚合计数与耗时，不含路径、内容等敏感信息。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

// 读取 JSON 文件并容错：Windows 下常见 UTF-8 BOM（\uFEFF）会令 JSON.parse 失败。
// required=true 时文件缺失或解析失败直接抛错（用于启动必需配置，fail-fast）。
export function readJsonSafe(file, fallback, required = false) {
  try {
    let text = fs.readFileSync(file, 'utf8');
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    return JSON.parse(text);
  } catch (error) {
    if (required) throw new Error(`配置文件读取/解析失败：${file}（${error?.message ?? error}）`);
    return fallback;
  }
}

/**
 * 原子替换：`fs.renameSync` 覆盖一个「正被别人打开」的目标，在 Windows 上会抛 EPERM
 * （Defender / 编辑器 / 资源管理器预览 / 云同步都可能在这个窗口里碰它）。
 * 实测本机可复现。这里退避重试几次；实在不行才抛，让调用方决定怎么提示。
 */
// 【2026-11-18 修·P2】退避从 4 次×40ms 递减到 3 次×25ms：调用点大多在收发消息热路径上，
// 同步 Atomics.wait 期间整个事件循环是停的（最长 ~400ms 会让 QQ 心跳和事件流一起卡住）。
export function renameWithRetry(from, to, attempts = 3) {
  let lastError;
  for (let i = 0; i < attempts; i += 1) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (error) {
      lastError = error;
      if (error?.code !== 'EPERM' && error?.code !== 'EBUSY' && error?.code !== 'EACCES') throw error;
      // 同步忙等一小会儿：调用点大多在启动/收尾路径，不值得为它改成异步。
      try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * (i + 1)); } catch {}
    }
  }
  throw lastError;
}

// 临时文件名：与历史实现保持一致（pid + 6 字节随机十六进制），避免固定临时名被并发/符号链接攻击利用。
function makeTempPath(file) {
  return `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
}

// 同步写入核心：synced=true 时显式 fsync 再 rename（rename 只保证目录项原子替换，不保证数据落盘）；
// synced=false 保持 atomicWriteText 原有行为（不 fsync）。两条路径共用临时名与失败清理。
function writeCoreSync(file, text, synced) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = makeTempPath(file);
  let fd = null;
  try {
    if (synced) {
      fd = fs.openSync(tmp, 'w', 0o600);
      fs.writeFileSync(fd, text, { encoding: 'utf8' });
      try { fs.fsyncSync(fd); } catch { /* 有些文件系统/网络盘不支持 fsync，退化为原行为 */ }
      fs.closeSync(fd);
      fd = null;
    } else {
      fs.writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 });
    }
    renameWithRetry(tmp, file);
  } catch (error) {
    if (fd !== null) { try { fs.closeSync(fd); } catch {} }
    // 失败时别把随机名临时文件留在 state/ 里当垃圾。
    try { fs.unlinkSync(tmp); } catch {}
    throw error;
  }
}

// 原子写 JSON 文件：先写唯一临时文件再 rename，避免进程中断写坏配置。
export function atomicWriteJson(file, obj) {
  writeCoreSync(file, JSON.stringify(obj, null, 2) + '\n', true);
}

// 【2026-11-18 修·P2】给「调用方已经有序列化好的文本」用的原子写：
// social-v2.json 原来先 JSON.stringify 一次做对比、再让 atomicWriteJson 序列化第二遍，
// 几百 KB 的对象每次状态变更都要双份序列化，全在消息热路径上。
export function atomicWriteTextSynced(file, text) {
  writeCoreSync(file, text, true);
}

// 原子写文本文件。
export function atomicWriteText(file, text) {
  writeCoreSync(file, text, false);
}

// ── 异步合并写入（按文件有序、可 flush、可统计） ────────────────────────────

const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function renameAsyncWithRetry(from, to, attempts = 3) {
  let lastError;
  for (let i = 0; i < attempts; i += 1) {
    try {
      await fs.promises.rename(from, to);
      return;
    } catch (error) {
      lastError = error;
      if (!RETRYABLE_RENAME_CODES.has(error?.code)) throw error;
      await delay(25 * (i + 1));
    }
  }
  throw lastError;
}

// 异步写入核心：与同步版本同临时名、同 0600、同 fsync→rename 顺序、同失败清理。
async function writeCoreAsync(file, text, options = {}) {
  const synced = options?.synced !== false;
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  const tmp = makeTempPath(file);
  let handle = null;
  try {
    if (synced) {
      handle = await fs.promises.open(tmp, 'w', 0o600);
      await fs.promises.writeFile(handle, text, { encoding: 'utf8' });
      try { await handle.sync(); } catch { /* 同同步接口：不支持 fsync 的文件系统退化为仅 rename */ }
      await handle.close();
      handle = null;
    } else {
      await fs.promises.writeFile(tmp, text, { encoding: 'utf8', mode: 0o600 });
    }
    await renameAsyncWithRetry(tmp, file);
  } catch (error) {
    if (handle !== null) { try { await handle.close(); } catch {} }
    try { await fs.promises.unlink(tmp); } catch {}
    throw error;
  }
}

function emptyStats() {
  return { started: 0, succeeded: 0, failed: 0, coalesced: 0, totalDurationMs: 0, maxDurationMs: 0, lastDurationMs: 0 };
}

const roundMs = (value) => Math.round(value * 1000) / 1000;

/**
 * 创建一个异步配置写入器：
 *   · 同一文件严格串行：上一笔落盘后才写下一笔；等待期间同文件的新内容合并为最新一份（最后一次入队胜出）。
 *   · writeJson/writeText 返回的 Promise 在包含其内容（或更新的合并内容）的那笔写成功后 resolve；写失败则 reject。
 *   · 失败的那笔会 reject 对应等待者，但队列继续处理之后合并进来的最新内容（可恢复）。
 *   · flush(file?) 等该文件（或缺省为全部文件）当前的写入全部结束；失败已通过各写 Promise 体现，flush 本身不 reject。
 *   · getStats() 只返回聚合计数与耗时（无路径/内容）；resetStats() 清零。
 * options.writeText 仅用于测试注入，签名 (file, text, { synced }) => Promise。
 */
export function createAsyncConfigWriter(options = {}) {
  const execute = typeof options?.writeText === 'function' ? options.writeText : writeCoreAsync;
  const queues = new Map();
  const failedKeys = new Set(); // 最近一次写失败、尚未被后续成功写覆盖的文件
  let lastFailure = null; // { code, at }，不含路径/内容
  let stats = emptyStats();

  function snapshot(onlyKey = null) {
    let activeFiles = 0, runningFiles = 0, pendingFiles = 0, drainWaiters = 0;
    for (const [key, q] of queues) {
      if (onlyKey && key !== onlyKey) continue;
      if (q.running || q.pending) activeFiles += 1;
      if (q.running) runningFiles += 1;
      if (q.pending) pendingFiles += 1;
      drainWaiters += q.drainWaiters.length;
    }
    const unconfirmedFiles = onlyKey ? (failedKeys.has(onlyKey) ? 1 : 0) : failedKeys.size;
    return { activeFiles, runningFiles, pendingFiles, drainWaiters, unconfirmedFiles };
  }

  function activeFileCount() {
    let count = 0;
    for (const q of queues.values()) if (q.running || q.pending) count += 1;
    return count;
  }

  function flushFile(key) {
    const q = queues.get(key);
    if (!q || (!q.running && !q.pending)) return Promise.resolve();
    return new Promise((resolve) => q.drainWaiters.push(resolve));
  }

  function pump(key, q) {
    if (q.running) return;
    q.running = true;
    (async () => {
      try {
        while (q.pending) {
          const batch = q.pending;
          q.pending = null;
          stats.started += 1;
          const startedAt = process.hrtime.bigint();
          let failure = null;
          try {
            await execute(q.file, batch.text, { synced: batch.synced });
            stats.succeeded += 1;
            failedKeys.delete(key);
          } catch (error) {
            stats.failed += 1;
            lastFailure = { code: /^E[A-Z0-9_]{1,24}$/.test(error?.code) ? error.code : 'ERROR', at: Date.now() };
            failedKeys.add(key);
            failure = error;
          }
          const elapsedMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
          stats.totalDurationMs += elapsedMs;
          if (elapsedMs > stats.maxDurationMs) stats.maxDurationMs = elapsedMs;
          stats.lastDurationMs = elapsedMs;
          for (const waiter of batch.waiters) {
            if (failure) waiter.reject(failure);
            else waiter.resolve();
          }
        }
      } finally {
        q.running = false;
        if (q.pending) {
          pump(key, q);
        } else {
          const waiters = q.drainWaiters.splice(0);
          for (const resolve of waiters) resolve();
          if (queues.get(key) === q) queues.delete(key);
        }
      }
    })();
  }

  function enqueue(file, text, opts = {}) {
    const synced = opts?.synced !== false;
    const key = path.resolve(file);
    let q = queues.get(key);
    if (!q) {
      q = { file, running: false, pending: null, drainWaiters: [] };
      queues.set(key, q);
    }
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject };
      if (q.pending) {
        // 合并：新内容替换待写内容，旧等待者跟随这笔一起结算（其顺序要求被更新的内容覆盖满足）。
        q.pending.text = text;
        q.pending.synced = q.pending.synced || synced;
        q.pending.waiters.push(waiter);
        stats.coalesced += 1;
      } else {
        q.pending = { text, synced, waiters: [waiter] };
        pump(key, q);
      }
    });
  }

  function writeJson(file, obj, opts = {}) {
    let text;
    try {
      text = JSON.stringify(obj, null, 2) + '\n';
    } catch (error) {
      return Promise.reject(error);
    }
    return enqueue(file, text, opts);
  }

  function writeText(file, text, opts = {}) {
    return enqueue(file, text, opts);
  }

  async function flush(file) {
    const onlyKey = file !== undefined && file !== null ? path.resolve(file) : null;
    const failedBefore = stats.failed;
    if (onlyKey) {
      await flushFile(onlyKey);
    } else {
      for (;;) {
        const keys = [];
        for (const [key, q] of queues) if (q.running || q.pending) keys.push(key);
        if (keys.length === 0) break;
        await Promise.all(keys.map(flushFile));
      }
    }
    const snap = snapshot(onlyKey);
    return {
      ok: snap.activeFiles === 0 && snap.unconfirmedFiles === 0,
      failed: stats.failed - failedBefore,
      ...snap,
      lastFailureCode: lastFailure?.code ?? null,
    };
  }

  function diagnostics() {
    const snap = snapshot();
    return {
      started: stats.started,
      succeeded: stats.succeeded,
      failed: stats.failed,
      coalesced: stats.coalesced,
      activeFiles: snap.activeFiles,
      runningFiles: snap.runningFiles,
      pendingFiles: snap.pendingFiles,
      drainWaiters: snap.drainWaiters,
      unconfirmedFiles: snap.unconfirmedFiles,
      lastFailureCode: lastFailure?.code ?? null,
      lastFailureAt: lastFailure?.at ?? 0,
      totalDurationMs: roundMs(stats.totalDurationMs),
      maxDurationMs: roundMs(stats.maxDurationMs),
      lastDurationMs: roundMs(stats.lastDurationMs),
    };
  }

  function getStats() {
    return {
      started: stats.started,
      succeeded: stats.succeeded,
      failed: stats.failed,
      coalesced: stats.coalesced,
      activeFiles: activeFileCount(),
      totalDurationMs: roundMs(stats.totalDurationMs),
      maxDurationMs: roundMs(stats.maxDurationMs),
      lastDurationMs: roundMs(stats.lastDurationMs),
    };
  }

  function resetStats() {
    stats = emptyStats();
  }

  return { writeJson, writeText, flush, diagnostics, getStats, resetStats };
}

const defaultAsyncWriter = createAsyncConfigWriter();

// 主会话接入用：模块级默认写入器（同一文件的所有调用共享同一条有序合并队列）。
export function atomicWriteJsonAsync(file, obj, options) {
  return defaultAsyncWriter.writeJson(file, obj, options);
}

export function atomicWriteTextAsync(file, text, options) {
  return defaultAsyncWriter.writeText(file, text, options);
}

export function flushAsyncWrites(file) {
  return defaultAsyncWriter.flush(file);
}

export function getAsyncWriteDiagnostics() { return defaultAsyncWriter.diagnostics(); }

export function getAsyncWriteStats() {
  return defaultAsyncWriter.getStats();
}

export function resetAsyncWriteStats() {
  defaultAsyncWriter.resetStats();
}
