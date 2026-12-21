// qq-bridge 守护进程
// 职责：
//   1. 找到当前运行的 DSH 桌面版 Web 端口（每次 DSH 重启端口可能变），写回 config.json 的 dsh.baseUrl
//   2. 保持桥接进程（node src/bridge.js）存活：退出就重拉
//   3. 端口变了就重启桥接，让它连到新的 DSH
// 日志：state/guard.log
import { desktopGuard } from './scripts/dsh-supervisor.mjs'
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { backupLocalFile } from './src/local-backup.js'
import { isBridgeProcess, windowsProcess } from './scripts/stop-bridge-instance.mjs'
import {
  acquireGuardLockAtomic,
  createFsGuardLockIo,
  guardAlreadyRunning as guardLockAlreadyRunning,
  reassertGuardLock
} from './src/guard-instance.js'
import {
  bridgeAlreadyRunning as detectBridgeAlreadyRunning,
  createBridgeLifecycle
} from './src/guard-lifecycle.js'
export { waitChildExit } from './src/guard-lifecycle.js'
export { isGuardNodeProcess } from './src/guard-instance.js'
// 【2026-12-08】TTS 看门狗共用桥接那一套配置/租约判定：端口取 cloneUrl、阈值取
// idleStopMinutes、清理租约按 holder 区分。全部从 voice-ensure 取，避免两处各算一套。
import {
  clearReclaimableLease,
  isActiveSingLease,
  isStartingTtsLease,
  listenerPids,
  readGpuLease,
  releaseGpuLease,
  ttsListenerPids,
  voiceWatchdogSettings
} from './src/voice-ensure.js'
// TTS 看门狗的纯决策（心跳解析、阈值/租约优先级、回收原因）在 src/guard-tts-watchdog.js；
// 这里只注入真实租约判定并装配进程查询、回收、日志与计时状态。
import {
  TTS_NO_HEART_MS,
  parseTtsLastUse,
  ttsWatchdogDecision as decideTtsWatchdog,
  ttsWatchdogReapReason
} from './src/guard-tts-watchdog.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)))
const STATE = path.join(ROOT, 'state')
const CONFIG = path.join(ROOT, 'config.json')
const LOG = path.join(STATE, 'guard.log')
const LOCK = path.join(STATE, 'guard.lock')
const BRIDGE_LOCK = path.join(STATE, 'bridge.lock')
const STDIO_LOG = path.join(STATE, 'bridge-stdout.log')
const NODE = process.execPath
const BRIDGE = path.join(ROOT, 'src', 'bridge.js')
const STOP_SCRIPT = path.join(ROOT, 'scripts', 'stop-all.ps1')

// 【2026-11-18 修·P2】guard.log 原来只 append、从不轮转：tick 每 15 秒一次，一次异常刷屏
// 就能把几万行堆进去，真事件被埋、体积无上限（实测早已没有回收手段）。
// 这里和下面 bridge-stdout.log 共用同一套 8MB 滚动：滚成 .1，只留最近一份，够取证即可。
const LOG_MAX_BYTES = 8 * 1024 * 1024

/** 超过 limitBytes 就把 file 滚成 file.1。返回是否真的滚了（被占用等情况当作没滚）。 */
function rotateIfBig(file, limitBytes = LOG_MAX_BYTES) {
  try {
    if (fs.statSync(file).size <= limitBytes) return false
    const bak = file + '.1'
    try { fs.rmSync(bak, { force: true }) } catch {}
    // 文件被查看器/杀软/索引器短暂占用时 rename 会抛 EBUSY/EPERM：这一轮先不滚，下次再试。
    try { fs.renameSync(file, bak) } catch { return false }
    return true
  } catch { return false }
}

function log(msg) {
  const ts = new Date().toLocaleString('zh-CN', { hour12: false })
  // 先滚再写：新文件从这条日志开始，不会「刚滚完又被上一条顶满」。
  const rotated = rotateIfBig(LOG)
  let line = `${ts} [guard] ${msg}\n`
  if (rotated) line = `${ts} [guard] guard.log 超过 8MB，已滚动为 guard.log.1\n` + line
  try { fs.appendFileSync(LOG, line) } catch {}
  try { process.stdout.write(line) } catch {}
}

// 单实例：锁的原子互斥、残留/坏锁回收、PID 复用判定都在 src/guard-instance.js（可离线单测）；
// 这里只注入真实文件系统、本项目根目录、进程查询、日志和退出。
// 启动用独占创建（O_EXCL）拿锁；任何 IO 失败直接抛错终止启动，绝不在锁状态不明时放第二个实例进来。
const GUARD_LOCK_IO = createFsGuardLockIo()
let guardLockToken = null
function acquire() {
  const result = acquireGuardLockAtomic({
    lockPath: LOCK,
    pid: process.pid,
    root: ROOT,
    queryProcess: windowsProcess,
    log,
    exit: (code) => process.exit(code),
    io: GUARD_LOCK_IO
  })
  if (result?.acquired) guardLockToken = result.token
  return result
}

// 运行期每轮 tick 复核锁仍属于本实例：锁丢了就原子重取；被别的活 guard 接管就退出；
// 读不了/写不了/无法确认时停止守护（退出码 1），宁可停也不允许出现两个 guard 并发。
function maintainGuardLock() {
  try {
    const result = reassertGuardLock({
      lockPath: LOCK,
      pid: process.pid,
      token: guardLockToken,
      root: ROOT,
      queryProcess: windowsProcess,
      log,
      exit: (code) => process.exit(code),
      io: GUARD_LOCK_IO
    })
    if (result?.owned && result.token) guardLockToken = result.token
    return result
  } catch (error) {
    log('守护锁校验/重取失败，停止守护以避免并发：' + (error?.message ?? error))
    process.exit(1)
  }
}

export function guardAlreadyRunning() {
  return guardLockAlreadyRunning({
    readLock: () => fs.readFileSync(LOCK, 'utf8'),
    root: ROOT,
    queryProcess: windowsProcess
  })
}
/** 找 DeepSeek Harness.exe 在监听的 127.0.0.1 端口 */
function dshCandidatePorts() {
  const pids = new Set()
  try {
    const tl = execFileSync('tasklist', ['/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true })
    for (const row of tl.split(/\r?\n/)) {
      const m = row.match(/^"([^"]+)","(\d+)"/)
      if (m && /^DeepSeek Harness\.exe$/i.test(m[1])) pids.add(m[2])
    }
  } catch (e) { log('tasklist 失败: ' + e.message) }
  // 2026-11-09 修：有时 netstat 里查不到 DSH 端口的 LISTENING 行，只能看到它的 ESTABLISHED 本地端，
  // 旧逻辑只认 LISTENING，导致 config.json 永远停在死端口（6962）。
  // 现在 LISTENING 优先，其次任意状态下属于 DSH 进程的 127.0.0.1 本地端口；候选统一交给 isDsh 验证。
  const listen = []
  const other = []
  try {
    const out = execFileSync('netstat', ['-ano', '-p', 'TCP'], { encoding: 'utf8', windowsHide: true })
    for (const line of out.split(/\r?\n/)) {
      const m = line.match(/(?:^|\s)127\.0\.0\.1:(\d+)\s+(\S+)\s+([A-Z_0-9]+)\s+(\d+)/i)
      if (!m || !pids.has(m[4])) continue
      const port = Number(m[1])
      if (/^LISTENING$/i.test(m[3])) listen.push(port)
      else other.push(port)
    }
  } catch (e) { log('netstat 失败: ' + e.message) }
  return [...new Set([...listen, ...other])]
}

async function isDsh(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(2000) })
    const t = await r.text()
    // DSH 桌面版根路径会回 401「dsh web authentication required」；页面本体含 __DSH_BOOT__。
    return /dsh web authentication required|__DSH_BOOT__|<div id="root"/i.test(t)
  } catch { return false }
}

async function findDshPort() {
  for (const p of dshCandidatePorts()) {
    if (await isDsh(p)) return p
  }
  return null
}

function readConfig() {
  return JSON.parse(fs.readFileSync(CONFIG, 'utf8').replace(/^\uFEFF/, ''))
}
/** 同步小睡（原子写在同步路径上，不能 await）。Atomics.wait 不占 CPU。 */
function sleepSync(ms) {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) } catch {}
}

/** Windows 上 rename 撞上杀软/索引器/资源管理器的短暂占用会抛 EPERM/EBUSY，退避重试几次。 */
function renameWithRetry(from, to, attempts = 5) {
  let last = null
  for (let i = 0; i < attempts; i++) {
    try { fs.renameSync(from, to); return } catch (error) { last = error }
    sleepSync(30 * (i + 1))
  }
  throw last ?? new Error('rename 失败')
}

// 【2026-11-18 修·P1】原来这里是 writeFileSync 直接覆盖 config.json —— 全仓唯一一处
// 非原子写配置的地方。guard 每发现 DSH 端口变化就重写一次，写到一半被结束（或断电）
// 就留下半截 JSON，下一次 readConfig 的 JSON.parse 抛错，整个 tick 静默失效。
// 改成「同目录唯一临时文件 + rename」：同卷 rename 是原子替换，读到的要么是旧内容、
// 要么是完整新内容，不存在半截。
function writeConfig(c) {
  fs.mkdirSync(path.dirname(CONFIG), { recursive: true })
  const tmp = `${CONFIG}.${process.pid}.${Date.now().toString(36)}.tmp`
  try {
    backupLocalFile(CONFIG)
    fs.writeFileSync(tmp, JSON.stringify(c, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
    renameWithRetry(tmp, CONFIG)
  } catch (error) {
    // 失败时别把随机名临时文件留在仓库根当垃圾。
    try { fs.unlinkSync(tmp) } catch {}
    throw error
  }
}

// 桥接子进程生命周期全部交给 src/guard-lifecycle.js；这里只注入真实进程、锁、
// 配置读写、DSH 发现和系统时钟。真实 spawn 前仍按旧行为准备 bridge-stdout.log。
const bridgeLifecycle = createBridgeLifecycle({
  spawnBridge: () => {
    let outFd = null
    try {
      if (rotateIfBig(STDIO_LOG)) log('bridge-stdout.log 超过 8MB，已滚动为 .1')
      fs.appendFileSync(STDIO_LOG, `\n===== ${new Date().toLocaleString('zh-CN', { hour12: false })} 新进程 =====\n`)
      outFd = fs.openSync(STDIO_LOG, 'a')
    } catch {}
    try {
      return spawn(NODE, [BRIDGE], {
        cwd: ROOT,
        stdio: outFd === null ? 'ignore' : ['ignore', outFd, outFd],
        windowsHide: true
      })
    } finally {
      if (outFd !== null) { try { fs.closeSync(outFd) } catch {} }
    }
  },
  readRawLock: () => fs.readFileSync(BRIDGE_LOCK, 'utf8'),
  readConsolePort: () => readConfig()?.consolePort,
  alive: pidAlive,
  isBridge: pidIsBridge,
  listening: portListening,
  killBridge: (proc) => proc.kill(),
  resolveDshUrl: () => resolveGuardDshUrl(),
  log
})

function portListening(port) {
  try {
    const out = execFileSync('netstat', ['-ano', '-p', 'TCP'], { encoding: 'utf8', windowsHide: true })
    return new RegExp(`127\\.0\\.0\\.1:${port}\\s+\\S+\\s+LISTENING`, 'i').test(out)
  } catch { return false }
}

// ---------------------------------------------------------------------------
// 【2026-11-21】ComfyUI 看门狗：guard 原来只管桥接，ComfyUI 崩了没人拉，
// 8188 不通时由守护统一拉起；启动器只等端口，以免模型加载期间重复启动。
// ---------------------------------------------------------------------------
const COMFY_PORT = 8188
const COMFY_ROOT = 'F:\\Comfy-Desktop\\ComfyUI-Installs\\ComfyUI'
const COMFY_PY = path.join(COMFY_ROOT, 'ComfyUI', '.venv', 'Scripts', 'python.exe')
const COMFY_ARGS = ['-s', 'ComfyUI\\main.py', '--enable-assets', '--extra-model-paths-config', 'ComfyUI\\extra_model_paths_shared.yaml']
let comfyLastSpawnAt = 0
let comfyHungSince = 0
let comfyHungPids = ''
let comfyWaitLogAt = 0

function comfyProcessOperation(...args) {
  return execFileSync('pwsh', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', STOP_SCRIPT, '-ComfyOnly', ...args
  ], { encoding: 'utf8', timeout: 20000, windowsHide: true })
}

function startComfy() {
  if (!fs.existsSync(COMFY_PY)) { log('[comfy] 找不到 python：' + COMFY_PY); return }
  // 不能 spawn(detached:true)：Windows 上 DETACHED_PROCESS 会给 console 程序单开一个新
  // 控制台窗口（黑框），和 windowsHide 冲突时前者赢。走 Start-Process -WindowStyle Hidden。
  // 也不要加 -RedirectStandardOutput：那会让 execFileSync 等子进程管道直到超时（实测 ETIMEDOUT）。
  const q = (s) => "'" + String(s).replace(/'/g, "''") + "'"
  const argList = COMFY_ARGS.length ? '@(' + COMFY_ARGS.map(q).join(', ') + ')' : '@()'
  const script = '$p = Start-Process -FilePath ' + q(COMFY_PY) + ' -ArgumentList ' + argList
    + ' -WorkingDirectory ' + q(COMFY_ROOT) + ' -WindowStyle Hidden -PassThru; $p.Id'
  let pid = 0
  try {
    const out = execFileSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', script],
      { encoding: 'utf8', timeout: 20000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
    pid = Number(String(out).trim()) || 0
  } catch (e) {
    log('[comfy] 拉起失败：' + (e && e.message ? e.message : e))
    return
  }
  comfyLastSpawnAt = Date.now()
  comfyHungSince = 0
  log('[comfy] 8188 不通，已拉起 ComfyUI PID ' + (pid || '?') + '（窗口已隐藏）')
}

function ensureComfy() {
  if (portListening(COMFY_PORT)) { comfyHungSince = 0; comfyHungPids = ''; return }
  let pids
  try {
    pids = JSON.parse(comfyProcessOperation('-ListTargets').trim())
    if (!Array.isArray(pids)) throw new Error('进程列表格式错误')
  }
  catch (error) { log('[comfy] 无法确认进程归属，稍后重试：' + error.message); return }
  const now = Date.now()
  if (pids.length > 0) {
    // 进程在但端口没起来：多半在加载模型。持续超过 6 分钟仍没监听，判为卡死，杀掉重拉。
    const signature = pids.sort((a, b) => a - b).join(',')
    if (!comfyHungSince || signature !== comfyHungPids) {
      comfyHungSince = now
      comfyHungPids = signature
    }
    if (now - comfyHungSince > 360000) {
      if (!portListening(COMFY_PORT)) {
        log('[comfy] 8188 六分钟未监听，停止已确认归属的 ComfyUI：' + signature)
        try { comfyProcessOperation() }
        catch (error) { log('[comfy] 停止失败，稍后重试：' + error.message) }
      }
      comfyHungSince = 0
      comfyHungPids = ''
      comfyLastSpawnAt = 0
    } else if (now - comfyWaitLogAt > 300000) {
      comfyWaitLogAt = now
      log('[comfy] 进程在（' + pids.join(',') + '）但 8188 未监听，判断为加载中，等待')
    }
    return
  }
  comfyHungSince = 0
  comfyHungPids = ''
  if (now - comfyLastSpawnAt < 60000) return // 刚拉过，冷却 60 秒，避免连续重拉
  startComfy()
}

function pidAlive(pid) {
  if (!Number.isFinite(pid) || pid <= 0) return false
  try {
    const out = execFileSync('tasklist', ['/fi', `PID eq ${pid}`, '/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true })
    return out.includes(`"${pid}"`)
  } catch { return false }
}

/** PID 现在到底是不是桥接：命令行里必须有 bridge.js。
 *  不能只看"PID 还活着"——Windows 会把 PID 回收给别的进程。实测这一轮：锁里记的
 *  9952 被 SnowLuma 的子进程接手，guard 便坚信"桥接在跑"，再也不拉起，3100 空了
 *  一分多钟，重启结果直接 failed。 */
function pidIsBridge(pid) {
  try { return isBridgeProcess(windowsProcess(pid), ROOT) }
  catch { return false }
}

/** 是否已经有一个桥接实例在跑：控制台端口被占，或 bridge.lock 里的 PID 确实是桥接。 */
export function bridgeAlreadyRunning({ rawLock, port, listening = portListening, alive = pidAlive, isBridge = pidIsBridge }) {
  return detectBridgeAlreadyRunning({ rawLock, port, listening, alive, isBridge })
}

export async function resolveGuardDshUrl({ read = readConfig, discover = findDshPort, write = writeConfig } = {}) {
  const initial = read()
  if (initial.dsh?.autoDiscoverPort === false) return { url: initial.dsh.baseUrl }
  const port = await discover()
  const cfg = read()
  if (!port || cfg.dsh?.autoDiscoverPort === false) return { url: cfg.dsh?.baseUrl }
  const url = `http://127.0.0.1:${port}`
  if (cfg.dsh?.baseUrl === url) return { url }
  cfg.dsh = { ...cfg.dsh, baseUrl: url }
  write(cfg)
  return { url, updated: true }
}

// ── TTS 看门狗（2026-12-08，同日改：阈值/端口跟桥接同一套配置）──────────────
// 回收定时器活在桥接进程里：桥接或 guard 一挂，被拉起的 TTS 就没人管（实测留下
// stale gpu-lease，唱歌要白等 90 秒；心跳文件被清掉时服务还会永久占 2.5GB）。
// 守护侧兜底，但必须和桥接算同一套参数：
//   - 端口取 socialV2.voice.tts.cloneUrl（不再写死 15080，非默认端口也能回收）；
//   - 空闲阈值取 idleStopMinutes（默认 2 分钟，夹在 0.5~60，和桥接完全一致）；
//   - 完全没有心跳时保留 15 分钟兜底（原行为）；
//   - 只回收「确属 api_v2」的进程，认不出归属就不动手；
//   - 有人在唱歌（活跃 sing 租约）时一律不回收，也绝不删那份租约。
const TTS_HEARTBEAT = path.join(STATE, 'gsv-lastuse.json')
let ttsNoHeartSince = 0
let ttsNoteAt = 0

/** 读心跳（gsv-lastuse.json）。旧格式（直接是数字）也认，坏文件当没有心跳；解析在纯模块。 */
export function readTtsLastUse(file = TTS_HEARTBEAT) {
  try { return parseTtsLastUse(fs.readFileSync(file, 'utf8')) } catch { return 0 }
}

/**
 * 看门狗单轮决策的 guard 门面：决策本身在 src/guard-tts-watchdog.js（纯函数，离线可直测）。
 * 这里只注入桥接同一套租约判定：启动中的 TTS 租约优先于监听检查，活跃 sing 租约绝不回收。
 * 返回值与旧实现完全一致：{ action, noHeartSince, idle?, waited? }。
 */
export function ttsWatchdogDecision(options = {}) {
  return decideTtsWatchdog({
    ...options,
    isStartingTtsLease: typeof options.isStartingTtsLease === 'function' ? options.isStartingTtsLease : isStartingTtsLease,
    isActiveSingLease: typeof options.isActiveSingLease === 'function' ? options.isActiveSingLease : isActiveSingLease
  })
}

/**
 * 便宜版监听检查（只跑 netstat）：谁在听、听在哪个端口。
 * 进程归属（是不是 api_v2）要起 pwsh 查，15 秒一次的 tick 扛不住，留到「真要回收」时再查。
 */
export function ttsListeningPids(port) {
  try {
    const text = execFileSync('netstat', ['-ano', '-p', 'TCP'], { encoding: 'utf8', windowsHide: true })
    const pids = listenerPids(text, port)
    return { pids, onPort: pids, verified: true }
  } catch (e) {
    log('[tts] netstat 失败: ' + e.message)
    return { pids: [], onPort: [], verified: false }
  }
}

/** 默认回收动作：杀确认过归属的 api_v2，然后按 holder 交还 TTS 租约（不动 sing 租约）。 */
function reapTts(pids, port, reason) {
  const killed = []
  for (const pid of pids) {
    try {
      execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true })
      killed.push(pid)
      log('[tts] 看门狗停掉 api_v2 pid=' + pid + '（' + reason + '，port=' + port + '）')
    } catch (e) { log('[tts] 看门狗停 pid=' + pid + ' 失败：' + e.message) }
  }
  if (killed.length) releaseGpuLease('tts', reason)
  return { killed }
}

/**
 * 跑一轮看门狗。deps 只给单测用：config / port / listenerPids / readLease /
 * releaseLease / lastUse / reap / log / now / noHeartSince。
 */
export function ttsWatchdogStep(deps = {}) {
  const now = Number.isFinite(Number(deps.now)) ? Number(deps.now) : Date.now()
  const emit = typeof deps.log === 'function' ? deps.log : log
  const cfgTts = deps.config && deps.config.socialV2 && deps.config.socialV2.voice
    ? deps.config.socialV2.voice.tts : undefined
  const settings = voiceWatchdogSettings(cfgTts)
  const port = Number.isInteger(Number(deps.port)) && Number(deps.port) > 0 ? Number(deps.port) : settings.port
  // 两步走：每轮只做便宜的「谁在听」，只有真要回收时才做「是不是我们的 TTS」归属校验。
  const found = (typeof deps.listenerPids === 'function' ? deps.listenerPids : ttsListeningPids)(port)
  const pids = Array.isArray(found && found.pids) ? found.pids : []
  const onPort = Array.isArray(found && found.onPort) ? found.onPort : pids
  const lease = (typeof deps.readLease === 'function' ? deps.readLease : readGpuLease)()
  const lastUseAt = (typeof deps.lastUse === 'function' ? deps.lastUse : readTtsLastUse)()
  const noHeartSince = Number.isFinite(Number(deps.noHeartSince)) ? Number(deps.noHeartSince) : ttsNoHeartSince
  const decision = ttsWatchdogDecision({
    now,
    listening: pids.length > 0 || onPort.length > 0,
    verified: true,
    lastUseAt,
    noHeartSince,
    idleMs: settings.idleMs,
    graceMs: TTS_NO_HEART_MS,
    lease
  })
  if (!Number.isFinite(Number(deps.noHeartSince))) ttsNoHeartSince = decision.noHeartSince
  // 低频提示：tick 15 秒一次，同一条说明 5 分钟最多记一次，别把 guard.log 刷满。
  const note = (msg) => { if (now - ttsNoteAt > 300000) { ttsNoteAt = now; emit(msg) } }
  switch (decision.action) {
    case 'idle': {
      // 监听检查本身失败（netstat 跑不起来）时什么都别断定，更别删租约，下一轮再看。
      if (found && found.verified === false) { note('[tts] 监听检查失败，本轮不碰租约'); break }
      // 端口不在听：只清「已证明陈旧」的租约，活跃 sing 租约一律保留。
      const r = (typeof deps.releaseLease === 'function' ? deps.releaseLease : clearReclaimableLease)('tts-down')
      if (r && r.cleared) emit('[tts] ' + port + ' 没在听，清掉残留租约（holder=' + r.holder + '）')
      else if (r && r.kept) note('[tts] ' + port + ' 未监听，保留活跃或刚更新的租约（holder=' + r.holder + '）')
      break
    }
    case 'tts-starting':
      break
    case 'sing-busy':
      note('[tts] 有人在唱歌（sing 租约活跃），本轮跳过回收')
      break
    case 'count':
      emit('[tts] ' + port + ' 在听但没有心跳记录，' + Math.round(TTS_NO_HEART_MS / 60000) + ' 分钟后兜底回收')
      break
    case 'reap-idle':
    case 'reap-no-heart': {
      const reason = ttsWatchdogReapReason(decision)
      // 真要动手了才确认归属：认不出是谁就一个都不碰（别人的进程不能当 TTS 杀）。
      const owner = (typeof deps.verifyPids === 'function' ? deps.verifyPids : ttsListenerPids)(port)
      const owned = Array.isArray(owner && owner.pids) ? owner.pids : []
      if (!owner || owner.verified === false || !owned.length) {
        emit('[tts] 该回收但认不出端口 ' + port + ' 上是谁，跳过（不碰别人的进程）')
        return { ...decision, action: 'reap-blocked', port, pids: owned, idleMinutes: settings.idleMinutes }
      }
      const reaped = (typeof deps.reap === 'function' ? deps.reap : reapTts)(owned, port, reason)
      emit('[tts] 看门狗回收（' + reason + '，port=' + port + '，pid=' + owned.join(',') + '）')
      return { ...decision, port, pids: owned, idleMinutes: settings.idleMinutes, reaped }
    }
    case 'reap-blocked':
      emit('[tts] 该回收但认不出端口 ' + port + ' 上是谁，跳过（不碰别人的进程）')
      break
    default:
      break
  }
  return { ...decision, port, pids, idleMinutes: settings.idleMinutes }
}

function ttsWatchdog() {
  try { ttsWatchdogStep() }
  catch (e) { log('[tts] 看门狗出错：' + String(e?.message ?? e)) }
}

let ticking = false
async function tick() {
  if (ticking) return
  ticking = true
  try {
    maintainGuardLock()
    ensureComfy(); await bridgeLifecycle.pollDsh(); ttsWatchdog()
  }
  finally { ticking = false }
}

// 手动运行时（双击 cmd / Ctrl+C）要顺手把桥接子进程带走，避免留下孤儿进程占着 3100。
function stopChildOnExit(reason) {
  try { bridgeLifecycle.shutdown(reason) } catch {}
}

if (path.resolve(process.argv[1] ?? '') === path.resolve(fileURLToPath(import.meta.url))) {
  fs.mkdirSync(STATE, { recursive: true })
  acquire()
  log('守护启动')
  const supervise=desktopGuard(ROOT,readConfig,log)
  const checkDesktop=()=>supervise().catch(e=>log('[DSH] 检查失败：'+e.message))
  setInterval(checkDesktop,10000)
  checkDesktop()
  setInterval(() => { tick().catch((e) => log('tick 出错: ' + e.message)) }, 15000)
  tick().catch((e) => log('首次 tick 出错: ' + e.message))
  process.on('SIGINT', () => { stopChildOnExit('SIGINT'); process.exit(0) })
  process.on('SIGTERM', () => { stopChildOnExit('SIGTERM'); process.exit(0) })
  process.on('SIGHUP', () => { stopChildOnExit('SIGHUP'); process.exit(0) })
  process.on('exit', () => stopChildOnExit('exit'))
}
