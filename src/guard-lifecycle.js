// 桥接子进程生命周期（guard.mjs 的无副作用模块）。
// 不启动/停止真实进程、不读写文件、不发现服务：进程操作、锁读取、配置读取、
// DSH 地址发现、日志和时钟全部由入口注入，因此可完全离线用假进程/假时钟测试。
import { parseLockPid } from '../scripts/stop-bridge-instance.mjs'

export const BRIDGE_FAST_EXIT_THRESHOLD_MS = 15_000
export const BRIDGE_RESTART_DELAY_MS = 5_000
export const BRIDGE_FAST_RESTART_DELAY_MS = 15_000
export const BRIDGE_EXIT_CODE_2_RESTART_DELAY_MS = 30_000
export const BRIDGE_SPAWN_ERROR_RESTART_DELAY_MS = 15_000
export const BRIDGE_STOP_WAIT_MS = 8_000
export const BRIDGE_SKIP_LOG_INTERVAL_MS = 10 * 60 * 1000

const systemClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (timer) => clearTimeout(timer)
}

/**
 * 等子进程真正退出；超时返回 false。请求结束（kill 返回）不等于已经退出。
 * 第三参数可注入 scheduler（setTimeout/clearTimeout），方便离线假时钟测试；
 * 默认保持原有全局计时器语义，并始终清理计时器与 exit 监听。
 */
export function waitChildExit(target, timeoutMs = BRIDGE_STOP_WAIT_MS, scheduler = {}) {
  if (!target || target.exitCode != null || target.signalCode != null) return Promise.resolve(true)
  const schedule = typeof scheduler.setTimeout === 'function'
    ? (fn, ms) => scheduler.setTimeout(fn, ms)
    : (fn, ms) => setTimeout(fn, ms)
  const cancel = typeof scheduler.clearTimeout === 'function'
    ? (timer) => scheduler.clearTimeout(timer)
    : (timer) => clearTimeout(timer)
  return new Promise((resolve) => {
    let timer = null
    let finished = false
    const onExit = () => finish(true)
    const finish = (exited) => {
      if (finished) return
      finished = true
      if (timer !== null) cancel(timer)
      target.off('exit', onExit)
      resolve(exited)
    }
    timer = schedule(() => finish(false), timeoutMs)
    // 兼容同步触发回调的调度器：已超时就不再遗留 exit 监听。
    if (finished) cancel(timer)
    else target.once('exit', onExit)
  })
}

/**
 * 启动锁判定（保留 guard.mjs 原来的规则）：
 * 1. bridge.lock 里的 PID 仍存活且命令行确属本项目桥接；
 * 2. 否则回退到控制台端口（未配置/非法按 3100），端口被监听也算已有实例。
 * 只做纯决策；alive/isBridge/listening 由调用方注入，不做真实进程或网络查询。
 */
export function bridgeAlreadyRunning({
  rawLock,
  port,
  listening = () => false,
  alive = () => false,
  isBridge = () => false
} = {}) {
  const pid = parseLockPid(rawLock)
  if (pid !== null && alive(pid) && isBridge(pid)) return true
  const consolePort = Number(port ?? 3100)
  return Number.isInteger(consolePort) && consolePort > 0 && consolePort <= 65535 && listening(consolePort)
}

/**
 * 创建桥接生命周期控制器。
 *
 * 依赖（全部可注入）：
 *   clock           { now(), setTimeout(fn, ms), clearTimeout(timer) }
 *   spawnBridge(ctx) 返回子进程对象（EventEmitter：pid/on/off/once，可带 kill）；ctx = { dshUrl }
 *   readRawLock()   读取 bridge.lock 文本（可抛错，按无锁）
 *   readConsolePort() 读取 config.consolePort（可抛错，按未配置 3100）
 *   alive(pid)      查询 PID 是否存活（入口负责吞掉进程查询错误）
 *   isBridge(pid)   PID 命令行是否确属本项目桥接
 *   listening(port) 控制台端口是否正在监听
 *   killBridge(proc) 请求结束进程（不等于确认退出）
 *   resolveDshUrl() 异步服务发现，返回 { url, updated }；配置写入由入口完成
 *   log(msg)        日志出口
 *
 * 返回 { startBridge, pollDsh, shutdown, state }。
 */
export function createBridgeLifecycle({
  clock = systemClock,
  spawnBridge,
  readRawLock = () => undefined,
  readConsolePort = () => undefined,
  alive = () => false,
  isBridge = () => false,
  listening = () => false,
  killBridge = (proc) => proc.kill(),
  resolveDshUrl,
  log = () => {}
} = {}) {
  if (typeof spawnBridge !== 'function') throw new TypeError('createBridgeLifecycle: spawnBridge 必须是函数')
  if (typeof resolveDshUrl !== 'function') throw new TypeError('createBridgeLifecycle: resolveDshUrl 必须是函数')
  if (!clock || typeof clock.now !== 'function' || typeof clock.setTimeout !== 'function' || typeof clock.clearTimeout !== 'function') {
    throw new TypeError('createBridgeLifecycle: clock 必须提供 now/setTimeout/clearTimeout')
  }
  const now = () => clock.now()
  const setTimer = (fn, ms) => clock.setTimeout(fn, ms)
  const clearTimer = (timer) => clock.clearTimeout(timer)

  let child = null
  let childStartedAt = 0
  let currentUrl = ''
  let childDshUrl = ''
  let stoppingOnPurpose = false
  let retryTimer = null
  let retryDueAt = null
  let retryGeneration = 0
  let lastSkipLogAt = null
  let disposed = false

  function clearRetry() {
    retryGeneration += 1
    if (retryTimer !== null) {
      const timer = retryTimer
      retryTimer = null
      try { clearTimer(timer) } catch {}
    }
    retryDueAt = null
  }

  // 任何退避都只保留一个计时器；代际号保证已被取消的旧回调即使被误触发也无效。
  function scheduleRetry(delay) {
    clearRetry()
    const generation = retryGeneration
    retryDueAt = now() + delay
    let fired = false
    const timer = setTimer(() => {
      fired = true
      if (generation !== retryGeneration) return
      retryTimer = null
      retryDueAt = null
      if (!disposed) startBridge()
    }, delay)
    if (!fired) retryTimer = timer
  }

  function existingBridgeRunning() {
    let rawLock
    let port
    try { rawLock = readRawLock() } catch {}
    try { port = readConsolePort() } catch {}
    try {
      return bridgeAlreadyRunning({ rawLock, port, alive, isBridge, listening })
    } catch {
      // 与旧入口里各个真实探针自己的 catch 语义一致：探不通按没有发现处理。
      return false
    }
  }

  function handleSpawnError(spawned, error) {
    if (child !== spawned) return
    child = null
    const detail = error?.message ?? error
    if (disposed || stoppingOnPurpose) {
      stoppingOnPurpose = false
      clearRetry()
      log(`拉起桥接失败：${detail}，已取消重试`)
      return
    }
    log(`拉起桥接失败：${detail}，15 秒后重试`)
    scheduleRetry(BRIDGE_SPAWN_ERROR_RESTART_DELAY_MS)
  }

  function handleExit(spawned, code, signal) {
    // 迟到的旧 exit 不能清掉新 child，也不能再排一次重拉。
    if (child !== spawned) {
      log(`旧桥接 PID ${spawned.pid} 的退出事件已过期，忽略`)
      return
    }
    const fast = now() - childStartedAt < BRIDGE_FAST_EXIT_THRESHOLD_MS
    child = null
    if (stoppingOnPurpose) {
      // 守护按计划停的（端口变了/退出守护）：不重拉，交给下一次 poll 或进程退出。
      stoppingOnPurpose = false
      clearRetry()
      log('旧桥接已按计划退出')
      return
    }
    if (disposed) {
      clearRetry()
      return
    }
    if (code === 2) {
      // exit 2 = 已有实例/端口被占，硬拉只会互相抢锁；必须认真退避。
      log('桥接退出 code=2（端口或单实例锁被占用），30 秒后重试')
      scheduleRetry(BRIDGE_EXIT_CODE_2_RESTART_DELAY_MS)
      return
    }
    const seconds = fast ? 15 : 5
    log(`桥接退出 code=${code} signal=${signal}，${seconds} 秒后重拉`)
    scheduleRetry(fast ? BRIDGE_FAST_RESTART_DELAY_MS : BRIDGE_RESTART_DELAY_MS)
  }

  function startBridge() {
    if (disposed) return { action: 'stopped' }
    if (child) return { action: 'already-spawned', pid: child.pid }
    if (stoppingOnPurpose) return { action: 'stopping' }
    const currentTime = now()
    // 退避未到点时，即使 15 秒 tick 或旧计时器提前调用 startBridge 也不能绕过。
    if (retryDueAt !== null && currentTime < retryDueAt) {
      return { action: 'backoff', retryAt: retryDueAt }
    }
    clearRetry()
    if (existingBridgeRunning()) {
      if (lastSkipLogAt === null || currentTime - lastSkipLogAt > BRIDGE_SKIP_LOG_INTERVAL_MS) {
        lastSkipLogAt = currentTime
        log('检测到已有桥接在运行（端口或单实例锁有效），跳过拉起')
      }
      return { action: 'existing' }
    }
    childStartedAt = now()
    let spawned
    try {
      spawned = spawnBridge({ dshUrl: currentUrl })
    } catch (error) {
      const detail = error?.message ?? error
      log(`拉起桥接失败：${detail}，15 秒后重试`)
      scheduleRetry(BRIDGE_SPAWN_ERROR_RESTART_DELAY_MS)
      return { action: 'spawn-failed' }
    }
    if (!spawned || typeof spawned.on !== 'function') {
      const error = new TypeError('spawnBridge 必须返回进程对象')
      log(`拉起桥接失败：${error.message}，15 秒后重试`)
      scheduleRetry(BRIDGE_SPAWN_ERROR_RESTART_DELAY_MS)
      return { action: 'spawn-failed' }
    }
    child = spawned
    childDshUrl = currentUrl
    log(`拉起桥接 PID ${spawned.pid}（DSH=${currentUrl || '?'}）`)
    spawned.on('error', (error) => handleSpawnError(spawned, error))
    spawned.on('exit', (code, signal) => handleExit(spawned, code, signal))
    return { action: 'started', pid: spawned.pid }
  }

  async function pollDsh() {
    if (disposed) return { action: 'stopped', url: currentUrl, updated: false, pid: child?.pid ?? null }
    const resolved = await resolveDshUrl()
    if (disposed) return { action: 'stopped', url: currentUrl, updated: false, pid: child?.pid ?? null }
    const url = resolved?.url
    const updated = Boolean(resolved?.updated)
    if (updated) log(`DSH 地址确认为 ${url}，config.json 已更新`)
    if (url) {
      currentUrl = String(url)
      if (child && childDshUrl !== currentUrl) {
        log('DSH 端口变了，先停旧桥接再拉新（避免抢锁）')
        stoppingOnPurpose = true
        // 进入有计划停机先取消所有待执行重拉，避免旧计时器再拉一个旧地址实例。
        clearRetry()
        const old = child
        const exited = waitChildExit(old, BRIDGE_STOP_WAIT_MS, {
          setTimeout: setTimer,
          clearTimeout: clearTimer
        })
        try { killBridge(old) } catch {}
        if (!await exited) {
          // 请求杀不等于确认退出：保留 child 和锁语义，下一次 poll 再试。
          log('旧桥接尚未确认退出，保留进程记录和锁，下次检查再试')
          return { action: 'waiting-for-old-exit', url: currentUrl, updated, pid: old.pid }
        }
        if (child === old) child = null
        stoppingOnPurpose = false
        if (disposed) return { action: 'stopped', url: currentUrl, updated, pid: null }
      }
    } else if (!currentUrl) {
      log('暂未发现 DSH（等它启动）')
    }
    if (!child) {
      const started = startBridge()
      return { action: started.action, url: currentUrl, updated, pid: child?.pid ?? null }
    }
    return { action: 'running', url: currentUrl, updated, pid: child.pid }
  }

  // 退出守护：永久停止重拉并取消待执行退避，再请求结束当前桥接。
  function shutdown(reason = 'exit') {
    const firstShutdown = !disposed
    disposed = true
    clearRetry()
    const current = child
    if (!current) return { action: 'idle' }
    if (!firstShutdown) return { action: 'already-shutting-down', pid: current.pid }
    stoppingOnPurpose = true
    log(`收到 ${reason}，停止守护并结束桥接 PID ${current.pid}`)
    try { killBridge(current) } catch {}
    return { action: 'stopping', pid: current.pid }
  }

  function state() {
    return {
      pid: child?.pid ?? null,
      hasChild: child !== null,
      childStartedAt: child ? childStartedAt : 0,
      childDshUrl,
      desiredUrl: currentUrl,
      stoppingOnPurpose,
      retryScheduled: retryDueAt !== null,
      retryDueAt,
      disposed
    }
  }

  return { startBridge, pollDsh, shutdown, state }
}
