// 情绪 v3 · 情景记忆（episodes）v32 升级离线合成测试
// 运行：node --test scripts/test-emotion-32-episodes.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  EPISODE_MAX_ITEMS,
  EPISODE_STATUSES,
  FIXED_SUMMARIES,
  normalizeEpisodes,
  evolveEpisodes,
  recallEpisodes,
  editEpisode,
  setEpisodeStatus
} from '../src/emotion/episodes.js';

const T0 = 1766200000000;
const MIN = 60000;
const HOUR = 3600000;
const DAY = 86400000;

function assertStatus(it, status) {
  assert.ok(EPISODE_STATUSES.includes(it.status));
  if (status !== undefined) assert.equal(it.status, status);
}

test('否定、转述、第三方、假设不误记；真实负面事件仍记录', () => {
  assert.equal(evolveEpisodes(null, { text: '我没有难过', at: T0, messageId: 'n1' }).items.length, 0);
  assert.equal(evolveEpisodes(null, { text: '我没答应你下次一起吃饭', at: T0, messageId: 'n2' }).items.length, 0);
  assert.equal(evolveEpisodes(null, { text: '我没帮你搞定', at: T0, messageId: 'n3' }).items.length, 0);
  assert.equal(evolveEpisodes(null, { text: '我没有失约', at: T0, messageId: 'n4' }).items.length, 0);
  const sad = evolveEpisodes(null, { text: '说好的又没来，好失望', at: T0, messageId: 'n5' });
  assert.equal(sad.items.length, 1);
  assert.equal(sad.items[0].type, 'disappoint');
  assert.equal(evolveEpisodes(null, { text: '他说明天要考试了', at: T0, messageId: 'r1' }).items.length, 0);
  assert.equal(evolveEpisodes(null, { text: '朋友明天面试', at: T0, messageId: 'r2' }).items.length, 0);
  assert.equal(evolveEpisodes(null, { text: '听说你明天比赛', at: T0, messageId: 'r3' }).items.length, 0);
  assert.equal(evolveEpisodes(null, { text: '如果明天考试我就完了', at: T0, messageId: 'h1' }).items.length, 0);
  assert.equal(evolveEpisodes(null, { text: '假如我答应你', at: T0, messageId: 'h2' }).items.length, 0);
  assert.equal(evolveEpisodes(null, { text: '要是你唱得真好听', at: T0, messageId: 'h3' }).items.length, 0);
  const real = evolveEpisodes(null, { text: '明天要考试了', at: T0, messageId: 're1' });
  assert.equal(real.items.length, 1);
  assert.equal(real.items[0].type, 'exam');
});

test('明确拒绝某话题长期阻止，明确同意后恢复', () => {
  let s = evolveEpisodes(null, { text: '明天要考试了', at: T0, messageId: 'm1' });
  const examId = s.items[0].id;
  assert.equal(s.items[0].status, 'pending');
  assert.ok(recallEpisodes(s, { text: '', at: T0 + MIN, proactive: true }).includes('考试'));
  s = evolveEpisodes(s, { text: '别再问我考试的事了', at: T0 + 2 * MIN, messageId: 'm2' });
  const blocked = s.items.find((it) => it.id === examId);
  assert.equal(blocked.status, 'blocked');
  assert.equal(recallEpisodes(s, { text: '考试', at: T0 + 3 * MIN, proactive: true }).includes('考试'), false);
  const again = evolveEpisodes(s, { text: '明天又要考试了', at: T0 + 4 * MIN, messageId: 'm3' });
  assert.equal(again.items.filter((it) => it.type === 'exam').length, 1);
  s = evolveEpisodes(s, { text: '好吧，可以问考试的事了', at: T0 + 5 * MIN, messageId: 'm4' });
  const restored = s.items.find((it) => it.id === examId);
  assert.equal(restored.status, 'pending');
  assert.ok(recallEpisodes(s, { text: '', at: T0 + 6 * MIN, proactive: true }).includes('考试'));
  let fresh = evolveEpisodes(null, { text: '不要再问我面试和比赛的事了', at: T0, messageId: 'm5' });
  const marked = fresh.items.filter((it) => it.status === 'blocked');
  assert.ok(marked.length >= 1);
  assert.ok(marked.every((it) => it.type === 'interview' || it.type === 'competition'));
  const after = evolveEpisodes(fresh, { text: '可以问面试了', at: T0 + MIN, messageId: 'm6' });
  assert.equal(after.items.some((it) => it.type === 'interview' && it.status === 'blocked'), false);
  assert.equal(after.items.some((it) => it.type === 'competition' && it.status === 'blocked'), true);
});

test('已有考试结束/考过等关联关闭，不再追问', () => {
  let s = evolveEpisodes(null, { text: '明天期末考试，好紧张', at: T0, messageId: 'e1' });
  const id = s.items[0].id;
  assert.equal(s.items[0].status, 'pending');
  s = evolveEpisodes(s, { text: '考完了，终于解放了', at: T0 + HOUR, messageId: 'e2' });
  const closed = s.items.find((it) => it.id === id);
  assert.equal(closed.type, 'exam');
  assert.equal(closed.status, 'completed');
  assert.equal(closed.resolved, true);
  assert.equal(closed.summary, '考试已经结束了');
  const closedCue = recallEpisodes(s, { text: '', at: T0 + 2 * HOUR, proactive: true });
  assert.equal(closedCue.includes('【主动关心】'), false);
  assert.equal(closedCue.includes('考试相关的近况'), false);
  const none = evolveEpisodes(null, { text: '我考过了', at: T0, messageId: 'e3' });
  assert.equal(none.items.some((it) => it.type === 'exam' && it.status === 'pending'), false);
  const notYet = evolveEpisodes(null, { text: '考试还没结束', at: T0, messageId: 'e4' });
  assert.equal(notYet.items.some((it) => it.type === 'exam'), true);
});

test('扩展面试、康复、比赛、创作、唱歌反馈及固定摘要', () => {
  let s = evolveEpisodes(null, { text: '明天有个面试好紧张', at: T0, messageId: 'i1' });
  assert.equal(s.items[0].type, 'interview');
  assertStatus(s.items[0], 'pending');
  assert.ok(FIXED_SUMMARIES.interview.includes(s.items[0].summary));
  assert.ok(recallEpisodes(s, { text: '', at: T0 + MIN, proactive: true }).includes('面试'));
  s = evolveEpisodes(s, { text: '面试结束了', at: T0 + HOUR, messageId: 'i2' });
  assert.equal(s.items.find((it) => it.type === 'interview').status, 'completed');
  const closedCue = recallEpisodes(s, { text: '', at: T0 + 2 * HOUR, proactive: true });
  assert.equal(closedCue.includes('【主动关心】'), false);
  assert.equal(closedCue.includes('面试准备'), false);

  s = evolveEpisodes(null, { text: '最近在做康复训练', at: T0, messageId: 'q1' });
  assert.equal(s.items[0].type, 'rehab');
  assertStatus(s.items[0], 'pending');
  assert.ok(FIXED_SUMMARIES.rehab.includes(s.items[0].summary));
  assert.ok(recallEpisodes(s, { text: '', at: T0 + MIN, proactive: true }).includes('康复'));
  s = evolveEpisodes(s, { text: '康复了', at: T0 + DAY, messageId: 'q2' });
  assert.equal(s.items.find((it) => it.type === 'rehab').status, 'completed');

  s = evolveEpisodes(null, { text: '下周有比赛', at: T0, messageId: 'c1' });
  assert.equal(s.items[0].type, 'competition');
  assertStatus(s.items[0], 'pending');
  assert.ok(recallEpisodes(s, { text: '', at: T0 + MIN, proactive: true }).includes('比赛'));
  s = evolveEpisodes(s, { text: '比赛结束了', at: T0 + HOUR, messageId: 'c2' });
  assert.equal(s.items.find((it) => it.type === 'competition').status, 'completed');

  s = evolveEpisodes(null, { text: '我在准备创作', at: T0, messageId: 'w1' });
  assert.equal(s.items[0].type, 'creation');
  assertStatus(s.items[0], 'pending');
  assert.ok(recallEpisodes(s, { text: '', at: T0 + MIN, proactive: true }).includes('创作'));
  s = evolveEpisodes(s, { text: '你看我画的画怎么样', at: T0 + HOUR, messageId: 'w2' });
  const fb = s.items.filter((it) => it.type === 'creation').pop();
  assert.equal(fb.status, 'completed');
  assert.equal(fb.summary, '认真看了她的创作并给了反馈');
  assert.ok(FIXED_SUMMARIES.creation.includes(fb.summary));

  s = evolveEpisodes(null, { text: '你唱得真好听', at: T0, messageId: 'g1' });
  assert.equal(s.items[0].type, 'singing');
  assertStatus(s.items[0], 'completed');
  assert.equal(s.items[0].summary, '认真听了她唱歌并给了反馈');
  assert.ok(FIXED_SUMMARIES.singing.includes(s.items[0].summary));
  const singTopic = evolveEpisodes(null, { text: '我明天要去唱歌', at: T0 + HOUR, messageId: 'g2' });
  assert.equal(singTopic.items[0].type, 'singing');
  assertStatus(singTopic.items[0], 'pending');
  assert.ok(recallEpisodes(singTopic, { text: '', at: T0 + 2 * HOUR, proactive: true }).includes('唱歌'));
  const negFeedback = evolveEpisodes(null, { text: '你唱得不好听', at: T0, messageId: 'g3' });
  assert.equal(negFeedback.items.some((it) => it.summary === '认真听了她唱歌并给了反馈'), false);
});

test('旧状态兼容 status 推断与 JSON 往返', () => {
  const raw = {
    items: [
      { type: 'help', summary: '难过的时候认真安慰过她', at: T0, resolved: true, importance: 0.7 },
      { type: 'promise', summary: '约定了一件事', at: T0 + MIN, resolved: false, importance: 0.6 },
      { type: 'exam', summary: '聊到了考试的事', at: T0 + 2 * MIN, resolved: true, importance: 0.7 },
      { type: 'disappoint', summary: '期待落空，有点失望', at: T0 + 3 * MIN, status: 'blocked', importance: 0.6 }
    ],
    updatedAt: T0 + 4 * MIN,
    seq: 9,
    lastFollowedAt: 0
  };
  const s = normalizeEpisodes(raw, T0 + 5 * MIN);
  const help = s.items.find((it) => it.type === 'help');
  const promise = s.items.filter((it) => it.type === 'promise' && it.status !== 'blocked')[0];
  const exam = s.items.find((it) => it.type === 'exam');
  const blocked = s.items.find((it) => it.status === 'blocked');
  assert.equal(help.status, 'completed');
  assert.equal(promise.status, 'pending');
  assert.equal(exam.status, 'pending');
  assert.ok(blocked);
  const round = normalizeEpisodes(JSON.parse(JSON.stringify(s)), T0 + 6 * MIN);
  assert.equal(round.items.find((it) => it.status === 'blocked').status, 'blocked');
  assert.equal(round.items.find((it) => it.type === 'help').status, 'completed');
});

test('setEpisodeStatus 手动维护状态、锁定保护与召回过滤', () => {
  let s = evolveEpisodes(null, { text: '我答应你下次一起吃饭', at: T0, messageId: 'p1' });
  const id = s.items[0].id;
  const before = JSON.stringify(s);
  s = setEpisodeStatus(s, id, 'completed', T0 + MIN);
  assert.equal(JSON.stringify(JSON.parse(before)).includes('completed'), false);
  const done = s.items.find((it) => it.id === id);
  assert.equal(done.status, 'completed');
  assert.equal(done.resolved, true);
  assert.equal(done.summary, '约定的事兑现了');
  s = setEpisodeStatus(s, id, 'pending', T0 + 2 * MIN);
  const pending = s.items.find((it) => it.id === id);
  assert.equal(pending.status, 'pending');
  assert.equal(pending.resolved, false);
  assert.equal(pending.summary, '约定了一件事');
  s = setEpisodeStatus(s, id, 'blocked', T0 + 3 * MIN);
  assert.equal(s.items.find((it) => it.id === id).status, 'blocked');
  assert.equal(recallEpisodes(s, { text: '约定 下次', at: T0 + 4 * MIN, proactive: true }), '');
  s = setEpisodeStatus(s, id, 'cancelled', T0 + 5 * MIN);
  assert.equal(s.items.find((it) => it.id === id).status, 'cancelled');
  assert.equal(recallEpisodes(s, { text: '约定', at: T0 + 6 * MIN, proactive: false }), '');
  s = setEpisodeStatus(s, id, 'pending', T0 + 7 * MIN);
  s = editEpisode(s, { action: 'edit', id, locked: true }, T0 + 8 * MIN);
  assert.throws(() => setEpisodeStatus(s, id, 'completed', T0 + 9 * MIN));
  assert.throws(() => setEpisodeStatus(s, id, 'bogus', T0 + 9 * MIN));
  assert.throws(() => setEpisodeStatus(s, 'missing', 'completed', T0 + 9 * MIN));
  assert.throws(() => setEpisodeStatus(null, id, 'completed', T0 + 9 * MIN));
  const unlocked = editEpisode(s, { action: 'edit', id, locked: false }, T0 + 10 * MIN);
  const completed = setEpisodeStatus(unlocked, id, 'completed', T0 + 11 * MIN);
  assert.equal(completed.items.find((it) => it.id === id).status, 'completed');
  assert.ok(completed.items.every((it) => EPISODE_STATUSES.includes(it.status)));
});

test('锁定条目不被自动关闭或拒绝修改', () => {
  let s = evolveEpisodes(null, { text: '明天考试', at: T0, messageId: 'l1' });
  const id = s.items[0].id;
  s = editEpisode(s, { action: 'edit', id, locked: true }, T0 + MIN);
  const closed = evolveEpisodes(s, { text: '考完了', at: T0 + 2 * MIN, messageId: 'l2' });
  assert.equal(closed.items.find((it) => it.id === id).status, 'pending');
  const refused = evolveEpisodes(closed, { text: '别再问我考试的事了', at: T0 + 3 * MIN, messageId: 'l3' });
  assert.equal(refused.items.find((it) => it.id === id).locked, true);
  assert.equal(refused.items.find((it) => it.id === id).status, 'pending');
  assert.equal(recallEpisodes(refused, { text: '', at: T0 + 4 * MIN, proactive: true }).includes('考试'), false);
  const unlocked = editEpisode(refused, { action: 'edit', id, locked: false }, T0 + 5 * MIN);
  const after = evolveEpisodes(unlocked, { text: '可以问考试了', at: T0 + 6 * MIN, messageId: 'l4' });
  assert.equal(after.items.find((it) => it.id === id).status, 'pending');
});

test('硬上限 24：手工满额新增抛错，自动演进不抛错且不超限', () => {
  let s = null;
  for (let i = 0; i < EPISODE_MAX_ITEMS; i += 1) {
    s = editEpisode(s, { action: 'add', summary: '手工条目' + i, locked: true }, T0 + i * MIN);
  }
  assert.equal(s.items.length, EPISODE_MAX_ITEMS);
  assert.throws(() => editEpisode(s, { action: 'add', summary: '第 25 条' }, T0 + 30 * MIN));
  let evolved;
  assert.doesNotThrow(() => { evolved = evolveEpisodes(s, { text: '明天要考试了', at: T0 + 31 * MIN, messageId: 'f1' }); });
  assert.equal(evolved.items.length, EPISODE_MAX_ITEMS);
  assert.equal(evolved.items.some((it) => it.type === 'exam'), false);
  const many = [];
  for (let i = 0; i < EPISODE_MAX_ITEMS + 6; i += 1) {
    many.push({ id: 'hard-' + i, type: 'exam', summary: '聊到了考试的事', at: T0 + i * 12 * HOUR, importance: 0.5, resolved: false, locked: true, status: 'pending' });
  }
  const capped = normalizeEpisodes({ items: many, updatedAt: T0 + DAY, seq: 1, lastFollowedAt: 0 }, T0 + DAY);
  assert.equal(capped.items.length, EPISODE_MAX_ITEMS);
  let withFree;
  withFree = editEpisode(null, { action: 'add', summary: '普通条目' }, T0);
  for (let i = 1; i < EPISODE_MAX_ITEMS; i += 1) withFree = editEpisode(withFree, { action: 'add', summary: '普通条目' + i }, T0 + i * MIN);
  let ok;
  assert.doesNotThrow(() => { ok = evolveEpisodes(withFree, { text: '明天要考试了', at: T0 + DAY, messageId: 'f2' }); });
  assert.equal(ok.items.length, EPISODE_MAX_ITEMS);
});

test('自动演进异常输入不抛出，且不修改旧状态', () => {
  const s = evolveEpisodes(null, { text: '我回来了', at: T0, messageId: 'x1' });
  const snap = JSON.stringify(s);
  assert.doesNotThrow(() => evolveEpisodes(s, null));
  assert.doesNotThrow(() => evolveEpisodes('bad', { text: 123, at: 'nope', events: 'bad', messageId: {} }));
  assert.doesNotThrow(() => evolveEpisodes(null, { text: 'x'.repeat(5000), at: T0, messageId: 'x2' }));
  assert.equal(JSON.stringify(s), snap);
});
