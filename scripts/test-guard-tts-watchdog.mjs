// TTS 看门狗纯决策模块直测（scripts/test-guard-tts-watchdog.mjs）。
// 约束：只 import ../src/guard-tts-watchdog.js；不 import/执行 guard.mjs 入口，
// 不读写真实心跳/租约/配置文件，不查询或结束真实进程，不启动计时器；全部是合成输入。
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  TTS_DEFAULT_BOOT_WAIT_MS,
  TTS_DEFAULT_IDLE_MS,
  TTS_DEFAULT_SING_LEASE_TTL_MS,
  TTS_NO_HEART_MS,
  parseTtsLastUse,
  ttsWatchdogDecision,
  ttsWatchdogReapReason
} from '../src/guard-tts-watchdog.js'

const NOW = 1700000000000
const MIN = 60000
const decide = (extra = {}) => ttsWatchdogDecision({ now: NOW, listening: true, verified: true, ...extra })

test('常量：默认空闲 2 分钟、无心跳宽限 15 分钟、租约默认窗口', () => {
  assert.equal(TTS_NO_HEART_MS, 15 * MIN)
  assert.equal(TTS_DEFAULT_IDLE_MS, 2 * MIN)
  assert.equal(TTS_DEFAULT_BOOT_WAIT_MS, 90000)
  assert.equal(TTS_DEFAULT_SING_LEASE_TTL_MS, 15 * MIN)
})

test('心跳解析：旧格式数字、新格式 { at }、BOM 与数字字符串', () => {
  assert.equal(parseTtsLastUse('1700000000000'), 1700000000000)
  assert.equal(parseTtsLastUse('{"at":1700000000000,"reason":"use"}'), 1700000000000)
  assert.equal(parseTtsLastUse('\uFEFF{"at":123}'), 123)
  assert.equal(parseTtsLastUse('\uFEFF42'), 42)
  assert.equal(parseTtsLastUse('{"at":"456"}'), 456)
  assert.equal(parseTtsLastUse('12.5'), 12.5)
  assert.equal(parseTtsLastUse('{"at":true}'), 1)
})

test('心跳解析：缺失/坏 JSON/非正数/非有限都当没有心跳', () => {
  for (const raw of [
    '{"at":}',
    '{"at":0}', '{"at":-1}', '{"at":"abc"}', '"789"', '[123]', 'true', 'false',
    '{"at":null}', '{"at":{}}', '{"at":[]}', '{"at":false}', '{"at":"-5"}'
  ]) assert.equal(parseTtsLastUse(raw), 0, 'raw=' + String(raw))
})

test('决策：端口没在听直接 idle，不开始计宽限', () => {
  assert.deepEqual(ttsWatchdogDecision(), { action: 'idle', noHeartSince: 0 })
  assert.deepEqual(decide({ listening: false, lastUseAt: NOW - 999999, noHeartSince: NOW - 999999 }), { action: 'idle', noHeartSince: 0 })
})

test('决策：空闲阈值边界（默认 2 分钟）', () => {
  assert.deepEqual(decide({ lastUseAt: NOW - (2 * MIN) - 1 }), { action: 'reap-idle', noHeartSince: 0, idle: 2 * MIN + 1 })
  assert.deepEqual(decide({ lastUseAt: NOW - 2 * MIN }), { action: 'reap-idle', noHeartSince: 0, idle: 2 * MIN })
  assert.deepEqual(decide({ lastUseAt: NOW - 2 * MIN + 1, noHeartSince: 123 }), { action: 'wait', noHeartSince: 0, idle: 2 * MIN - 1 })
})

test('决策：自定义空闲阈值生效，非法/非正 idleMs 回落默认值', () => {
  assert.equal(decide({ lastUseAt: NOW - 30000, idleMs: 300000 }).action, 'wait')
  assert.equal(decide({ lastUseAt: NOW - 300000, idleMs: 300000 }).action, 'reap-idle')
  assert.equal(decide({ lastUseAt: NOW - 300001, idleMs: 300000 }).action, 'reap-idle')
  for (const idleMs of [0, -1, 'abc', null]) {
    assert.equal(decide({ lastUseAt: NOW - 2 * MIN, idleMs }).action, 'reap-idle', 'idleMs=' + String(idleMs))
    assert.equal(decide({ lastUseAt: NOW - 2 * MIN + 1, idleMs }).action, 'wait', 'idleMs=' + String(idleMs))
  }
})

test('决策：没有心跳先 count，宽限期内 grace，到点 reap-no-heart', () => {
  assert.deepEqual(decide({ lastUseAt: 0 }), { action: 'count', noHeartSince: NOW })
  assert.deepEqual(decide({ lastUseAt: 0, noHeartSince: NOW - TTS_NO_HEART_MS + 1 }), { action: 'grace', noHeartSince: NOW - TTS_NO_HEART_MS + 1 })
  assert.deepEqual(decide({ lastUseAt: 0, noHeartSince: NOW - TTS_NO_HEART_MS }), { action: 'reap-no-heart', noHeartSince: 0, waited: TTS_NO_HEART_MS })
  assert.deepEqual(decide({ lastUseAt: 0, noHeartSince: NOW - TTS_NO_HEART_MS - 1 }), { action: 'reap-no-heart', noHeartSince: 0, waited: TTS_NO_HEART_MS + 1 })
})

test('决策：自定义宽限阈值生效，非正 graceMs 回落 15 分钟', () => {
  assert.equal(decide({ lastUseAt: 0, noHeartSince: NOW - 60000, graceMs: 60000 }).action, 'reap-no-heart')
  assert.equal(decide({ lastUseAt: 0, noHeartSince: NOW - 59999, graceMs: 60000 }).action, 'grace')
  for (const graceMs of [0, -1, 'abc', null]) {
    assert.equal(decide({ lastUseAt: 0, noHeartSince: NOW - TTS_NO_HEART_MS, graceMs }).action, 'reap-no-heart', 'graceMs=' + String(graceMs))
    assert.equal(decide({ lastUseAt: 0, noHeartSince: NOW - TTS_NO_HEART_MS + 1, graceMs }).action, 'grace', 'graceMs=' + String(graceMs))
  }
})

test('决策：无效 lastUseAt 按没有心跳处理，数字字符串照常换算', () => {
  for (const lastUseAt of [0, -1000, NaN, 'abc', null, Infinity]) {
    assert.equal(decide({ lastUseAt }).action, 'count', 'lastUseAt=' + String(lastUseAt))
    assert.equal(decide({ lastUseAt, noHeartSince: NOW - 1000 }).action, 'grace', 'lastUseAt=' + String(lastUseAt))
  }
  assert.deepEqual(decide({ lastUseAt: String(NOW - 2 * MIN) }), { action: 'reap-idle', noHeartSince: 0, idle: 2 * MIN })
})

test('决策：verified=false 时该回收就报 reap-blocked，但 wait/idle 不受影响', () => {
  assert.deepEqual(decide({ verified: false, lastUseAt: NOW - 2 * MIN }), { action: 'reap-blocked', noHeartSince: 0, idle: 2 * MIN })
  assert.deepEqual(decide({ verified: false, lastUseAt: NOW - 1000 }), { action: 'wait', noHeartSince: 0, idle: 1000 })
  assert.deepEqual(decide({ verified: false, lastUseAt: 0, noHeartSince: NOW - TTS_NO_HEART_MS }), { action: 'reap-blocked', noHeartSince: 0, waited: TTS_NO_HEART_MS })
  assert.deepEqual(decide({ verified: false, lastUseAt: 0, noHeartSince: NOW - 1000 }), { action: 'grace', noHeartSince: NOW - 1000 })
  assert.deepEqual(decide({ verified: false, listening: false }), { action: 'idle', noHeartSince: 0 })
})

test('租约：启动中的 TTS 租约优先于监听/idle，且覆盖空闲回收', () => {
  const lease = { holder: 'tts', note: 'starting', at: NOW - 12000 }
  for (const listening of [false, true]) {
    assert.deepEqual(decide({ listening, lease, lastUseAt: NOW - 999999 }), { action: 'tts-starting', noHeartSince: 0 })
  }
  assert.equal(decide({ lease: { ...lease, at: NOW } }).action, 'tts-starting')
  assert.equal(decide({ lease: { ...lease, at: NOW - TTS_DEFAULT_BOOT_WAIT_MS + 1 }, lastUseAt: NOW - 999999 }).action, 'tts-starting')
})

test('租约：启动窗口过点/时间无效/非 starting 不再拦住回收', () => {
  for (const at of [NOW - TTS_DEFAULT_BOOT_WAIT_MS, NOW + 1, 0, undefined, 'abc']) {
    const lease = { holder: 'tts', note: 'starting', at }
    assert.equal(decide({ lease, lastUseAt: NOW - 2 * MIN }).action, 'reap-idle', 'at=' + String(at))
  }
  assert.equal(decide({ lease: { holder: 'tts', note: 'woke', at: NOW }, lastUseAt: NOW - 2 * MIN }).action, 'reap-idle')
  assert.equal(decide({ lease: { holder: 'sing', note: 'starting', at: NOW }, lastUseAt: NOW - 2 * MIN }).action, 'sing-busy')
})

test('租约：活跃 sing 一律 sing-busy，保留传入的 noHeartSince', () => {
  const lease = { holder: 'sing', note: 'singSong', at: NOW - 1000 }
  assert.deepEqual(decide({ lease, lastUseAt: NOW - 999999 }), { action: 'sing-busy', noHeartSince: 0 })
  assert.deepEqual(decide({ lease, lastUseAt: NOW - 999999, noHeartSince: 123456 }), { action: 'sing-busy', noHeartSince: 123456 })
  assert.deepEqual(decide({ lease, lastUseAt: 0, noHeartSince: 0 }), { action: 'sing-busy', noHeartSince: 0 })
})

test('租约：sing 边界（TTL 15 分钟）与无效时间', () => {
  assert.equal(decide({ lease: { holder: 'sing', at: NOW - TTS_DEFAULT_SING_LEASE_TTL_MS + 1 }, lastUseAt: NOW - 2 * MIN }).action, 'sing-busy')
  assert.equal(decide({ lease: { holder: 'sing', at: NOW - TTS_DEFAULT_SING_LEASE_TTL_MS }, lastUseAt: NOW - 2 * MIN }).action, 'reap-idle')
  for (const at of [undefined, 0, -1, 'abc', NaN]) {
    assert.equal(decide({ lease: { holder: 'sing', at }, lastUseAt: NOW - 2 * MIN }).action, 'reap-idle', 'at=' + String(at))
  }
})

test('租约：端口没在听时先判 idle（sing 租约留给上层清理逻辑）', () => {
  const lease = { holder: 'sing', at: NOW }
  assert.deepEqual(decide({ listening: false, lease, lastUseAt: NOW - 999999 }), { action: 'idle', noHeartSince: 0 })
})

test('注入：租约判定由调用方提供，收到 (lease, now)，可覆盖默认窗口', () => {
  const lease = { holder: 'tts', note: 'starting', at: NOW - 200000 }
  const seen = []
  const customStart = (value, now) => { seen.push(['start', value, now]); return true }
  assert.deepEqual(decide({ lease, isStartingTtsLease: customStart }), { action: 'tts-starting', noHeartSince: 0 })
  assert.deepEqual(seen, [['start', lease, NOW]])
  const singSeen = []
  const customSing = (value, now) => { singSeen.push([value, now]); return true }
  assert.deepEqual(decide({ lease: { holder: 'sing', at: NOW }, noHeartSince: 7, isStartingTtsLease: () => false, isActiveSingLease: customSing }), { action: 'sing-busy', noHeartSince: 7 })
  assert.equal(singSeen.length, 1)
  assert.equal(singSeen[0][0].holder, 'sing')
  assert.equal(singSeen[0][1], NOW)
})

test('注入：非函数判定回落默认纯判定', () => {
  const lease = { holder: 'tts', note: 'starting', at: NOW - 1000 }
  assert.equal(decide({ lease, isStartingTtsLease: null, isActiveSingLease: 'x' }).action, 'tts-starting')
})

test('纯函数：不修改入参、无跨调用状态', () => {
  const options = { now: NOW, listening: true, verified: true, lastUseAt: 0 }
  const snapshot = { ...options }
  assert.deepEqual(ttsWatchdogDecision(options), { action: 'count', noHeartSince: NOW })
  assert.deepEqual(options, snapshot)
  assert.deepEqual(ttsWatchdogDecision(options), { action: 'count', noHeartSince: NOW })
  const lease = { holder: 'tts', note: 'starting', at: NOW - 1000 }
  const leaseSnapshot = { ...lease }
  assert.equal(decide({ lease }).action, 'tts-starting')
  assert.deepEqual(lease, leaseSnapshot)
})

test('回收原因：空闲取整到分钟，无心跳走兜底文案', () => {
  assert.equal(ttsWatchdogReapReason({ action: 'reap-idle', idle: 7 * MIN }), '空闲 7 分钟')
  assert.equal(ttsWatchdogReapReason({ action: 'reap-idle', idle: 90000 }), '空闲 2 分钟')
  assert.equal(ttsWatchdogReapReason({ action: 'reap-idle' }), '空闲 0 分钟')
  assert.equal(ttsWatchdogReapReason({ action: 'reap-no-heart' }), '无心跳超时')
})
