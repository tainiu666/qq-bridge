import test from 'node:test';
import assert from 'node:assert/strict';
import { createEmotionReplay } from '../src/emotion-replay.js';

const key = 'group:900';
const person = key + '::801';
const row = (episodes, id = 'M2') => ({
  key,
  messageId: id,
  view: { id: 7, kind: 'incoming', at: 1800000000000 },
  checkpoint: {
    state: { convs: {}, users: { [person]: { userId: '801', convKey: key, episodes } } },
    input: { convKey: key, userId: '801', atMs: 1800000000000, text: '后续消息' }
  }
});

test('invalidate 在关联缺失时识别多来源限制引用', () => {
  const cases = [
    { blockedBy: { 'ep-1': { by: ['M1', 'M2'], prev: 'pending' } }, items: [{ id: 'ep-1', messageId: 'M2', status: 'blocked', type: 'exam' }] },
    { muted: ['exam'], mutedBy: { exam: ['M1', 'M2'] }, items: [] },
    { noFollow: true, noFollowBy: ['M1', 'M2'], items: [] }
  ];
  for (const episodes of cases) {
    const replay = createEmotionReplay();
    replay.restore([row(episodes)]);
    assert.equal(replay.invalidate(key, 'M1'), true);
    const kept = replay.snapshot()[0];
    assert.equal(kept.checkpoint, null);
    assert.equal(kept.view.invalidated, true);
  }
  const clean = createEmotionReplay();
  clean.restore([row({ items: [{ id: 'ep-1', messageId: 'M2', status: 'pending', type: 'exam' }] })]);
  assert.equal(clean.invalidate(key, 'M1'), false);
  assert.ok(clean.snapshot()[0].checkpoint);
});
