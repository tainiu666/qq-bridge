// qq-bridge 守护进程
// 职责：
//   1. 找到当前运行的 DSH 桌面版 Web 端口（每次 DSH 重启端口可能变），写回 config.json 的 dsh.baseUrl
//   2. 保持桥接进程（node src/bridge.js）存活：退出就重拉
//   3. 端口变了就重启桥接，让它连到新的 DSH
// 日志：state/guard.log
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)))
const STATE = path.join(ROOT, 'state')
const CONFIG = path.join(ROOT, 'config.json')
const LOG = path.join(STATE, 'guard.log')
const LOCK = path.join(STATE, 'guard.lock')
const BRIDGE_LOCK = path.join(STATE, 'bridge.lock')
const STDIO_LOG = path.join(STATE, 'bridge-stdout.log')
const NODE = process.execPath
const BRIDGE = path.join(ROOT, 'src', 'bridge.js')

fs.mkdirSync(STATE, { recursive: true })

function log(msg) {
  const line = `${new Date().toLocaleString('zh-CN', { hour12: false })} [guard] ${msg}\n`
  try { fs.appendFileSync(LOG, line) } catch {}
  try { process.stdout.write(line) } catch {}
}

// 单实例
function acquire() {
  try {
    const old = Number(fs.readFileSync(LOCK, 'utf8').trim())
    if (old && old !== process.pid) {
      try { process.kill(old, 0); log(`已有守护进程在跑 (PID ${old})，本实例退出`); process.exit(0) } catch {}
    }
  } catch {}
  fs.writeFileSync(LOCK, String(process.pid))
}
acquire()

/** 找 DeepSeek Harness.exe 在监听的 127.0.0.1 端口 */
function dshCandidatePorts() {
  const pids = new Set()
  try {
    const tl = execFileSync('tasklist', ['/fo', 'csv', '/nh'], { encoding: 'utf8' })
    for (const row of tl.split(/\r?\n/)) {
      const m = row.match(/^"([^"]+)","(\d+)"/)
      if (m && /^DeepSeek Harness\.exe$/i.test(m[1])) pids.add(m[2])
    }
  } catch (e) { log('tasklist 失败: ' + e.message) }
  const ports = new Set()
  try {
    const out = execFileSync('netstat', ['-ano', '-p', 'TCP'], { encoding: 'utf8' })
    for (const line of out.split(/\r?\n/)) {
      const m = line.match(/(?:^|\s)127\.0\.0\.1:(\d+)\s+\S+\s+LISTENING\s+(\d+)/i)
      if (m && pids.has(m[2])) ports.add(Number(m[1]))
    }
  } catch (e) { log('netstat 失败: ' + e.message) }
  return [...ports]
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
  return JSON.parse(fs.readFileSync(CONFIG, 'utf8'))
}
function writeConfig(c) {
  fs.writeFileSync(CONFIG, JSON.stringify(c, null, 2) + '\n', 'utf8')
}

let child = null
let childStartedAt = 0
let currentUrl = ''
let stoppingOnPurpose = false

function portListening(port) {
  try {
    const out = execFileSync('netstat', ['-ano', '-p', 'TCP'], { encoding: 'utf8' })
    return new RegExp(`127\\.0\\.0\\.1:${port}\\s+\\S+\\s+LISTENING`, 'i').test(out)
  } catch { return false }
}

function pidAlive(pid) {
  if (!Number.isFinite(pid) || pid <= 0) return false
  try {
    const out = execFileSync('tasklist', ['/fi', `PID eq ${pid}`, '/fo', 'csv', '/nh'], { encoding: 'utf8' })
    return out.includes(`"${pid}"`)
  } catch { return false }
}

/** 是否已经有一个桥接实例在跑：控制台端口被占，或 bridge.lock 里的 PID 还活着。 */
function bridgeAlreadyRunning() {
  if (portListening(3100)) return true
  try {
    const pid = Number(fs.readFileSync(BRIDGE_LOCK, 'utf8').trim())
    if (pidAlive(pid)) return true
  } catch {}
  return false
}

function startBridge() {
  if (child) return
  if (bridgeAlreadyRunning()) {
    log('检测到已有桥接在运行（端口或单实例锁有效），跳过拉起')
    return
  }
  // 上一个实例已经死了，锁还留着 → 清掉，避免新实例被自己的残留锁挡住
  try { fs.rmSync(BRIDGE_LOCK, { force: true }) } catch {}
  childStartedAt = Date.now()
  // 2026-10-31 修：原来 stdio:'ignore'，桥接的原生崩溃（V8 OOM/abort）堆栈全被丢掉，
  // guard.log 里只剩一句 code=4294967295，等于没有任何线索。改成把 stdout/stderr 追加到
  // state/bridge-stdout.log：JS 异常走 bridge.log，原生崩溃走这里，两边都能对上。
  let outFd = null
  try {
    fs.appendFileSync(STDIO_LOG, `\n===== ${new Date().toLocaleString('zh-CN', { hour12: false })} 新进程 =====\n`)
    outFd = fs.openSync(STDIO_LOG, 'a')
  } catch {}
  child = spawn(NODE, [BRIDGE], {
    cwd: ROOT,
    stdio: outFd === null ? 'ignore' : ['ignore', outFd, outFd],
    windowsHide: true
  })
  if (outFd !== null) { try { fs.closeSync(outFd) } catch {} }
  log(`拉起桥接 PID ${child.pid}（DSH=${currentUrl || '?'}）`)
  child.on('exit', (code, signal) => {
    const fast = Date.now() - childStartedAt < 15000
    child = null
    if (stoppingOnPurpose) {
      // 这是守护自己按计划停的（端口变了/主动重启），不在这里抢着重拉，交给 tick
      stoppingOnPurpose = false
      log('旧桥接已按计划退出')
      return
    }
    if (code === 2) {
      // 桥接的 exit 2 = 「已有实例在运行 / 控制台端口被占」。
      // 这种情况硬拉只会让两个实例互相抢锁、越拉越乱，退避 30 秒再看。
      log('桥接退出 code=2（端口或单实例锁被占用），30 秒后重试')
      setTimeout(() => { if (!child) startBridge() }, 30000)
      return
    }
    log(`桥接退出 code=${code} signal=${signal}，${fast ? 15 : 5} 秒后重拉`)
    setTimeout(() => { if (!child) startBridge() }, fast ? 15000 : 5000)
  })
}

/** 等一个子进程真正退出（最多 timeoutMs），避免新旧实例抢端口/抢锁。 */
function waitChildExit(target, timeoutMs = 8000) {
  return new Promise((resolve) => {
    if (!target) return resolve()
    let done = false
    const finish = () => { if (!done) { done = true; clearTimeout(timer); resolve() } }
    const timer = setTimeout(finish, timeoutMs)
    try { target.once('exit', finish) } catch { finish() }
  })
}

async function tick() {
  const port = await findDshPort()
  if (port) {
    const url = `http://127.0.0.1:${port}`
    const cfg = readConfig()
    if (cfg.dsh.baseUrl !== url) {
      cfg.dsh.baseUrl = url
      writeConfig(cfg)
      log(`DSH 端口确认为 ${port}，config.json 已更新`)
      if (child) {
        log('DSH 端口变了，先停旧桥接再拉新（避免抢锁）')
        stoppingOnPurpose = true
        const old = child
        try { old.kill() } catch {}
        await waitChildExit(old)
        child = null
        stoppingOnPurpose = false
        try { fs.rmSync(BRIDGE_LOCK, { force: true }) } catch {}
        await new Promise((r) => setTimeout(r, 800))
      }
    }
    currentUrl = url
  } else if (!currentUrl) {
    log('暂未发现 DSH（等它启动）')
  }
  if (!child) startBridge()
}

log('守护启动')
setInterval(() => { tick().catch((e) => log('tick 出错: ' + e.message)) }, 15000)
tick().catch((e) => log('首次 tick 出错: ' + e.message))

// 手动运行时（双击 cmd / Ctrl+C）要顺手把桥接子进程带走，避免留下孤儿进程占着 3100。
function stopChildOnExit(reason) {
  try {
    if (child) {
      log(`收到 ${reason}，停止守护并结束桥接 PID ${child.pid}`)
      child.kill()
    }
  } catch {}
}
process.on('SIGINT', () => { stopChildOnExit('SIGINT'); process.exit(0) })
process.on('SIGTERM', () => { stopChildOnExit('SIGTERM'); process.exit(0) })
process.on('SIGHUP', () => { stopChildOnExit('SIGHUP'); process.exit(0) })
process.on('exit', () => stopChildOnExit('exit'))
