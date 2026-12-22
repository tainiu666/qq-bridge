// 离线回归：普通聚合窗口缺省 5 秒；显式自定义、点名 2 秒与上限策略保持不变。
// 只导入纯策略模块，不读写真实状态、配置、网络或服务。
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BATCH_FALLBACK_MS, BATCH_MAX_MS, BATCH_MIN_MS, DIRECTED_BATCH_MS,
  batchWindowMsOf, createDefaultWakeConfig, directedBatchMs, evaluateWakeTrigger, slideBatchDelayMs
} from '../src/group-wake.js';

test('聚合窗口缺省统一为 5 秒并保留上下界夹取', () => {
  assert.equal(BATCH_FALLBACK_MS, 5000);
  assert.deepEqual([BATCH_MIN_MS, BATCH_MAX_MS], [1000, 3600000]);
  assert.equal(batchWindowMsOf({}), 5000);
  assert.equal(batchWindowMsOf(), 5000);
  assert.equal(batchWindowMsOf({ batchWindowMs: 0 }), 5000);
  assert.equal(batchWindowMsOf({}), 5000, '缺省查询走 5 秒常量');
  assert.deepEqual([batchWindowMsOf({ batchWindowMs: 10 }), batchWindowMsOf({ batchWindowMs: 99_999_999 })], [1000, 3600000]);
});

test('显式自定义窗口保持原样', () => {
  assert.equal(batchWindowMsOf({ batchWindowMs: 12000 }), 12000);
  assert.equal(batchWindowMsOf({ batchWindowMs: 8000 }), 8000);
  assert.equal(batchWindowMsOf({}, 9000), 9000, '显式 fallback 参数仍生效');
  assert.equal(batchWindowMsOf({ batchWindowMs: 5000 }, 9000), 5000, '配置值优先于 fallback');
});

test('默认唤醒配置构造缺省为 5 秒，显式值与下界不受影响', () => {
  assert.equal(createDefaultWakeConfig({}, { now: 0, random: () => 0 }).batchWindowMs, 5000);
  assert.equal(createDefaultWakeConfig({ batchWindowMs: 7000 }, { now: 0, random: () => 0 }).batchWindowMs, 7000);
  assert.equal(createDefaultWakeConfig({ batchWindowMs: 10 }, { now: 0, random: () => 0 }).batchWindowMs, 1000);
});

test('点名 2 秒策略不变', () => {
  assert.equal(DIRECTED_BATCH_MS, 2000);
  assert.deepEqual([directedBatchMs(5000, true), directedBatchMs(1500, true), directedBatchMs(5000, false)], [2000, 1500, 5000]);
  assert.equal(directedBatchMs(12000, true), 2000);
});

test('滑动窗口封顶公式不变（5 秒基础 -> 15 秒封顶；显式 8 秒 -> 20 秒封顶）', () => {
  assert.deepEqual(slideBatchDelayMs({ baseMs: 5000, initialMs: 5000 }), { extends: 1, capMs: 15000, delayMs: 7000 });
  assert.deepEqual(slideBatchDelayMs({ baseMs: 8000, initialMs: 8000 }), { extends: 1, capMs: 20000, delayMs: 10000 });
  assert.deepEqual(slideBatchDelayMs({ baseMs: 5000, initialMs: 5000, extends: 9 }), { extends: 10, capMs: 15000, delayMs: 15000 });
  assert.deepEqual(slideBatchDelayMs({ baseMs: 5000, initialMs: 5000, elapsedMs: 14000 }), { extends: 1, capMs: 15000, delayMs: 1000 });
  assert.equal(slideBatchDelayMs({ baseMs: 5000, initialMs: 5000, elapsedMs: 30000 }).delayMs, 1);
  assert.deepEqual(slideBatchDelayMs({}), { extends: 1, capMs: 15000, delayMs: 7000 }, '缺省基础窗口同样为 5 秒');
});

test('全开时定向优先于 anyMessage，普通兜底在定向之后、关键词之前', () => {
  const atEvent = { self_id: 10002, user_id: 123, message: [{ type: 'at', data: { qq: '10002' } }] };
  const allOn = {
    atMention: true, nameMention: true, keywords: ['猫'], question: true,
    speakerIds: ['789'], anyMessage: true, probability: 1
  };
  assert.equal(evaluateWakeTrigger({ triggers: allOn, event: atEvent, plainText: '猫', random: () => 0 }), 'atMention');
  assert.equal(evaluateWakeTrigger({ triggers: allOn, quoteTargetIsSelf: true, plainText: '猫', random: () => 0 }), 'atMention');
  assert.equal(evaluateWakeTrigger({ triggers: allOn, address: 'name', plainText: '猫', random: () => 0 }), 'nameMention');
  assert.equal(evaluateWakeTrigger({ triggers: { ...allOn, atMention: false, nameMention: false }, plainText: '猫', random: () => 0 }), 'anyMessage');
  assert.equal(evaluateWakeTrigger({ triggers: { ...allOn, atMention: false, nameMention: false }, quoteTargetIsSelf: true, plainText: '猫', random: () => 0 }), 'anyMessage');
  assert.equal(evaluateWakeTrigger({ triggers: allOn, address: 'declined', event: atEvent, quoteTargetIsSelf: true, random: () => 0 }), null);
  assert.equal(evaluateWakeTrigger({ triggers: allOn, address: 'other', event: atEvent, plainText: '猫', random: () => 0 }), 'anyMessage');
  assert.equal(evaluateWakeTrigger({ triggers: allOn, address: 'discussion', quoteTargetIsSelf: true, plainText: '猫', random: () => 0 }), 'anyMessage');
  assert.equal(evaluateWakeTrigger({ triggers: allOn, recentMessages: [{ previousAddress: 'other' }], quoteTargetIsSelf: true, plainText: '猫', random: () => 0 }), 'anyMessage');
  assert.equal(evaluateWakeTrigger({
    triggers: { ...allOn, anyMessage: false, keywords: [], question: false, probability: 0 },
    address: 'other', quoteTargetIsSelf: true
  }), null);
});