// 守护单实例锁的纯决策模块。
// 不直接读锁文件、不查进程、不调用 process.exit；文件访问、进程查询、日志与退出都通过依赖注入，
// 因此 import 本模块没有副作用，可在不启动 guard.mjs 的情况下离线单测。
import fs from 'node:fs'
import crypto from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { nodeScript, parseLockPid } from '../scripts/stop-bridge-instance.mjs'

/** 仓库根目录：src/guard-instance.js 的上一级；只做路径推导，不访问文件系统。 */
export const GUARD_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const GUARD_ENTRY = 'guard.mjs'

/**
 * 判断进程记录是不是本项目的 guard 守护。
 * 必须是 node（node/node.exe），且 node 的脚本入口是相对的 guard.mjs（兼容旧启动器）
 * 或 <root>/guard.mjs。仅 PID 存活、或别的项目/别的脚本里的 node 都不算。
 */
export function isGuardNodeProcess(proc, root = GUARD_ROOT) {
  if (!proc || !/^node(?:\.exe)?$/i.test(String(proc.name ?? ''))) return false
  const entry = path.win32.normalize(nodeScript(proc.commandLine)).toLowerCase()
  // 已有任务的旧启动器用相对路径，调用方通过本项目的 guard.lock 找到该 PID。
  if (entry === GUARD_ENTRY) return true
  if (typeof root !== 'string' || !root.trim()) return false
  const projectEntry = path.win32.normalize(path.win32.join(root, GUARD_ENTRY)).toLowerCase()
  return entry === projectEntry
}

/** 解析 guard.lock：兼容旧版纯数字与 { pid } JSON；空锁或坏内容返回 null。 */
export function parseGuardLockPid(rawLock) {
  return parseLockPid(rawLock)
}

/**
 * 查询 PID 对应进程并判断是否为本项目 guard。
 * queryProcess 由调用方注入（真实代码传 windowsProcess）；查询抛错/返回空都按“不是守护”处理，
 * 这样 Windows 把 PID 回收给无关进程时锁会被当残留覆盖，而不是让新实例误退出。
 */
export function pidIsGuard(pid, { root = GUARD_ROOT, queryProcess } = {}) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || typeof queryProcess !== 'function') return false
  try {
    return isGuardNodeProcess(queryProcess(pid), root)
  } catch {
    return false
  }
}

/**
 * 只读查询：当前锁是否指向一个仍在运行的本项目 guard（start-all / bridge 使用）。
 * 读锁失败、坏锁、进程不存在或命令行不属于本项目都返回 false；本函数不抛异常也不改锁。
 * 依赖注入：readLock() 返回锁文本，queryProcess(pid) 返回 { name, commandLine } 或 null。
 */
export function guardAlreadyRunning({ readLock, root = GUARD_ROOT, queryProcess } = {}) {
  try {
    if (typeof readLock !== 'function') return false
    const pid = parseGuardLockPid(readLock())
    return pid !== null && pidIsGuard(pid, { root, queryProcess })
  } catch {
    return false
  }
}

/**
 * 获取 guard 单实例锁（保留原 acquire 行为）：
 *   - 锁不存在/读失败/内容损坏：直接写入当前 PID；
 *   - 锁里是当前 PID：直接写回，不查进程、不退出；
 *   - 锁里是别的 PID：只有它确实是本项目 guard 进程才 log + exit(0) 且不写锁；
 *     残留 PID、被回收/复用的 PID、非本项目 node 命令行都按残留锁覆盖为当前 PID。
 * 写入失败不吞异常，交由启动路径终止本次启动，避免误以为拿到锁。
 *
 * 依赖注入：readLock()、writeLock(rawText)、queryProcess(pid)、log(message)、exit(code)。
 * 正常路径返回 { acquired: true, pid, previousPid }；判定已有守护返回
 * { acquired: false, reason: 'already-running', pid: oldPid }（真实退出由注入的 exit 完成）。
 */
export function acquireGuardLock({
  readLock,
  writeLock,
  pid,
  root = GUARD_ROOT,
  queryProcess,
  log = () => {},
  exit = () => {}
} = {}) {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new TypeError('acquireGuardLock: pid 必须是正整数')
  if (typeof readLock !== 'function') throw new TypeError('acquireGuardLock: readLock 必须是函数')
  if (typeof writeLock !== 'function') throw new TypeError('acquireGuardLock: writeLock 必须是函数')
  let oldPid = null
  try {
    oldPid = parseGuardLockPid(readLock())
  } catch {
    // 锁不存在或暂时读不到：按无锁处理，继续尝试写入自己的 PID。
  }
  if (oldPid !== null && oldPid !== pid) {
    // 只验“PID 还活着”不够：Windows 会把 PID 回收给别的进程；必须核对 node 脚本入口。
    if (pidIsGuard(oldPid, { root, queryProcess })) {
      log(`已有守护进程在跑 (PID ${oldPid})，本实例退出`)
      exit(0)
      return { acquired: false, reason: 'already-running', pid: oldPid }
    }
    log(`锁文件里的 PID ${oldPid} 不是守护进程（可能被回收），按残留锁覆盖`)
  }
  writeLock(String(pid))
  return { acquired: true, pid, previousPid: oldPid }
}

// ─────────────────────────────────────────────────────────────────────────────
// 真正并发互斥的原子锁（guard.mjs 启动与运行期使用）
// 旧 acquireGuardLock 是「读 → 判断 → 写」两步：两个实例同时启动时可能都读到空锁，
// 然后各写各的 PID，结果都以为拿到了锁。这里改成跨进程原子互斥：
//   1. 独占创建（open 'wx'，O_CREAT|O_EXCL）：创建成功才算拿到锁，内核保证只有一个赢家；
//   2. 锁已存在：先核对锁里 PID 是否为本项目活着的 guard（能识别 PID 复用），是则退出；
//   3. 残留/坏锁必须等锁文件「足够旧」（宽限期，避开对方刚创建还没写完的瞬间）才允许回收；
//      回收在单独的 .reclaim 互斥锁里进行，拿到后重读一遍确认仍是残留，再删旧建新；
//   4. 任何预期外的 IO 失败（权限、磁盘、读不到等）一律抛出，调用方终止启动：
//      宁可不启动，也绝不在无法确认锁状态时把第二个 guard 放进来。
// ─────────────────────────────────────────────────────────────────────────────
export const GUARD_LOCK_GRACE_MS = 2000
export const GUARD_RECLAIM_STALE_MS = 10000
export const GUARD_LOCK_WAIT_TIMEOUT_MS = 15000

function lockIoError(error, action) {
  const wrapped = new Error(`guard 锁操作失败（${action}）：${error?.message ?? error}`)
  wrapped.code = error?.code ?? 'EGUARDLOCK'
  wrapped.cause = error
  return wrapped
}

function lockIsCode(error, code) {
  return error?.code === code
}

function lockSleepSync(ms) {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) } catch {}
}

/** 真实文件系统版锁 IO。createExclusive 用 open 'wx' 实现跨进程原子独占创建。 */
export function createFsGuardLockIo() {
  return {
    read(file) { return fs.readFileSync(file, 'utf8') },
    createExclusive(file, content) {
      let fd
      try {
        fd = fs.openSync(file, 'wx')
      } catch (error) {
        if (lockIsCode(error, 'EEXIST')) return false
        throw error
      }
      try {
        fs.writeSync(fd, content)
        try { fs.fsyncSync(fd) } catch {}
      } catch (error) {
        try { fs.closeSync(fd) } catch {}
        try { fs.unlinkSync(file) } catch {}
        throw error
      }
      try { fs.closeSync(fd) } catch {}
      return true
    },
    write(file, content) { fs.writeFileSync(file, content) },
    unlink(file) { fs.unlinkSync(file) },
    rename(from, to) { fs.renameSync(from, to) },
    stat(file) {
      const st = fs.statSync(file)
      return { mtimeMs: st.mtimeMs, ino: st.ino, size: st.size }
    }
  }
}

/** 生成锁记录（JSON，保留 pid 兼容字段；token 用于运行期确认锁仍属于本实例）。 */
export function makeGuardLockRecord(pid, token, now = Date.now()) {
  return JSON.stringify({ pid, token, startedAt: now }) + '\n'
}

/** 解析锁记录：纯数字或 {pid} JSON 都认；坏内容返回 null。 */
export function parseGuardLockRecord(rawLock) {
  const pid = parseGuardLockPid(rawLock)
  if (pid === null) return null
  const raw = String(rawLock ?? '').trim()
  let token = null
  let startedAt = null
  if (raw.startsWith('{')) {
    try {
      const rec = JSON.parse(raw)
      if (typeof rec?.token === 'string' && rec.token) token = rec.token
      if (Number.isFinite(Number(rec?.startedAt))) startedAt = Number(rec.startedAt)
    } catch {}
  }
  return { pid, token, startedAt }
}

/** 读取锁文件快照（内容 + mtime）。不存在返回 null；其他 IO 错误抛出（禁止在状态不明时继续）。 */
function readLockSnapshot(lockPath, io) {
  let raw
  try {
    raw = io.read(lockPath)
  } catch (error) {
    if (lockIsCode(error, 'ENOENT')) return null
    throw lockIoError(error, '读取锁文件')
  }
  let st
  try {
    st = io.stat(lockPath)
  } catch (error) {
    if (lockIsCode(error, 'ENOENT')) return null
    throw lockIoError(error, '读取锁文件时间')
  }
  return { raw, mtimeMs: Number(st?.mtimeMs) }
}

/** 尝试拿到回收互斥锁（.reclaim）。只有它的持有者才允许删掉旧锁重建。 */
function tryAcquireReclaimMutex({ io, reclaimPath, pid, now, staleMs }) {
  const content = JSON.stringify({ pid, reclaim: true, at: now() }) + '\n'
  let created
  try {
    created = io.createExclusive(reclaimPath, content)
  } catch (error) {
    throw lockIoError(error, '创建回收互斥锁')
  }
  if (created) return { owned: true, content }
  const snap = readLockSnapshot(reclaimPath, io)
  if (snap === null) return { owned: false }
  const age = now() - Number(snap.mtimeMs)
  if (!Number.isFinite(age) || age < staleMs) return { owned: false }
  // 回收互斥锁本身是残留（持有者崩溃）：改名到唯一墓碑并核对内容，防止误搬别人刚建的新锁。
  const tomb = `${reclaimPath}.stale-${pid}-${crypto.randomBytes(4).toString('hex')}`
  try {
    io.rename(reclaimPath, tomb)
  } catch (error) {
    if (lockIsCode(error, 'ENOENT')) return { owned: false }
    throw lockIoError(error, '回收卡死的回收互斥锁')
  }
  let moved = null
  try {
    moved = io.read(tomb)
  } catch (error) {
    if (!lockIsCode(error, 'ENOENT')) throw lockIoError(error, '读取墓碑锁')
  }
  if (moved !== snap.raw) {
    // 搬走的不是刚看到的那个旧锁（期间有人重建了它）：尽量还回去，本次放弃回收。
    try {
      let targetExists = true
      try { io.stat(reclaimPath) } catch (error) {
        if (lockIsCode(error, 'ENOENT')) targetExists = false
        else throw error
      }
      if (!targetExists) io.rename(tomb, reclaimPath)
      else io.unlink(tomb)
    } catch {}
    return { owned: false }
  }
  try { io.unlink(tomb) } catch {}
  try {
    created = io.createExclusive(reclaimPath, content)
  } catch (error) {
    throw lockIoError(error, '重建回收互斥锁')
  }
  return created ? { owned: true, content } : { owned: false }
}

/** 释放自己的回收互斥锁；内容不是自己的就绝不删。释放失败留给 staleMs 过期回收。 */
function releaseReclaimMutex({ io, reclaimPath, content }) {
  try {
    if (io.read(reclaimPath) !== content) return
    io.unlink(reclaimPath)
  } catch {}
}

/**
 * 原子获取 guard 单实例锁。
 * 返回：拿到锁 { acquired: true, pid, token, previousPid }；
 *       已有活着的本项目 guard { acquired: false, reason: 'already-running', pid: 旧PID }（并调用注入的 exit(0)）；
 * 预期外 IO 失败或等待超时（锁状态始终无法确认）直接抛错，调用方必须终止启动。
 * 依赖注入：io 默认真实文件系统；now/sleep 便于离线测试。
 */
export function acquireGuardLockAtomic({
  lockPath,
  pid,
  root = GUARD_ROOT,
  queryProcess,
  log = () => {},
  exit = () => {},
  now = Date.now,
  sleep = lockSleepSync,
  io = createFsGuardLockIo(),
  graceMs = GUARD_LOCK_GRACE_MS,
  reclaimStaleMs = GUARD_RECLAIM_STALE_MS,
  waitTimeoutMs = GUARD_LOCK_WAIT_TIMEOUT_MS
} = {}) {
  if (typeof lockPath !== 'string' || !lockPath.trim()) throw new TypeError('acquireGuardLockAtomic: lockPath 必须是非空字符串')
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new TypeError('acquireGuardLockAtomic: pid 必须是正整数')
  if (!io || typeof io.read !== 'function' || typeof io.createExclusive !== 'function' || typeof io.stat !== 'function' || typeof io.unlink !== 'function' || typeof io.rename !== 'function' || typeof io.write !== 'function') {
    throw new TypeError('acquireGuardLockAtomic: io 缺少必需的锁操作方法')
  }
  const token = crypto.randomBytes(8).toString('hex')
  const content = makeGuardLockRecord(pid, token, now())
  const deadline = now() + waitTimeoutMs
  const reclaimPath = `${lockPath}.reclaim`
  const wait = (ms = 25) => { sleep(ms) }
  const checkDeadline = () => {
    if (now() > deadline) {
      const error = new Error('等待 guard 锁超时：无法确认锁状态，放弃启动以避免并发')
      error.code = 'EGUARDLOCKTIMEOUT'
      throw error
    }
  }
  let previousPid = null
  for (;;) {
    let created
    try {
      created = io.createExclusive(lockPath, content)
    } catch (error) {
      throw lockIoError(error, '独占创建锁文件')
    }
    if (created) return { acquired: true, pid, token, previousPid }

    const snap = readLockSnapshot(lockPath, io)
    if (snap === null) { checkDeadline(); wait(10); continue }
    const rec = parseGuardLockRecord(snap.raw)
    if (rec) previousPid = rec.pid
    if (rec && rec.pid === pid) {
      // 同一个 PID（本进程重入，或上一次写锁残留）：直接刷新为自己的记录。
      try {
        io.write(lockPath, content)
      } catch (error) {
        if (lockIsCode(error, 'ENOENT')) { checkDeadline(); wait(10); continue }
        throw lockIoError(error, '刷新自身锁记录')
      }
      return { acquired: true, pid, token, previousPid: pid }
    }
    if (rec && pidIsGuard(rec.pid, { root, queryProcess })) {
      log(`已有守护进程在跑 (PID ${rec.pid})，本实例退出`)
      exit(0)
      return { acquired: false, reason: 'already-running', pid: rec.pid }
    }
    if (rec) log(`锁文件里的 PID ${rec.pid} 不是守护进程（可能被回收），尝试回收残留锁`)

    const age = now() - Number(snap.mtimeMs)
    if (!Number.isFinite(age) || age < graceMs) { checkDeadline(); wait(); continue }

    const reclaim = tryAcquireReclaimMutex({ io, reclaimPath, pid, now, staleMs: reclaimStaleMs })
    if (!reclaim.owned) { checkDeadline(); wait(); continue }
    try {
      const snap2 = readLockSnapshot(lockPath, io)
      let observedPid = null
      if (snap2 !== null) {
        const rec2 = parseGuardLockRecord(snap2.raw)
        if (rec2) observedPid = rec2.pid
        if (observedPid === pid) {
          try {
            io.write(lockPath, content)
          } catch (error) {
            if (lockIsCode(error, 'ENOENT')) { checkDeadline(); continue }
            throw lockIoError(error, '刷新自身锁记录')
          }
          return { acquired: true, pid, token, previousPid: pid }
        }
        if (rec2 && pidIsGuard(rec2.pid, { root, queryProcess })) {
          log(`已有守护进程在跑 (PID ${rec2.pid})，本实例退出`)
          exit(0)
          return { acquired: false, reason: 'already-running', pid: rec2.pid }
        }
        const age2 = now() - Number(snap2.mtimeMs)
        // 拿锁期间对方刚写入/刚被换新：不是残留，退出互斥锁重试。
        if (!Number.isFinite(age2) || age2 < graceMs) { checkDeadline(); continue }
        // 互斥锁内再次确认仍是残留，才删旧锁。
        try {
          io.unlink(lockPath)
        } catch (error) {
          if (!lockIsCode(error, 'ENOENT')) throw lockIoError(error, '删除残留锁')
        }
      }
      let created2
      try {
        created2 = io.createExclusive(lockPath, content)
      } catch (error) {
        throw lockIoError(error, '回收后独占建锁')
      }
      if (created2) return { acquired: true, pid, token, previousPid: observedPid }
    } finally {
      releaseReclaimMutex({ io, reclaimPath, content: reclaim.content })
    }
    checkDeadline()
    wait()
  }
}

/**
 * 运行期校验守护锁仍归本实例（PID+token）。
 * - 锁仍是自己的：{ owned: true, token, reacquired: false }；
 * - 锁缺失/坏锁/残留/仅同 PID 旧 token：重新原子获取（reacquired: true）；
 * - 锁已被另一只活着的本项目 guard 持有：log + exit(0)，返回 owned:false（不再运行）；
 * - IO 失败/等待超时：抛错，调用方必须停止守护（禁止在锁状态不明时继续跑）。
 */
export function reassertGuardLock({
  lockPath,
  pid,
  token,
  root = GUARD_ROOT,
  queryProcess,
  log = () => {},
  exit = () => {},
  io = createFsGuardLockIo(),
  now = Date.now,
  sleep = lockSleepSync,
  graceMs = GUARD_LOCK_GRACE_MS,
  reclaimStaleMs = GUARD_RECLAIM_STALE_MS,
  waitTimeoutMs = GUARD_LOCK_WAIT_TIMEOUT_MS
} = {}) {
  const snap = readLockSnapshot(lockPath, io)
  if (snap !== null) {
    const rec = parseGuardLockRecord(snap.raw)
    if (rec && rec.pid === pid && (token == null || rec.token === token)) {
      return { owned: true, pid, token, reacquired: false }
    }
    if (rec && rec.pid !== pid && pidIsGuard(rec.pid, { root, queryProcess })) {
      log(`守护锁已被 PID ${rec.pid} 接管，本实例退出以免并发`)
      exit(0)
      return { owned: false, reason: 'already-running', pid: rec.pid }
    }
  }
  const result = acquireGuardLockAtomic({
    lockPath, pid, root, queryProcess, log, exit, io, now, sleep, graceMs, reclaimStaleMs, waitTimeoutMs
  })
  if (!result.acquired) return { owned: false, reason: result.reason, pid: result.pid }
  return { owned: true, pid, token: result.token, reacquired: true }
}
