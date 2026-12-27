// guard 单实例原子锁的独立离线测试。
// 只使用本文件的临时目录与合成的 PID/进程信息，不读写真实 state/guard.lock，
// 不 import/执行 guard.mjs，不查询或结束真实进程，不触碰任何服务。
// 覆盖：真正的多进程并发互斥、残留/坏锁回收、PID 复用、IO 失败禁止并发、运行期丢锁/被接管。
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  GUARD_LOCK_GRACE_MS,
  GUARD_LOCK_WAIT_TIMEOUT_MS,
  acquireGuardLockAtomic,
  createFsGuardLockIo,
  guardAlreadyRunning,
  makeGuardLockRecord,
  parseGuardLockRecord,
  reassertGuardLock
} from '../src/guard-instance.js'

const ROOT = 'C:\\qq-bridge'
const GUARD_PID = 8765
const CURRENT_PID = 4321
const GUARD_PROC = { name: 'node.exe', commandLine: 'node.exe "' + ROOT + '\\guard.mjs"' }
const liveGuardQuery = (pid) => (pid === GUARD_PID ? GUARD_PROC : null)

const ioe = (code) => Object.assign(new Error(code), { code })

/** 内存桩 IO：可注入任意操作失败，时间由 clock 控制。 */
function createMemoryIo({ files = {}, clock = () => 0, fail = {} } = {}) {
  const store = new Map()
  for (const [p, v] of Object.entries(files)) {
    store.set(p, typeof v === 'string' ? { content: v, mtimeMs: clock() } : { ...v })
  }
  return {
    store,
    read(p) {
      if (typeof fail.read === 'function') { const e = fail.read(p); if (e) throw e } else if (fail.read) throw fail.read
      const f = store.get(p)
      if (!f) throw ioe('ENOENT')
      return f.content
    },
    createExclusive(p, content) {
      if (typeof fail.create === 'function') { const e = fail.create(p); if (e) throw e } else if (fail.create) throw fail.create
      if (store.has(p)) return false
      store.set(p, { content, mtimeMs: clock() })
      return true
    },
    write(p, content) {
      if (typeof fail.write === 'function') { const e = fail.write(p); if (e) throw e } else if (fail.write) throw fail.write
      const f = store.get(p)
      if (!f) throw ioe('ENOENT')
      f.content = content
      f.mtimeMs = clock()
    },
    unlink(p) {
      if (typeof fail.unlink === 'function') { const e = fail.unlink(p); if (e) throw e } else if (fail.unlink) throw fail.unlink
      if (!store.delete(p)) throw ioe('ENOENT')
    },
    rename(from, to) {
      if (typeof fail.rename === 'function') { const e = fail.rename(from, to); if (e) throw e } else if (fail.rename) throw fail.rename
      const f = store.get(from)
      if (!f) throw ioe('ENOENT')
      store.delete(from)
      store.set(to, f)
    },
    stat(p) {
      if (typeof fail.stat === 'function') { const e = fail.stat(p); if (e) throw e } else if (fail.stat) throw fail.stat
      const f = store.get(p)
      if (!f) throw ioe('ENOENT')
      return { mtimeMs: f.mtimeMs }
    },
    contentOf(p) { return store.get(p)?.content ?? null },
    paths() { return [...store.keys()] }
  }
}

function fakeClock(start = 1_000_000) {
  let t = start
  return { now: () => t, advance: (ms) => { t += ms }, sleep: (ms) => { t += ms } }
}

const LOCK = 'C:\\fake\\state\\guard.lock'
const RECLAIM = LOCK + '.reclaim'

function acquireWith(io, clock, overrides = {}) {
  const logs = []
  const exits = []
  const result = acquireGuardLockAtomic({
    lockPath: LOCK,
    pid: CURRENT_PID,
    root: ROOT,
    queryProcess: liveGuardQuery,
    log: (m) => logs.push(m),
    exit: (c) => exits.push(c),
    io,
    now: clock?.now ?? (() => 1_000_000),
    sleep: clock?.sleep ?? (() => {}),
    ...overrides
  })
  return { result, logs, exits }
}

let passed = 0
let failed = 0
async function test(name, fn) {
  try {
    await fn()
    passed++
    console.log('  OK   ' + name)
  } catch (error) {
    failed++
    console.log('  FAIL ' + name + ' — ' + (error?.stack ?? error))
  }
}

// ── 多进程 worker 模式 ────────────────────────────────────────────────────────
async function workerMain() {
  const [, , , lockPath, root, holdMsRaw, startAtRaw, barrierDir, indexRaw] = process.argv
  const holdMs = Number(holdMsRaw)
  const startAt = Number(startAtRaw)
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  if (barrierDir) {
    // 文件屏障：等所有子进程都完成启动并报到后再同时放行，避免慢机器上起跑时间漂移。
    fs.mkdirSync(barrierDir, { recursive: true })
    fs.writeFileSync(path.join(barrierDir, 'ready-' + indexRaw), String(process.pid))
    while (!fs.existsSync(path.join(barrierDir, 'go'))) await sleep(5)
  } else {
    while (Date.now() < startAt) await sleep(2)
  }
  // 合成进程查询：PID 活着就当它是本项目的 guard（测试里没有真 guard 进程）。
  const queryProcess = (pid) => {
    if (!Number.isSafeInteger(pid) || pid <= 0) return null
    try { process.kill(pid, 0) } catch (error) { if (error?.code === 'ESRCH') return null }
    return { name: 'node.exe', commandLine: 'node "' + path.join(root, 'guard.mjs') + '"' }
  }
  const logs = []
  const exits = []
  let result
  try {
    result = acquireGuardLockAtomic({
      lockPath,
      pid: process.pid,
      root,
      queryProcess,
      log: (m) => logs.push(m),
      exit: (c) => exits.push(c)
    })
  } catch (error) {
    result = { error: error?.code || String(error?.message || error) }
  }
  if (result && result.acquired) await sleep(holdMs)
  process.stdout.write(JSON.stringify({ pid: process.pid, result, logs, exits }))
}

function spawnWorker(lockPath, root, holdMs, startAt, barrierDir = '', index = '') {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [
      fileURLToPath(import.meta.url), '--worker', lockPath, root, String(holdMs), String(startAt),
      barrierDir, String(index)
    ], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    let out = ''
    let err = ''
    child.stdout.on('data', (d) => { out += d })
    child.stderr.on('data', (d) => { err += d })
    child.on('error', reject)
    child.on('close', (code) => {
      if (code !== 0) { reject(new Error('worker exit ' + code + ': ' + err)); return }
      try {
        resolve(JSON.parse(out.trim().split(/\r?\n/).pop()))
      } catch {
        reject(new Error('worker 输出不可解析: ' + out + ' ' + err))
      }
    })
  })
}

function makeTempDir() {
  const parent = process.env.GUARD_ATOMIC_TMP || os.tmpdir()
  fs.mkdirSync(parent, { recursive: true })
  return fs.mkdtempSync(path.join(parent, 'guard-atomic-'))
}

async function runConcurrentWorkers(dir, lockPath, count = 8, holdMs = 1500) {
  const barrier = fs.mkdtempSync(path.join(dir, 'barrier-'))
  const workers = Array.from({ length: count }, (_, index) =>
    spawnWorker(lockPath, dir, holdMs, 0, barrier, index))
  const deadline = Date.now() + 20000
  for (;;) {
    const ready = fs.readdirSync(barrier).filter((name) => name.startsWith('ready-'))
    if (ready.length >= count) break
    if (Date.now() > deadline) {
      throw new Error(`workers failed to report ready: ${ready.length}/${count}`)
    }
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  fs.writeFileSync(path.join(barrier, 'go'), '1')
  return Promise.all(workers)
}

async function testMain() {
  console.log('## 记录格式与兼容解析')
  await test('锁记录：pid/token/startedAt 可解析，旧纯数字/PID JSON 仍认，坏内容为 null', () => {
    const rec = parseGuardLockRecord(makeGuardLockRecord(123, 'abc', 456))
    assert.deepEqual(rec, { pid: 123, token: 'abc', startedAt: 456 })
    assert.equal(parseGuardLockRecord('123').pid, 123)
    assert.equal(parseGuardLockRecord(JSON.stringify({ pid: 77, startedAt: 1 })).pid, 77)
    assert.equal(parseGuardLockRecord(JSON.stringify({ pid: 77, startedAt: 1 })).token, null)
    for (const bad of ['', '  ', 'oops', '{"pid":', '{"pid":0}', '-1', 'NaN', '{"pid":1.5}']) {
      assert.equal(parseGuardLockRecord(bad), null, JSON.stringify(bad))
    }
  })

  await test('guardAlreadyRunning（只读）识别带 token 的新锁记录', () => {
    const readLock = () => makeGuardLockRecord(GUARD_PID, 'tok', 1)
    assert.equal(guardAlreadyRunning({ readLock, root: ROOT, queryProcess: liveGuardQuery }), true)
    assert.equal(guardAlreadyRunning({ readLock: () => makeGuardLockRecord(GUARD_PID, 'tok', 1), root: ROOT, queryProcess: () => null }), false)
  })

  console.log('## 原子独占创建与活守护判定')
  await test('空环境：独占创建成功，锁里写入自己的 PID/token', () => {
    const clock = fakeClock()
    const io = createMemoryIo({ clock: clock.now })
    const { result, exits, logs } = acquireWith(io, clock)
    assert.equal(result.acquired, true)
    assert.equal(result.pid, CURRENT_PID)
    assert.ok(/^[0-9a-f]{16}$/.test(result.token))
    assert.equal(result.previousPid, null)
    assert.deepEqual(exits, [])
    assert.deepEqual(logs, [])
    const rec = parseGuardLockRecord(io.contentOf(LOCK))
    assert.equal(rec.pid, CURRENT_PID)
    assert.equal(rec.token, result.token)
  })

  await test('已有活着的本项目 guard：不覆盖锁、exit(0)、返回 already-running', () => {
    const clock = fakeClock()
    const oldRaw = makeGuardLockRecord(GUARD_PID, 'old', 1)
    const io = createMemoryIo({ files: { [LOCK]: { content: oldRaw, mtimeMs: clock.now() - 60000 } }, clock: clock.now })
    const { result, exits, logs } = acquireWith(io, clock)
    assert.deepEqual(result, { acquired: false, reason: 'already-running', pid: GUARD_PID })
    assert.deepEqual(exits, [0])
    assert.equal(logs.length, 1)
    assert.ok(logs[0].includes('已有守护进程在跑 (PID 8765)'))
    assert.equal(io.contentOf(LOCK), oldRaw, '活守护的锁内容必须原样保留')
  })

  await test('残留 PID（进程已不存在）：回收覆盖为当前 PID', () => {
    const clock = fakeClock()
    const io = createMemoryIo({ files: { [LOCK]: { content: makeGuardLockRecord(GUARD_PID, 'old', 1), mtimeMs: clock.now() - 60000 } }, clock: clock.now })
    const { result, exits } = acquireWith(io, clock, { queryProcess: () => null })
    assert.equal(result.acquired, true)
    assert.equal(result.previousPid, GUARD_PID)
    assert.deepEqual(exits, [])
    assert.equal(parseGuardLockRecord(io.contentOf(LOCK)).pid, CURRENT_PID)
    assert.equal(io.contentOf(RECLAIM), null, '回收互斥锁必须释放')
  })

  await test('PID 被复用（旧 PID 是无关进程/其他项目 node）：按残留锁回收', () => {
    for (const proc of [
      { name: 'notepad.exe', commandLine: 'notepad.exe' },
      { name: 'node.exe', commandLine: 'node.exe "C:\\other\\guard.mjs"' }
    ]) {
      const clock = fakeClock()
      const io = createMemoryIo({ files: { [LOCK]: { content: makeGuardLockRecord(GUARD_PID, 'old', 1), mtimeMs: clock.now() - 60000 } }, clock: clock.now })
      const { result, exits } = acquireWith(io, clock, { queryProcess: () => proc })
      assert.equal(result.acquired, true)
      assert.deepEqual(exits, [])
      assert.equal(parseGuardLockRecord(io.contentOf(LOCK)).pid, CURRENT_PID)
    }
  })

  console.log('## 坏锁 / 宽限期 / 超时')
  await test('坏锁且已足够旧：不查进程，直接回收', () => {
    for (const bad of ['', 'garbage', '{"pid":', '{"pid":0}', '12.5']) {
      const clock = fakeClock()
      const io = createMemoryIo({ files: { [LOCK]: { content: bad, mtimeMs: clock.now() - GUARD_LOCK_GRACE_MS - 10 } }, clock: clock.now })
      const { result, exits } = acquireWith(io, clock, { queryProcess: () => { throw new Error('不应查询') } })
      assert.equal(result.acquired, true, JSON.stringify(bad))
      assert.deepEqual(exits, [])
      assert.equal(parseGuardLockRecord(io.contentOf(LOCK)).pid, CURRENT_PID)
    }
  })

  await test('刚创建还没写完的新锁（宽限期内）：不抢不删，等它写完成为活守护后退出', () => {
    const clock = fakeClock()
    const io = createMemoryIo({ files: { [LOCK]: { content: '', mtimeMs: clock.now() } }, clock: clock.now })
    let queryCount = 0
    const queryProcess = () => {
      queryCount++
      // 第二次查询时模拟对方已写完锁：把锁内容换成活 guard 的记录（真实进程已存在）
      const rec = parseGuardLockRecord(io.contentOf(LOCK))
      if (rec?.pid === CURRENT_PID) return null
      return GUARD_PROC
    }
    // 初始为空锁 -> 宽限期内等待；模拟对方在第一次等待后写完 lock 为 GUARD_PID 记录
    const originalSleep = clock.sleep
    let first = true
    const sleep = (ms) => {
      originalSleep(ms)
      if (first && io.contentOf(LOCK) === '') {
        first = false
        io.store.set(LOCK, { content: makeGuardLockRecord(GUARD_PID, 'other', clock.now()), mtimeMs: clock.now() })
      }
    }
    const logs = []
    const exits = []
    const result = acquireGuardLockAtomic({
      lockPath: LOCK, pid: CURRENT_PID, root: ROOT, queryProcess, log: (m) => logs.push(m), exit: (c) => exits.push(c),
      io, now: clock.now, sleep
    })
    assert.equal(result.acquired, false)
    assert.equal(result.reason, 'already-running')
    assert.deepEqual(exits, [0])
    assert.equal(parseGuardLockRecord(io.contentOf(LOCK)).token, 'other', '绝不能删/覆盖对方刚写完的锁')
    assert.equal(io.contentOf(RECLAIM), null)
  })

  await test('坏锁一直很新（超过等待上限）：超时抛错，禁止并发', () => {
    const clock = fakeClock()
    const io = createMemoryIo({ files: { [LOCK]: { content: 'bad', mtimeMs: clock.now() } }, clock: clock.now })
    assert.throws(
      () => acquireWith(io, clock, { graceMs: 1_000_000, waitTimeoutMs: 500 }),
      (error) => error?.code === 'EGUARDLOCKTIMEOUT'
    )
    assert.equal(io.contentOf(LOCK), 'bad', '超时也不能删别人的锁')
  })

  await test('回收互斥锁本身是残留（持有者已崩溃）：按墓碑核对后接管并清理', () => {
    const clock = fakeClock()
    const staleReclaim = JSON.stringify({ pid: 999999, reclaim: true, at: 1 })
    const io = createMemoryIo({
      files: {
        [LOCK]: { content: makeGuardLockRecord(GUARD_PID, 'old', 1), mtimeMs: clock.now() - 60000 },
        [RECLAIM]: { content: staleReclaim, mtimeMs: clock.now() - 60000 }
      },
      clock: clock.now
    })
    const { result } = acquireWith(io, clock, { queryProcess: () => null })
    assert.equal(result.acquired, true)
    assert.equal(io.contentOf(RECLAIM), null)
    assert.deepEqual(io.paths().filter((p) => p.includes('.stale-')), [])
  })

  console.log('## IO 失败必须拒绝启动')
  for (const [name, fail, prepare, code] of [
    ['独占创建失败（EACCES）', { create: ioe('EACCES') }, {}, 'EACCES'],
    ['锁存在但读取失败（EIO）', { read: ioe('EIO') }, { [LOCK]: makeGuardLockRecord(GUARD_PID, 'old', 1) }, 'EIO'],
    ['锁存在但 stat 失败（EPERM）', { stat: ioe('EPERM') }, { [LOCK]: makeGuardLockRecord(GUARD_PID, 'old', 1) }, 'EPERM'],
    ['回收时创建回收互斥锁失败（EACCES）', { create: (p) => (p === RECLAIM ? ioe('EACCES') : null) }, { [LOCK]: makeGuardLockRecord(GUARD_PID, 'old', 1) }, 'EACCES'],
    ['回收时删除残留锁失败（EBUSY）', { unlink: ioe('EBUSY') }, { [LOCK]: makeGuardLockRecord(GUARD_PID, 'old', 1) }, 'EBUSY']
  ]) {
    await test('IO 失败禁止并发：' + name, () => {
      const clock = fakeClock()
      const files = {}
      for (const [p, v] of Object.entries(prepare)) files[p] = { content: v, mtimeMs: clock.now() - 60000 }
      const io = createMemoryIo({ files, clock: clock.now, fail })
      // 回收互斥锁失败场景要先让锁处于可回收状态；create 失败同时也会在第一次独占创建抛错，结果同样是拒绝。
      let thrown = null
      try {
        acquireWith(io, clock, { queryProcess: () => null })
      } catch (error) {
        thrown = error
      }
      assert.ok(thrown, '必须抛错')
      assert.equal(thrown.code, code)
      if (prepare[LOCK] !== undefined) {
        assert.equal(io.contentOf(LOCK), prepare[LOCK], '失败时不得改动原锁')
      }
    })
  }

  await test('IO 失败禁止并发：写回自身锁失败（EACCES）抛错', () => {
    const clock = fakeClock()
    const io = createMemoryIo({
      files: { [LOCK]: { content: makeGuardLockRecord(CURRENT_PID, 'old', 1), mtimeMs: clock.now() } },
      clock: clock.now,
      fail: { write: ioe('EACCES') }
    })
    assert.throws(() => acquireWith(io, clock), (error) => error?.code === 'EACCES')
  })

  await test('回收时删除残留锁失败：原锁保持不变，回收互斥锁被释放', () => {
    const clock = fakeClock()
    const raw = makeGuardLockRecord(GUARD_PID, 'old', 1)
    const io = createMemoryIo({
      files: { [LOCK]: { content: raw, mtimeMs: clock.now() - 60000 } },
      clock: clock.now,
      fail: { unlink: ioe('EACCES') }
    })
    assert.throws(() => acquireWith(io, clock, { queryProcess: () => null }), (error) => error?.code === 'EACCES')
    assert.equal(io.contentOf(LOCK), raw)
  })

  console.log('## 运行期复核（丢锁/被接管/坏锁/IO 失败）')
  function reassertWith(io, token, overrides = {}) {
    const logs = []
    const exits = []
    const result = reassertGuardLock({
      lockPath: LOCK, pid: CURRENT_PID, token, root: ROOT, queryProcess: liveGuardQuery,
      log: (m) => logs.push(m), exit: (c) => exits.push(c), io, now: () => 1_000_000, sleep: () => {},
      ...overrides
    })
    return { result, logs, exits }
  }

  await test('锁仍属于本实例（PID+token）：只读确认，不改锁', async () => {
    const raw = makeGuardLockRecord(CURRENT_PID, 'mine', 1)
    const io = createMemoryIo({ files: { [LOCK]: raw }, clock: () => 1_000_000 })
    const { result, exits, logs } = reassertWith(io, 'mine')
    assert.deepEqual(result, { owned: true, pid: CURRENT_PID, token: 'mine', reacquired: false })
    assert.equal(io.contentOf(LOCK), raw)
    assert.deepEqual(exits, [])
    assert.deepEqual(logs, [])
  })

  await test('锁丢了（文件被删）：原子重新获取，换成新 token', async () => {
    const io = createMemoryIo({ clock: () => 1_000_000 })
    const { result } = reassertWith(io, 'oldtok')
    assert.equal(result.owned, true)
    assert.equal(result.reacquired, true)
    assert.notEqual(result.token, 'oldtok')
    assert.equal(parseGuardLockRecord(io.contentOf(LOCK)).token, result.token)
  })

  await test('锁被另一只活着的 guard 接管：不覆盖、exit(0)、停止运行', async () => {
    const raw = makeGuardLockRecord(GUARD_PID, 'other', 1)
    const io = createMemoryIo({ files: { [LOCK]: raw }, clock: () => 1_000_000 })
    const { result, exits } = reassertWith(io, 'mine')
    assert.equal(result.owned, false)
    assert.equal(result.reason, 'already-running')
    assert.deepEqual(exits, [0])
    assert.equal(io.contentOf(LOCK), raw)
  })

  await test('坏锁/残留锁：重新原子获取', async () => {
    for (const raw of ['garbage', makeGuardLockRecord(999999, 'dead', 1)]) {
      const io = createMemoryIo({ files: { [LOCK]: { content: raw, mtimeMs: 1_000_000 - 60000 } }, clock: () => 1_000_000 })
      const { result } = reassertWith(io, 'mine', { queryProcess: () => null })
      assert.equal(result.owned, true)
      assert.equal(result.reacquired, true)
      assert.equal(parseGuardLockRecord(io.contentOf(LOCK)).pid, CURRENT_PID)
    }
  })

  await test('同 PID 但 token 不同（旧记录残留）：刷新为自己的新 token，算重取', async () => {
    const io = createMemoryIo({
      files: { [LOCK]: { content: makeGuardLockRecord(CURRENT_PID, 'stale-token', 1), mtimeMs: 1_000_000 } },
      clock: () => 1_000_000
    })
    const { result } = reassertWith(io, 'mine')
    assert.equal(result.owned, true)
    assert.equal(result.reacquired, true)
    assert.notEqual(result.token, 'stale-token')
    assert.equal(parseGuardLockRecord(io.contentOf(LOCK)).token, result.token)
  })

  await test('运行期读锁 IO 失败：抛错（由 guard 停止守护），不改锁', () => {
    const raw = makeGuardLockRecord(CURRENT_PID, 'mine', 1)
    const io = createMemoryIo({ files: { [LOCK]: raw }, clock: () => 1_000_000, fail: { read: ioe('EACCES') } })
    assert.throws(() => reassertWith(io, 'mine'), (error) => error?.code === 'EACCES')
    assert.equal(io.contentOf(LOCK), raw)
  })

  console.log('## 真实文件系统与真正的多进程并发')
  await test('真实文件：独占创建/解析/清理', () => {
    const dir = makeTempDir()
    try {
      const lockPath = path.join(dir, 'guard.lock')
      const io = createFsGuardLockIo()
      const result = acquireGuardLockAtomic({
        lockPath, pid: CURRENT_PID, root: ROOT, queryProcess: () => null, io, log: () => {}, exit: () => {}
      })
      assert.equal(result.acquired, true)
      const rec = parseGuardLockRecord(fs.readFileSync(lockPath, 'utf8'))
      assert.equal(rec.pid, CURRENT_PID)
      assert.equal(rec.token, result.token)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  await test('真实文件：锁所在目录不存在（IO 失败）时抛错，不产生锁', () => {
    const dir = makeTempDir()
    try {
      const lockPath = path.join(dir, 'missing-dir', 'guard.lock')
      assert.throws(() => acquireGuardLockAtomic({
        lockPath, pid: CURRENT_PID, root: ROOT, queryProcess: () => null, log: () => {}, exit: () => {}
      }), /guard 锁操作失败/)
      assert.equal(fs.existsSync(lockPath), false)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  await test('真实多进程并发（空环境）：8 个进程同时抢，恰好 1 个拿到锁，其余 already-running', async () => {
    const dir = makeTempDir()
    try {
      const lockPath = path.join(dir, 'state', 'guard.lock')
      fs.mkdirSync(path.dirname(lockPath), { recursive: true })
      const results = await runConcurrentWorkers(dir, lockPath)
      const winners = results.filter((r) => r.result?.acquired === true)
      const losers = results.filter((r) => r.result?.acquired === false)
      assert.equal(winners.length, 1, JSON.stringify(results))
      assert.equal(losers.length, 7, JSON.stringify(results))
      for (const loser of losers) {
        assert.equal(loser.result.reason, 'already-running', JSON.stringify(loser))
        assert.deepEqual(loser.exits, [0])
      }
      const lock = parseGuardLockRecord(fs.readFileSync(lockPath, 'utf8'))
      assert.equal(lock.pid, winners[0].pid)
      assert.equal(lock.token, winners[0].result.token)
      assert.equal(fs.existsSync(lockPath + '.reclaim'), false, '回收互斥锁应已释放')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  await test('真实多进程并发（残留旧锁 + 残留回收锁）：同样恰好 1 个拿到锁，旧 PID 被替换', async () => {
    const dir = makeTempDir()
    try {
      const lockPath = path.join(dir, 'state', 'guard.lock')
      fs.mkdirSync(path.dirname(lockPath), { recursive: true })
      const old = new Date(Date.now() - 60000)
      fs.writeFileSync(lockPath, makeGuardLockRecord(999999, 'dead', 1))
      fs.utimesSync(lockPath, old, old)
      fs.writeFileSync(lockPath + '.reclaim', JSON.stringify({ pid: 999998, reclaim: true, at: 1 }) + '\n')
      fs.utimesSync(lockPath + '.reclaim', old, old)
      const results = await runConcurrentWorkers(dir, lockPath)
      const winners = results.filter((r) => r.result?.acquired === true)
      const losers = results.filter((r) => r.result?.acquired === false)
      assert.equal(winners.length, 1, JSON.stringify(results))
      assert.equal(losers.length, 7, JSON.stringify(results))
      for (const loser of losers) {
        assert.equal(loser.result.reason, 'already-running', JSON.stringify(loser))
        assert.deepEqual(loser.exits, [0])
      }
      const lock = parseGuardLockRecord(fs.readFileSync(lockPath, 'utf8'))
      assert.equal(lock.pid, winners[0].pid)
      assert.equal(lock.token, winners[0].result.token)
      const leftovers = fs.readdirSync(path.dirname(lockPath)).filter((n) => n.includes('.reclaim'))
      assert.deepEqual(leftovers, [], '回收互斥锁/墓碑应无残留')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  console.log('\n通过 ' + passed + ' 项，失败 ' + failed + ' 项')
  if (failed > 0) process.exitCode = 1
}

if (process.argv[2] === '--worker') await workerMain()
else await testMain()
