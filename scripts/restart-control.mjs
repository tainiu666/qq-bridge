/**
 * 本地重启控制面：报告与重启锁的原子读写、锁生命周期策略。
 *
 * 为什么独立成文件：restart-all.mjs 继续负责编排顺序与 CLI；这里只保留本地状态
 * 控制，并把「会碰磁盘/时钟/进程存活」的依赖全部显式化，离线测试可直接注入假实现。
 *
 * 设计边界：
 *   - 纯函数：buildLockRecord / serializeLockRecord / lockIsBusy 不读写任何外部状态；
 *   - IO 原语：readLockFile / readReportFile / writeJsonAtomic / acquireLock / releaseLock，
 *     默认用 node:fs，可注入 fs、时钟 now、存活探针 alive、日志 log；
 *   - 门面：createRestartControl 绑定路径与依赖，构造时不产生任何 IO。
 *
 * 本模块没有直接运行入口：import 只定义函数，不会启停服务、不会创建 state 文件。
 *
 * 保持的协议（与拆分前完全一致）：
 *   - 锁：restart-all.lock 内容 {pid, startedAt, trigger}，flag:'wx' 独占创建；
 *     只有进程已死、超龄或内容非法的陈旧锁才会被清掉后重抢；释放时只删本进程持有的锁。
 *   - 报告：restart-all.json 用 JSON.stringify(report, null, 2) 先写 .tmp 再 rename 覆盖。
 */
import fs from 'node:fs';
import path from 'node:path';

// 锁超过这么久还没有进程活着就认为持有者已经崩了，允许接手。
export const LOCK_STALE_MS = 15 * 60 * 1000;

const defaultLog = () => {};

/** 允许注入部分 fs 方法；未覆盖的方法回落到 node:fs（方便测试只伪造失败的那一步）。 */
function resolveFs(override) {
  if (!override) return fs;
  return new Proxy(fs, {
    get(target, prop, receiver) {
      if (prop in override) return override[prop];
      return Reflect.get(target, prop, receiver);
    },
  });
}

/** pid 存活探针：只发信号 0，不结束任何进程；权限不足（EPERM）也算活着。 */
export function pidAlive(pid) {
  const n = Number(pid);
  if (!Number.isFinite(n) || n <= 0) return false;
  try { process.kill(n, 0); return true; } catch (e) { return e?.code === 'EPERM'; }
}

/** 锁记录形状（纯函数）：字段顺序与旧协议保持一致。 */
export function buildLockRecord(pid, startedAt, trigger) {
  return { pid, startedAt, trigger };
}

/** 锁文件文本（纯函数）。 */
export function serializeLockRecord(pid, startedAt, trigger) {
  return JSON.stringify(buildLockRecord(pid, startedAt, trigger));
}

/**
 * 读锁文件：不存在 / 坏 JSON / null / 标量一律当没有锁；BOM 容错与旧实现一致。
 * 不抛错，不创建文件。
 */
export function readLockFile(lockPath, options = {}) {
  const io = resolveFs(options.fs);
  try {
    const raw = io.readFileSync(lockPath, 'utf8');
    const parsed = JSON.parse(String(raw).replace(/^\uFEFF/, ''));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch { return null; }
}

/** 兼容旧名：新模块里的 readLock(path, options) 接收显式路径。 */
export const readLock = readLockFile;

/**
 * 读重启报告：只接受 JSON 对象；不存在 / 坏 JSON / 数组 / 标量都返回 null。
 * 与 launch 回执的读取不同，这里不设字节上限（报告由本流程自己写，体积可控）。
 */
export function readReportFile(reportPath, options = {}) {
  const io = resolveFs(options.fs);
  try {
    const raw = io.readFileSync(reportPath, 'utf8');
    const parsed = JSON.parse(String(raw).replace(/^\uFEFF/, ''));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch { return null; }
}

export const readReport = readReportFile;

/**
 * 锁还在有效期内、且持有进程活着 → 忙。崩溃残留的锁（pid 没了、超龄、时间戳在未来）
 * 直接当没有。纯判定：不读写文件、不查进程，alive 由调用方注入。
 */
export function lockIsBusy(lock, now = Date.now(), alive = pidAlive) {
  if (!lock || !Number.isFinite(Number(lock.pid))) return false;
  const age = now - Number(lock.startedAt || 0);
  if (!Number.isFinite(age) || age < 0 || age > LOCK_STALE_MS) return false;
  return Boolean(alive(lock.pid));
}

/** 独占创建锁文件（CREATE_NEW）：已存在必然抛 EEXIST，这是防连点覆盖的第一道闸。 */
export function writeLockExclusive(lockPath, text, options = {}) {
  const io = resolveFs(options.fs);
  io.writeFileSync(lockPath, text, { encoding: 'utf8', flag: 'wx' });
}

/**
 * 原子写 JSON：先写同目录的 filePath + '.tmp'，再 rename 覆盖目标。
 * 目标文件要么是旧的完整内容，要么是新的完整内容；失败时抛错，由上层决定是否降级。
 * 失败时尽力清掉本次临时文件，避免留下半截 .tmp。
 */
export function writeJsonAtomic(filePath, value, options = {}) {
  if (typeof filePath !== 'string' || filePath === '') throw new TypeError('writeJsonAtomic 需要 filePath');
  const io = resolveFs(options.fs);
  const tmp = filePath + '.tmp';
  const text = JSON.stringify(value, null, options.space ?? 2);
  io.mkdirSync(path.dirname(filePath), { recursive: true });
  let touched = false;
  try {
    touched = true;
    io.writeFileSync(tmp, text, 'utf8');
    io.renameSync(tmp, filePath);
  } catch (error) {
    if (touched) { try { io.rmSync(tmp, { force: true }); } catch { /* 临时文件清理失败不覆盖原始错误 */ } }
    throw error;
  }
}

/**
 * 写重启报告（不抛错）：返回 true/false；失败日志保持旧文案
 * `写重启报告失败：...`，由注入的 log 输出（默认静默）。
 */
export function writeReportAtomic(reportPath, report, options = {}) {
  try {
    writeJsonAtomic(reportPath, report, options);
    return true;
  } catch (e) {
    const log = typeof options.log === 'function' ? options.log : defaultLog;
    log(`写重启报告失败：${e?.message ?? e}`);
    return false;
  }
}

export const writeReport = writeReportAtomic;

/**
 * 取锁（完整生命周期策略，返回形状与旧 acquireLock 一致）：
 *   1. 先 mkdir stateDir（失败留给下面的写入报错）；
 *   2. flag:'wx' 独占创建；成功即持锁；
 *   3. 非 EEXIST 错误（权限/只读盘等）不致命：降级继续，但通过 log 留痕；
 *   4. EEXIST → 读现有锁：有效且进程活着 → 返回 holder，不覆盖；
 *   5. 陈旧/非法锁 → 删除后重抢一次，删不掉则绝不硬闯；
 *   6. 两次都被抢/删后仍被抢先 → 返回最后一次读到的 holder 与原因。
 * 依赖注入：lockPath/stateDir/pid/trigger/now/alive/fs/log。
 */
export function acquireLock(options = {}) {
  const {
    lockPath,
    pid = process.pid,
    trigger = 'cli',
    now = Date.now,
    alive = pidAlive,
    log = defaultLog,
  } = options;
  if (typeof lockPath !== 'string' || lockPath === '') throw new TypeError('acquireLock 需要 lockPath');
  const stateDir = options.stateDir || path.dirname(lockPath);
  const io = resolveFs(options.fs);
  try { io.mkdirSync(stateDir, { recursive: true }); } catch { /* 目录建不出来下面会报 EEXIST/ENOENT */ }
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeLockExclusive(lockPath, serializeLockRecord(pid, now(), trigger), { fs: io });
      return { ok: true };
    } catch (error) {
      if (error?.code !== 'EEXIST') {
        // 锁文件写不进去（权限/只读盘等）不致命：最坏情况退化成并发一次，但要留痕
        log(`取锁失败（${error?.code ?? error?.message ?? error}），继续执行（并发保护降级）`);
        return { ok: true, degraded: true };
      }
    }
    const existing = readLockFile(lockPath, { fs: io });
    if (lockIsBusy(existing, now(), alive)) return { ok: false, holder: existing };
    // 陈旧锁：持有进程已死 / 超龄 / 内容非法 → 清掉再抢一次独占创建
    try {
      io.rmSync(lockPath, { force: true });
    } catch (error) {
      // 删不掉就绝不硬闯：两个流程同时往下走比直接放弃危险得多
      return { ok: false, holder: existing, reason: `陈旧锁删不掉（${error?.code ?? '未知'}）` };
    }
    log(`清掉陈旧锁${existing?.pid ? ` pid=${existing.pid}` : ''}，重新抢锁`);
  }
  return { ok: false, holder: readLockFile(lockPath, { fs: io }), reason: '抢锁时被其它进程抢先' };
}

/**
 * 释放锁：只有锁里记录的 pid 与当前进程一致才删；读不到、换主、已删除或删失败
 * 都安静返回 false，绝不误删别人的锁。返回 true 表示本次确实删掉了自己的锁。
 */
export function releaseLock(options = {}) {
  const { lockPath, pid = process.pid } = options;
  if (typeof lockPath !== 'string' || lockPath === '') return false;
  const io = resolveFs(options.fs);
  const held = readLockFile(lockPath, { fs: io });
  if (!held || Number(held.pid) !== Number(pid)) return false;
  try { io.unlinkSync(lockPath); return true; } catch { return false; }
}

/**
 * 编排器门面：把 stateDir / reportPath / lockPath / pid / trigger / now / alive / fs / log
 * 绑定成方法。构造本身零 IO；所有方法都委托给上面的独立原语，便于单测。
 */
export function createRestartControl(options = {}) {
  const {
    reportPath: reportOverride,
    lockPath: lockOverride,
    pid = process.pid,
    trigger = 'cli',
    now = Date.now,
    alive = pidAlive,
    log = defaultLog,
  } = options;
  const stateDir = options.stateDir || '';
  const reportPath = reportOverride || (stateDir ? path.join(stateDir, 'restart-all.json') : '');
  const lockPath = lockOverride || (stateDir ? path.join(stateDir, 'restart-all.lock') : '');
  const dir = stateDir || path.dirname(reportPath || lockPath || '.');
  const io = resolveFs(options.fs);
  return {
    stateDir: dir,
    reportPath,
    lockPath,
    readLock: () => readLockFile(lockPath, { fs: io }),
    lockIsBusy: (lock, at = now(), aliveFn = alive) => lockIsBusy(lock, at, aliveFn),
    acquireLock: () => acquireLock({ lockPath, stateDir: dir, pid, trigger, now, alive, fs: io, log }),
    releaseLock: () => releaseLock({ lockPath, pid, fs: io }),
    readReport: () => readReportFile(reportPath, { fs: io }),
    writeReport: (report) => writeReportAtomic(reportPath, report, { fs: io, log }),
  };
}

/** 只要报告存储时可用的小门面（仍委托同一套原子写/读）。 */
export function createReportStore(options = {}) {
  const control = createRestartControl(options);
  return {
    path: control.reportPath,
    read: control.readReport,
    write: control.writeReport,
  };
}
