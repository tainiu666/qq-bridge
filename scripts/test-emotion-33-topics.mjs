// 情绪 v3 · 话题拒绝/同意作用域与全局 noFollow 边界 离线回归（v33）
// 运行：node --test scripts/test-emotion-33-topics.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  EPISODE_MAX_ITEMS,
  normalizeEpisodes,
  evolveEpisodes,
  updateTopicBoundary,
  recallEpisodes,
  editEpisode
} from '../src/emotion/episodes.js';

const T0 = 1766200000000;
const MIN = 60000;
const HOUR = 3600000;
const DAY = 86400000;

function blockedTypes(s) {
  return s.items.filter((it) => it.status === 'blocked').map((it) => it.type);
}

test('话题拒绝后再问天气、请求提问、反问都不能解除；只有同话题明确同意才恢复', () => {
  let s = evolveEpisodes(null, { text: '明天要考试了', at: T0, messageId: 't1' });
  const examId = s.items[0].id;
  s = evolveEpisodes(s, { text: '别再问我考试的事了', at: T0 + MIN, messageId: 't2' });
  assert.equal(s.items.find((it) => it.id === examId).status, 'blocked');
  const snap = JSON.stringify(s);
  for (const [i, text] of ['可以问问天气了', '我可以问你问题吗', '谁说可以问了', '谁说可以问考试了', '可以问天气吗'].entries()) {
    const next = evolveEpisodes(s, { text, at: T0 + (i + 2) * MIN, messageId: 'w' + i });
    assert.equal(next.items.find((it) => it.id === examId).status, 'blocked', '不应因「' + text + '」解除');
    assert.equal(blockedTypes(next).includes('exam'), true);
  }
  assert.equal(JSON.stringify(s), snap);
  const otherTopic = evolveEpisodes(s, { text: '可以问面试了', at: T0 + 10 * MIN, messageId: 't3' });
  assert.equal(otherTopic.items.find((it) => it.id === examId).status, 'blocked');
  const restored = evolveEpisodes(s, { text: '好吧，可以问考试了', at: T0 + 11 * MIN, messageId: 't4' });
  assert.equal(restored.items.find((it) => it.id === examId).status, 'pending');
  assert.ok(recallEpisodes(restored, { text: '', at: T0 + 12 * MIN, proactive: true }).includes('考试'));
});

test('拒绝按分句话题作用域生效，不误伤其他话题', () => {
  let s = evolveEpisodes(null, { text: '明天要考试了', at: T0, messageId: 's1' });
  s = evolveEpisodes(s, { text: '还要去面试', at: T0 + 1000, messageId: 's1b' });
  const examId = s.items.find((it) => it.type === 'exam').id;
  const interviewId = s.items.find((it) => it.type === 'interview').id;
  s = evolveEpisodes(s, { text: '考试的事别再问了，天气可以聊', at: T0 + MIN, messageId: 's2' });
  assert.equal(s.items.find((it) => it.id === examId).status, 'blocked');
  assert.equal(s.items.find((it) => it.id === interviewId).status, 'pending');
  assert.equal(s.noFollow === true, false);
  const both = evolveEpisodes(null, { text: '不要再问我考试和面试的事了', at: T0, messageId: 's3' });
  assert.ok(blockedTypes(both).includes('exam'));
  assert.ok(blockedTypes(both).includes('interview'));
  const onlyInterview = evolveEpisodes(both, { text: '可以问面试了', at: T0 + MIN, messageId: 's4' });
  assert.equal(blockedTypes(onlyInterview).includes('exam'), true);
  assert.equal(blockedTypes(onlyInterview).includes('interview'), false);
});

test('全局拒绝持久化 noFollow 并阻止主动提示，明确允许主动关心才解除', () => {
  let s = evolveEpisodes(null, { text: '明天要考试了', at: T0, messageId: 'g1' });
  const examId = s.items[0].id;
  s = evolveEpisodes(s, { text: '别再关心我了', at: T0 + MIN, messageId: 'g2' });
  assert.equal(s.noFollow, true);
  assert.equal(s.items.find((it) => it.id === examId).status, 'pending');
  assert.equal(recallEpisodes(s, { text: '', at: T0 + 2 * MIN, proactive: true }).includes('【主动关心】'), false);
  assert.ok(recallEpisodes(s, { text: '考试', at: T0 + 2 * MIN, proactive: false }).includes('【经历提示】'));
  const again = evolveEpisodes(null, { text: '请不要再问我任何事了', at: T0, messageId: 'g3' });
  assert.equal(again.noFollow, true);
  assert.equal(recallEpisodes(again, { text: '', at: T0 + MIN, proactive: true }).includes('【主动关心】'), false);
  const topicOnly = evolveEpisodes(s, { text: '可以问考试了', at: T0 + 3 * MIN, messageId: 'g4' });
  assert.equal(topicOnly.noFollow, true);
  const rhetorical = evolveEpisodes(s, { text: '谁说可以关心我了', at: T0 + 4 * MIN, messageId: 'g5' });
  assert.equal(rhetorical.noFollow, true);
  const resumed = evolveEpisodes(s, { text: '你可以继续关心我了', at: T0 + 5 * MIN, messageId: 'g6' });
  assert.equal(resumed.noFollow, false);
  assert.ok(recallEpisodes(resumed, { text: '', at: T0 + 6 * MIN, proactive: true }).includes('【主动关心】'));
  const round = normalizeEpisodes(JSON.parse(JSON.stringify(s)), T0 + 7 * MIN);
  assert.equal(round.noFollow, true);
  assert.equal(recallEpisodes(round, { text: '', at: T0 + 8 * MIN, proactive: true }).includes('【主动关心】'), false);
});

test('全局拒绝保留锁定条目与满额 muted 话题拒绝', () => {
  let s = evolveEpisodes(null, { text: '明天考试', at: T0, messageId: 'l1' });
  const id = s.items[0].id;
  s = editEpisode(s, { action: 'edit', id, locked: true }, T0 + MIN);
  const refused = evolveEpisodes(s, { text: '别再关心我了', at: T0 + 2 * MIN, messageId: 'l2' });
  assert.equal(refused.noFollow, true);
  assert.equal(refused.items.find((it) => it.id === id).locked, true);
  assert.equal(refused.items.find((it) => it.id === id).status, 'pending');
  const topicRefused = evolveEpisodes(s, { text: '别再问我考试的事了', at: T0 + 2 * MIN, messageId: 'l3' });
  assert.equal(topicRefused.items.find((it) => it.id === id).locked, true);
  assert.equal(topicRefused.items.find((it) => it.id === id).status, 'pending');
  assert.equal(recallEpisodes(topicRefused, { text: '', at: T0 + 3 * MIN, proactive: true }).includes('考试'), false);
  assert.equal(topicRefused.noFollow === true, false);

  let full = null;
  for (let i = 0; i < EPISODE_MAX_ITEMS; i += 1) {
    full = editEpisode(full, { action: 'add', summary: '锁定条目' + i, locked: true }, T0 + i * MIN);
  }
  const muted = evolveEpisodes(full, { text: '别再问我考试的事了', at: T0 + 30 * MIN, messageId: 'f1' });
  assert.equal(muted.items.length, EPISODE_MAX_ITEMS);
  assert.deepEqual(muted.muted, ['exam']);
  const unmuted = evolveEpisodes(muted, { text: '可以问考试了', at: T0 + 31 * MIN, messageId: 'f2' });
  assert.equal(unmuted.muted === undefined || unmuted.muted.length === 0, true);
  assert.equal(unmuted.items.length, EPISODE_MAX_ITEMS);
  assert.ok(unmuted.items.every((it) => it.locked));
});

test('updateTopicBoundary 只处理拒绝/同意，其他内容原样返回，可用于无@跟进或重复道歉', () => {
  assert.equal(typeof updateTopicBoundary, 'function');
  let s = evolveEpisodes(null, { text: '明天要考试了', at: T0, messageId: 'u1' });
  const examId = s.items[0].id;
  const snap = JSON.stringify(s);
  for (const text of ['明天又要考试了', '对不起，真的对不起', '考完了', '我回来了', '别再关心我了']) {
    const skip = updateTopicBoundary(s, { text, at: T0 + MIN, targeted: false, messageId: 'skip' });
    if (text === '别再关心我了') { assert.equal(skip.noFollow, true); continue; }
    assert.equal(JSON.stringify(skip), snap, '非边界内容应原样返回：' + text);
  }
  const blocked = updateTopicBoundary(s, { text: '别再问我考试的事了', at: T0 + 2 * MIN, targeted: false, messageId: 'u2' });
  assert.equal(blocked.items.find((it) => it.id === examId).status, 'blocked');
  assert.equal(blocked.items.filter((it) => it.type === 'exam').length, 1);
  const weather = updateTopicBoundary(blocked, { text: '可以问问天气了', at: T0 + 3 * MIN, targeted: false, messageId: 'u3' });
  assert.equal(weather.items.find((it) => it.id === examId).status, 'blocked');
  const ask = updateTopicBoundary(blocked, { text: '我可以问你问题吗', at: T0 + 3 * MIN, targeted: false, messageId: 'u4' });
  assert.equal(ask.items.find((it) => it.id === examId).status, 'blocked');
  const restored = updateTopicBoundary(blocked, { text: '可以问考试了', at: T0 + 4 * MIN, targeted: false, messageId: 'u5' });
  assert.equal(restored.items.find((it) => it.id === examId).status, 'pending');
  const noFollow = updateTopicBoundary(s, { text: '请不要再问我任何事了', at: T0 + 5 * MIN, targeted: false, messageId: 'u6' });
  assert.equal(noFollow.noFollow, true);
  const allowed = updateTopicBoundary(noFollow, { text: '允许你继续关心我', at: T0 + 6 * MIN, targeted: false, messageId: 'u7' });
  assert.equal(allowed.noFollow, false);
  assert.ok(recallEpisodes(allowed, { text: '', at: T0 + 7 * MIN, proactive: true }).includes('【主动关心】'));
  const back = updateTopicBoundary(noFollow, { text: '可以问考试了', at: T0 + 6 * MIN, targeted: false, messageId: 'u8' });
  assert.equal(back.noFollow, true);
  assert.equal(JSON.stringify(updateTopicBoundary(s, null)), snap);
  assert.doesNotThrow(() => updateTopicBoundary(s, { text: 123, at: 'bad' }));
});

test('重复道歉/无@跟进不改变话题边界之外的既有演进结果', () => {
  let s = evolveEpisodes(null, { text: '说好的又没来，好失望', at: T0, messageId: 'a1' });
  const before = JSON.stringify(s);
  const after = evolveEpisodes(s, { text: '对不起', at: T0 + MIN, events: [{ id: 'apology', w: 1 }], targeted: false, messageId: 'a2' });
  assert.equal(JSON.stringify(s), before);
  assert.equal(after.items.find((it) => it.type === 'disappoint').status, 'pending');
  const boundary = updateTopicBoundary(s, { text: '对不起', at: T0 + 2 * MIN, events: [{ id: 'apology', w: 1 }], targeted: false, messageId: 'a3' });
  assert.equal(JSON.stringify(boundary), before);
});
