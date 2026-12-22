import test from 'node:test';
import assert from 'node:assert/strict';
import { decideExpression } from '../src/emotion/expression.js';

const T0 = Date.UTC(2026, 0, 10, 12, 0, 0);
const TASK = '正事照常做，别让情绪影响任务。';

test('主人高记仇：疏离/冷淡时不再输出亲近、sweet 指令', () => {
  for (const grudge of [5, 6, 8]) {
    const e = decideExpression({ at: T0, owner: true, grudge, affinity: 0 });
    assert.ok(['疏离', '冷淡'].includes(e.attitude), 'attitude=' + e.attitude);
    assert.equal(e.replyStyle, '简短克制');
    assert.equal(e.voiceProfile, 'daily');
    assert.doesNotMatch(e.prompt, /语气软一点|亲近|语气甜一点|暧昧/);
    assert.match(e.prompt, /主人/);
    assert.match(e.prompt, /保持距离/);
    assert.ok(e.prompt.includes(TASK));
    assert.ok(e.prompt.length > 0 && e.prompt.length <= 80);
    assert.ok(!/[A-Za-z]/.test(e.prompt));
  }
});

test('主人低记仇/高好感仍保留偏爱与 sweet', () => {
  const e = decideExpression({ at: T0, owner: true, grudge: 1, affinity: 25 });
  assert.equal(e.attitude, '偏爱');
  assert.equal(e.voiceProfile, 'sweet');
  assert.match(e.prompt, /是主人，语气软一点、亲近一点。/);
  assert.doesNotMatch(e.prompt, /保持距离/);
});

test('主人高记仇且心情本不错时，仍被记仇压住不轻快', () => {
  const e = decideExpression({
    at: T0, owner: true, grudge: 6, affinity: 0,
    snapshot: { mood: { joy: 0.9, anger: 0.1, hurt: 0.1, shy: 0.1, lust: 0.1, tired: 0.1, bored: 0.1, smug: 0.1 } }
  });
  assert.ok(['疏离', '冷淡'].includes(e.attitude));
  assert.equal(e.voiceProfile, 'daily');
  assert.doesNotMatch(e.prompt, /心情不错|语气轻快/);
  assert.match(e.prompt, /保持距离/);
});
