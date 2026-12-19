// guard 单实例锁纯模块的依赖注入单测。
// 约束：只 import ../src/guard-instance.js；不 import/执行 guard.mjs 启动入口，
// 不读写真实 state/guard.lock，不查询或结束真实进程，不触碰计划任务或服务。
import assert from 'node:assert/strict'
import {
  acquireGuardLock,
  guardAlreadyRunning,
  isGuardNodeProcess,
  parseGuardLockPid,
  pidIsGuard
} from '../src/guard-instance.js'

const ROOT = 'C:\\qq-bridge'
const OTHER_ROOT = 'C:\\another-project'
const GUARD_ARG = `${ROOT}\\guard.mjs`
const OTHER_GUARD_ARG = `${OTHER_ROOT}\\guard.mjs`
const CURRENT_PID = 4321
const GUARD_PID = 8765

let passed = 0
let failed = 0

function test(name, fn) {
  try {
    fn()
    passed++
    console.log(`  OK   ${name}`)
  } catch (error) {
    failed++
    console.log(`  FAIL ${name} — ${error?.message ?? error}`)
  }
}

const guardProc = (pid) => ({ pid, name: 'node.exe', commandLine: `node.exe "${GUARD_ARG}"` })

/** 纯内存桩：不碰任何真实文件/进程。 */
function makeDeps({
  rawLock = '',
  readError = null,
  writeError = null,
  proc = null,
  queryError = null,
  pid = CURRENT_PID,
  root = ROOT
} = {}) {
  const calls = { reads: 0, writes: [], queries: [], logs: [], exits: [] }
  const deps = {
    pid,
    root,
    readLock() {
      calls.reads++
      if (readError) throw readError
      return rawLock
    },
    writeLock(text) {
      calls.writes.push(text)
      if (writeError) throw writeError
    },
    queryProcess(queryPid) {
      calls.queries.push(queryPid)
      if (queryError) throw queryError
      return typeof proc === 'function' ? proc(queryPid) : proc
    },
    log(message) { calls.logs.push(message) },
    exit(code) { calls.exits.push(code) }
  }
  return { deps, calls }
}

const BAD_LOCKS = [
  '',
  '   ',
  'not-a-pid',
  '{"pid":',
  '{bad json',
  '{"pid":0}',
  '{"pid":-1}',
  '{"pid":1.5}',
  '{"pid":"abc"}',
  '12.5',
  '-1',
  '0',
  'NaN'
]

console.log('## 当前 PID 的锁')
test('锁里就是当前 PID：不查进程、不退出、直接写回自身 PID', () => {
  const { deps, calls } = makeDeps({ rawLock: `${CURRENT_PID}\r\n`, proc: () => { throw new Error('不应查进程') } })
  const result = acquireGuardLock(deps)
  assert.deepEqual(calls.queries, [])
  assert.deepEqual(calls.exits, [])
  assert.deepEqual(calls.logs, [])
  assert.deepEqual(calls.writes, [String(CURRENT_PID)])
  assert.equal(calls.reads, 1)
  assert.deepEqual(result, { acquired: true, pid: CURRENT_PID, previousPid: CURRENT_PID })
})

test('JSON 锁里是当前 PID：同样不误判为已有守护', () => {
  const { deps, calls } = makeDeps({ rawLock: JSON.stringify({ pid: CURRENT_PID, startedAt: 1 }), proc: guardProc })
  const result = acquireGuardLock(deps)
  assert.deepEqual(calls.queries, [])
  assert.deepEqual(calls.exits, [])
  assert.deepEqual(calls.writes, [String(CURRENT_PID)])
  assert.equal(result.acquired, true)
})

console.log('## 残留 PID / 被复用的 PID')
test('残留 PID（进程已不存在）：覆盖为当前 PID，不退出', () => {
  const { deps, calls } = makeDeps({ rawLock: String(GUARD_PID), proc: null })
  const result = acquireGuardLock(deps)
  assert.deepEqual(calls.queries, [GUARD_PID])
  assert.deepEqual(calls.exits, [])
  assert.deepEqual(calls.writes, [String(CURRENT_PID)])
  assert.equal(calls.logs.length, 1)
  assert.ok(calls.logs[0].includes(`PID ${GUARD_PID} 不是守护进程`))
  assert.deepEqual(result, { acquired: true, pid: CURRENT_PID, previousPid: GUARD_PID })
})

test('残留 PID（进程查询失败）：按残留锁覆盖，不把查询异常当存活守护', () => {
  const { deps, calls } = makeDeps({ rawLock: String(GUARD_PID), queryError: new Error('CIM 查询超时') })
  const result = acquireGuardLock(deps)
  assert.deepEqual(calls.exits, [])
  assert.deepEqual(calls.writes, [String(CURRENT_PID)])
  assert.equal(result.acquired, true)
})

test('被复用的 PID（旧 PID 已是无关进程）：覆盖锁，不误判为已有守护', () => {
  const { deps, calls } = makeDeps({
    rawLock: String(GUARD_PID),
    proc: { pid: GUARD_PID, name: 'notepad.exe', commandLine: 'notepad.exe' }
  })
  const result = acquireGuardLock(deps)
  assert.deepEqual(calls.exits, [])
  assert.deepEqual(calls.writes, [String(CURRENT_PID)])
  assert.ok(calls.logs.some((line) => line.includes('可能被回收')))
  assert.equal(result.acquired, true)
})

test('被复用的 PID（旧 PID 已是其他项目的 node）：覆盖锁', () => {
  const { deps, calls } = makeDeps({
    rawLock: String(GUARD_PID),
    proc: { pid: GUARD_PID, name: 'node.exe', commandLine: `node.exe "${OTHER_GUARD_ARG}"` }
  })
  const result = acquireGuardLock(deps)
  assert.deepEqual(calls.exits, [])
  assert.deepEqual(calls.writes, [String(CURRENT_PID)])
  assert.equal(result.acquired, true)
})

console.log('## 单实例归属校验')
test('锁里是本项目仍在运行的守护：记录日志并 exit(0)，绝不覆盖锁', () => {
  const { deps, calls } = makeDeps({ rawLock: String(GUARD_PID), proc: guardProc })
  const result = acquireGuardLock(deps)
  assert.deepEqual(calls.queries, [GUARD_PID])
  assert.deepEqual(calls.writes, [])
  assert.deepEqual(calls.exits, [0])
  assert.equal(calls.logs.length, 1)
  assert.ok(calls.logs[0].includes(`已有守护进程在跑 (PID ${GUARD_PID})`))
  assert.deepEqual(result, { acquired: false, reason: 'already-running', pid: GUARD_PID })
})

test('本项目 node 守护：绝对路径、相对入口、大小写、正斜杠与 node 选项都认', () => {
  assert.equal(isGuardNodeProcess({ name: 'node.exe', commandLine: `node.exe "${GUARD_ARG}"` }, ROOT), true)
  assert.equal(isGuardNodeProcess({ name: 'node.exe', commandLine: `node.exe ${GUARD_ARG.toUpperCase()}` }, ROOT), true)
  assert.equal(isGuardNodeProcess({ name: 'node', commandLine: 'node guard.mjs' }, ROOT), true)
  assert.equal(isGuardNodeProcess({ name: 'NODE.EXE', commandLine: `node.exe --inspect=9229 "${GUARD_ARG}"` }, ROOT), true)
  assert.equal(isGuardNodeProcess({ name: 'node.exe', commandLine: 'node.exe "C:/qq-bridge/guard.mjs"' }, ROOT), true)
})

test('非本项目/非守护的 node 命令行全部拒绝', () => {
  assert.equal(isGuardNodeProcess({ name: 'node.exe', commandLine: `node.exe "${OTHER_GUARD_ARG}"` }, ROOT), false)
  assert.equal(isGuardNodeProcess({ name: 'node.exe', commandLine: `node.exe "${ROOT}/src/bridge.js"` }, ROOT), false)
  assert.equal(isGuardNodeProcess({ name: 'node.exe', commandLine: `node.exe "${ROOT}/other.js" "${GUARD_ARG}"` }, ROOT), false)
  assert.equal(isGuardNodeProcess({ name: 'node.exe', commandLine: `node.exe "${GUARD_ARG}.bak"` }, ROOT), false)
  assert.equal(isGuardNodeProcess({ name: 'node.exe', commandLine: 'node.exe scripts/guard.mjs' }, ROOT), false)
  assert.equal(isGuardNodeProcess({ name: 'cmd.exe', commandLine: `cmd.exe /c node.exe "${GUARD_ARG}"` }, ROOT), false)
  assert.equal(isGuardNodeProcess({ name: 'notepad.exe', commandLine: `notepad.exe "${GUARD_ARG}"` }, ROOT), false)
  assert.equal(isGuardNodeProcess(null, ROOT), false)
  assert.equal(isGuardNodeProcess({ name: 'node.exe' }, ROOT), false)
})

test('pidIsGuard：非法 PID 或查询异常返回 false', () => {
  assert.equal(pidIsGuard(GUARD_PID, { root: ROOT, queryProcess: guardProc }), true)
  assert.equal(pidIsGuard(GUARD_PID, { root: ROOT, queryProcess: () => null }), false)
  assert.equal(pidIsGuard(GUARD_PID, { root: ROOT, queryProcess: () => { throw new Error('boom') } }), false)
  assert.equal(pidIsGuard(0, { root: ROOT, queryProcess: () => { throw new Error('不应查询') } }), false)
  assert.equal(pidIsGuard(-1, { root: ROOT, queryProcess: () => { throw new Error('不应查询') } }), false)
})

test('guardAlreadyRunning（只读）：本项目守护返回 true，残留/复用/非本项目返回 false', () => {
  assert.equal(guardAlreadyRunning({ readLock: () => String(GUARD_PID), root: ROOT, queryProcess: guardProc }), true)
  assert.equal(guardAlreadyRunning({ readLock: () => JSON.stringify({ pid: GUARD_PID }), root: ROOT, queryProcess: guardProc }), true)
  assert.equal(guardAlreadyRunning({ readLock: () => String(GUARD_PID), root: ROOT, queryProcess: () => null }), false)
  assert.equal(guardAlreadyRunning({ readLock: () => String(GUARD_PID), root: ROOT, queryProcess: () => ({ name: 'notepad.exe', commandLine: 'notepad.exe' }) }), false)
  assert.equal(guardAlreadyRunning({ readLock: () => String(GUARD_PID), root: ROOT, queryProcess: () => ({ name: 'node.exe', commandLine: `node.exe "${OTHER_GUARD_ARG}"` }) }), false)
  assert.equal(guardAlreadyRunning({ readLock: () => String(GUARD_PID), root: ROOT, queryProcess: () => { throw new Error('boom') } }), false)
})

console.log('## 坏锁内容 / 读锁失败')
test('parseGuardLockPid：纯数字与 JSON 锁可解析，坏内容返回 null', () => {
  assert.equal(parseGuardLockPid('123'), 123)
  assert.equal(parseGuardLockPid('\uFEFF456\r\n'), 456)
  assert.equal(parseGuardLockPid(JSON.stringify({ pid: 789, startedAt: 1 })), 789)
  for (const bad of BAD_LOCKS) {
    assert.equal(parseGuardLockPid(bad), null, `坏锁应解析为 null: ${JSON.stringify(bad)}`)
  }
})

test('坏锁内容：acquire 按无有效旧锁处理，不查进程、不退出，直接覆盖为当前 PID', () => {
  for (const rawLock of BAD_LOCKS) {
    const { deps, calls } = makeDeps({ rawLock, proc: () => { throw new Error('不应查进程') } })
    const result = acquireGuardLock(deps)
    assert.deepEqual(calls.queries, [], `坏锁不应查进程: ${JSON.stringify(rawLock)}`)
    assert.deepEqual(calls.exits, [], `坏锁不应退出: ${JSON.stringify(rawLock)}`)
    assert.deepEqual(calls.writes, [String(CURRENT_PID)], `坏锁应被覆盖: ${JSON.stringify(rawLock)}`)
    assert.equal(result.acquired, true)
  }
})

test('读锁失败（如锁文件不存在）：按无锁处理并写入当前 PID', () => {
  const { deps, calls } = makeDeps({ readError: Object.assign(new Error('ENOENT'), { code: 'ENOENT' }) })
  const result = acquireGuardLock(deps)
  assert.deepEqual(calls.queries, [])
  assert.deepEqual(calls.exits, [])
  assert.deepEqual(calls.writes, [String(CURRENT_PID)])
  assert.equal(result.acquired, true)
})

test('guardAlreadyRunning（只读）：坏锁内容或读锁失败返回 false，不抛异常', () => {
  for (const rawLock of BAD_LOCKS) {
    assert.equal(guardAlreadyRunning({ readLock: () => rawLock, root: ROOT, queryProcess: guardProc }), false, `坏锁: ${JSON.stringify(rawLock)}`)
  }
  assert.equal(guardAlreadyRunning({ readLock: () => { throw new Error('ENOENT') }, root: ROOT, queryProcess: guardProc }), false)
})

console.log('## 写入失败')
test('写入失败：错误向上抛出，不静默成功、不调用 exit', () => {
  const writeError = Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })
  const { deps, calls } = makeDeps({ rawLock: '', writeError })
  let thrown = null
  try {
    acquireGuardLock(deps)
  } catch (error) {
    thrown = error
  }
  assert.equal(thrown, writeError)
  assert.deepEqual(calls.writes, [String(CURRENT_PID)])
  assert.deepEqual(calls.exits, [])
})

test('写入失败（已有残留锁）：同样抛出，不误报已获得锁', () => {
  const writeError = Object.assign(new Error('EROFS: read-only file system'), { code: 'EROFS' })
  const { deps, calls } = makeDeps({ rawLock: String(GUARD_PID), proc: null, writeError })
  assert.throws(() => acquireGuardLock(deps), (error) => error === writeError)
  assert.deepEqual(calls.exits, [])
  assert.deepEqual(calls.writes, [String(CURRENT_PID)])
})

console.log(`\n通过 ${passed} 项，失败 ${failed} 项`)
if (failed > 0) process.exitCode = 1
