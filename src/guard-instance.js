// 守护单实例锁的纯决策模块。
// 不直接读锁文件、不查进程、不调用 process.exit；文件访问、进程查询、日志与退出都通过依赖注入，
// 因此 import 本模块没有副作用，可在不启动 guard.mjs 的情况下离线单测。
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
