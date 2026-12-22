// node --test scripts/test-voice-review-gates.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveVoiceReviewGates, voiceCpsFromMetrics } from '../src/voice-review-gates.js';

const AUTO = { reviewMode: 'auto', asrCoverage: 'auto' };

test('voiceCpsFromMetrics：缺失/非正返回 null', () => {
  for (const m of [undefined, null, {}, { chars: 0, speech: 1 }, { chars: 1, speech: 0 }, { chars: -1, speech: 2 }, { chars: 'x', speech: 2 }]) {
    assert.equal(voiceCpsFromMetrics(m), null);
  }
  assert.equal(voiceCpsFromMetrics({ chars: '10', speech: '2.5' }), 4);
});

test('默认音色 auto 语速未知：升级深度复核并留下可见降级说明', () => {
  for (const metrics of [undefined, {}, { chars: 0, speech: 0 }, { chars: 12, speech: 0 }]) {
    const g = resolveVoiceReviewGates({ reviewed: { metrics }, isDefaultVoice: true, forceDeep: false, cfg: AUTO });
    assert.equal(g.speedUnknown, true);
    assert.equal(g.normalSpeed, false);
    assert.equal(g.deepCheck, true);
    assert.equal(g.runAsr, true);
    assert.equal(g.degradedToDeep, true);
    assert.match(g.degradedNote, /语速未知/);
    assert.match(g.degradedNote, /深度复核/);
    assert.equal(g.deepSkip, null);
    assert.equal(g.asrSkip, null);
    assert.ok(!String(g.deepSkip).includes('语速正常') && !String(g.asrSkip).includes('语速正常'));
  }
});

test('默认音色 auto 语速正常：保持原有轻检与跳过语义', () => {
  const g = resolveVoiceReviewGates({ reviewed: { metrics: { chars: 20, speech: 5 } }, isDefaultVoice: true, forceDeep: false, cfg: AUTO });
  assert.equal(g.cps, 4);
  assert.equal(g.normalSpeed, true);
  assert.equal(g.deepCheck, false);
  assert.equal(g.runAsr, false);
  assert.equal(g.degradedToDeep, false);
  assert.equal(g.deepSkip, '默认嗓子且语速正常（reviewMode=auto）');
  assert.equal(g.asrSkip, '语速正常 4.0 字/秒');
});

test('默认音色：已知语速异常仍触发深度复核/回读，不标未知降级', () => {
  const fast = resolveVoiceReviewGates({ reviewed: { metrics: { chars: 70, speech: 5 } }, isDefaultVoice: true, cfg: AUTO });
  assert.equal(fast.deepCheck, true);
  assert.equal(fast.runAsr, true);
  assert.equal(fast.degradedToDeep, false);
  const slow = resolveVoiceReviewGates({ reviewed: { metrics: { chars: 4, speech: 5 } }, isDefaultVoice: true, cfg: AUTO });
  assert.equal(slow.deepCheck, true);
  assert.equal(slow.runAsr, true);
  assert.equal(slow.degradedToDeep, false);
});

test('显式关闭 asrCoverage=false 保留原语义：语速未知也不跑回读，且不误报正常', () => {
  const g = resolveVoiceReviewGates({ reviewed: { metrics: {} }, isDefaultVoice: true, cfg: { reviewMode: 'auto', asrCoverage: false } });
  assert.equal(g.asrMode, 'off');
  assert.equal(g.runAsr, false);
  assert.equal(g.asrSkip, '未开启');
  assert.ok(!g.asrSkip.includes('语速正常'));
  assert.equal(g.degradedToDeep, true);
  assert.match(g.degradedNote, /语速未知/);
});

test('显式关闭 reviewMode=off 保留原语义：不为未知语速追加升级', () => {
  const g = resolveVoiceReviewGates({ reviewed: { metrics: {} }, isDefaultVoice: true, forceDeep: false, cfg: { reviewMode: 'off', asrCoverage: 'auto' } });
  assert.equal(g.deepCheck, false);
  assert.equal(g.runAsr, false);
  assert.equal(g.degradedToDeep, false);
  assert.match(g.deepSkip, /显式关闭/);
  assert.match(g.asrSkip, /语速未知/);
  assert.ok(!g.asrSkip.includes('语速正常'));
});

test('reviewMode=full / forceDeep 语义不变', () => {
  const full = resolveVoiceReviewGates({ reviewed: { metrics: {} }, isDefaultVoice: true, cfg: { reviewMode: 'full' } });
  assert.equal(full.deepCheck, true);
  assert.equal(full.runAsr, true);
  assert.equal(full.degradedToDeep, false);
  const forced = resolveVoiceReviewGates({ reviewed: { metrics: {} }, isDefaultVoice: true, forceDeep: true, cfg: AUTO });
  assert.equal(forced.deepCheck, true);
  assert.match(forced.degradedNote, /语速未知/);
});

test('非默认音色：始终深度复核/回读，不标默认音色降级', () => {
  const g = resolveVoiceReviewGates({ reviewed: { metrics: {} }, isDefaultVoice: false, cfg: AUTO });
  assert.equal(g.deepCheck, true);
  assert.equal(g.runAsr, true);
  assert.equal(g.degradedToDeep, false);
});
