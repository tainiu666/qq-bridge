// 情绪 v3 · 情景记忆（episodes）离线合成测试
// 运行：node --test scripts/test-emotion-31-episodes.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  EPISODE_MAX_ITEMS,
  EPISODE_MAX_SUMMARY_CHARS,
  EPISODE_TTL_DAYS,
  EPISODE_FOLLOWUP_COOLDOWN_MS,
  EPISODE_RETURN_GAP_MS,
  FIXED_SUMMARIES,
  normalizeEpisodes,
  evolveEpisodes,
  recallEpisodes,
  markFollowed,
  forgetEpisode,
  editEpisode
} from '../src/emotion/episodes.js';

const T0 = 1766200000000;
const MIN = 60000;
const HOUR = 3600000;
const DAY = 86400000;
const ITEM_KEYS = ['at', 'id', 'importance', 'locked', 'messageId', 'pinned', 'resolved', 'status', 'summary', 'type'];

function assertItemShape(it) {
  assert.deepEqual(Object.keys(it).sort(), ITEM_KEYS);
  assert.equal(typeof it.id, 'string');
  assert.ok(it.id.length > 0);
  assert.equal(typeof it.summary, 'string');
}

test('normalizeEpisodes 空输入给干净默认结构', () => {
  const s = normalizeEpisodes(null, T0);
  assert.deepEqual(s, { items: [], updatedAt: T0, seq: 1, lastFollowedAt: 0 });
});

test('evolveEpisodes 识别安慰，只存固定摘要，不落原文，同 messageId 幂等', () => {
  const text = '别难过了，天塌下来我陪着你，有我在呢';
  const s = evolveEpisodes(null, { text, at: T0, messageId: 'm1', empathy: 0.8, targeted: true });
  assert.equal(s.items.length, 1);
  const it = s.items[0];
  assertItemShape(it);
  assert.equal(it.type, 'help');
  assert.equal(it.summary, '难过的时候认真安慰过她');
  assert.equal(it.at, T0);
  assert.equal(it.messageId, 'm1');
  assert.equal(it.resolved, true);
  assert.equal(it.pinned, false);
  assert.equal(it.locked, false);
  assert.ok(it.importance > 0 && it.importance <= 1);
  assert.ok(FIXED_SUMMARIES.help.includes(it.summary));
  assert.equal(JSON.stringify(s).includes('天塌下来'), false);
  assert.equal(JSON.stringify(s).includes(text), false);
  const again = evolveEpisodes(s, { text, at: T0 + MIN, messageId: 'm1', empathy: 0.8 });
  assert.deepEqual(again, s);
});

test('evolveEpisodes 吃 applied events（{id,w}）：w=0 忽略、非 targeted 只吃环境类', () => {
  const zero = evolveEpisodes(null, { text: '嗯', at: T0, messageId: 'e0', events: [{ id: 'thanks', w: 0 }, { id: 'hug', w: 0 }] });
  assert.equal(zero.items.length, 0);
  const nonTargeted = evolveEpisodes(null, { text: '嗯', at: T0, messageId: 'e1', targeted: false, events: [{ id: 'hug', w: 1.5 }] });
  assert.equal(nonTargeted.items.length, 0);
  const ambient = evolveEpisodes(null, { text: '嗯', at: T0, messageId: 'e2', targeted: false, events: [{ id: 'late_night', w: 1 }] });
  assert.equal(ambient.items.length, 1);
  assert.equal(ambient.items[0].type, 'shared');
  assert.equal(ambient.items[0].summary, '深夜还陪着聊着');
  const hug = evolveEpisodes(null, { text: '嗯', at: T0, messageId: 'e3', events: [{ id: 'hug', w: 1.5 }] });
  assert.equal(hug.items[0].type, 'shared');
  assert.equal(hug.items[0].summary, '有过亲近的拥抱贴贴');
  const thanks = evolveEpisodes(null, { text: '嗯', at: T0, messageId: 'e4', events: [{ id: 'thanks', w: 1 }] });
  assert.equal(thanks.items[0].type, 'help');
  assert.equal(thanks.items[0].summary, '帮了对方，被认真道了谢');
});

test('约定承诺与兑现：同一条未兑现约定被兑现后标记 resolved 且不重复建条', () => {
  let s = evolveEpisodes(null, { text: '我答应你，下次带你去看海', at: T0, messageId: 'p1' });
  assert.equal(s.items.length, 1);
  assert.equal(s.items[0].type, 'promise');
  assert.equal(s.items[0].summary, '约定了一件事');
  assert.equal(s.items[0].resolved, false);
  const id = s.items[0].id;
  s = evolveEpisodes(s, { text: '我做到了，说好的看海兑现了', at: T0 + HOUR, messageId: 'p2' });
  assert.equal(s.items.length, 1);
  assert.equal(s.items[0].id, id);
  assert.equal(s.items[0].resolved, true);
  assert.equal(s.items[0].summary, '约定的事兑现了');
  assert.ok(s.items[0].importance >= 0.8);
  assert.equal(s.items[0].at, T0 + HOUR);
  const retry = evolveEpisodes(s, { text: '我做到了，说好的看海兑现了', at: T0 + 2 * HOUR, messageId: 'p2' });
  assert.deepEqual(retry, s);
  const noPrior = evolveEpisodes(null, { text: '说到做到，如约而至', at: T0, messageId: 'p3' });
  assert.equal(noPrior.items.length, 1);
  assert.equal(noPrior.items[0].resolved, true);
  assert.equal(noPrior.items[0].summary, '约定的事兑现了');
});

test('期待失望与道歉翻篇', () => {
  let s = evolveEpisodes(null, { text: '说好的又没来，好失望', at: T0, messageId: 'd1' });
  assert.equal(s.items.length, 1);
  assert.equal(s.items[0].type, 'disappoint');
  assert.equal(s.items[0].summary, '期待落空，有点失望');
  assert.equal(s.items[0].resolved, false);
  s = evolveEpisodes(s, { text: '对不起', at: T0 + MIN, messageId: 'd2', events: [{ id: 'apology', w: 1 }] });
  assert.equal(s.items.length, 1);
  assert.equal(s.items[0].type, 'disappoint');
  assert.equal(s.items[0].resolved, true);
});

test('考试、共同经历、回归（文本与 lastAt 间隔）', () => {
  const exam = evolveEpisodes(null, { text: '明天要期末考试了，好紧张', at: T0, messageId: 'x1' });
  assert.equal(exam.items.length, 1);
  assert.equal(exam.items[0].type, 'exam');
  assert.equal(exam.items[0].summary, '聊到了考试的事');
  const shared = evolveEpisodes(null, { text: '今天一起开黑打游戏吧', at: T0, messageId: 'x2' });
  assert.equal(shared.items[0].type, 'shared');
  assert.equal(shared.items[0].summary, '一起开开心心聊过');
  const ret = evolveEpisodes(null, { text: '我回来了', at: T0, messageId: 'x3' });
  assert.equal(ret.items[0].type, 'return');
  assert.equal(ret.items[0].summary, '隔了一阵又回来了');
  const gap = evolveEpisodes(null, { text: '晚安', at: T0, lastAt: T0 - EPISODE_RETURN_GAP_MS - 1, messageId: 'x4' });
  assert.equal(gap.items[0].type, 'return');
  const noGap = evolveEpisodes(null, { text: '晚安', at: T0, lastAt: T0 - 2 * DAY, messageId: 'x5' });
  assert.equal(noGap.items.length, 0);
});

test('normalizeEpisodes：TTL 过期、pinned/locked 豁免、窗内合并、非法摘要回退固定值、不改 raw', () => {
  const now = T0 + 200 * DAY;
  const old = now - (EPISODE_TTL_DAYS + 5) * DAY;
  const raw = {
    items: [
      { type: 'exam', summary: '聊到了考试的事', at: old, messageId: 'old', importance: 0.7, resolved: true },
      { type: 'exam', summary: '聊到了考试的事', at: old, messageId: 'oldpin', importance: 0.7, resolved: true, pinned: true },
      { type: 'help', summary: '难过的时候认真安慰过她', at: old, messageId: 'oldlock', importance: 0.7, resolved: true, locked: true },
      { type: 'shared', summary: '深夜还陪着聊着', at: now - 10 * DAY, messageId: '', importance: 0.5, resolved: true },
      { type: 'shared', summary: '深夜还陪着聊着', at: now - 10 * DAY + 2 * HOUR, messageId: '', importance: 0.8, resolved: true },
      { type: 'exam', summary: '偷偷塞进来的原文', at: now - DAY, messageId: 'm', importance: 0.7 }
    ],
    updatedAt: now - DAY,
    seq: 5,
    lastFollowedAt: 0
  };
  const before = JSON.stringify(raw);
  const s = normalizeEpisodes(raw, now);
  assert.equal(JSON.stringify(raw), before);
  assert.equal(s.updatedAt, now);
  assert.equal(s.seq, 5);
  assert.equal(s.items.length, 4);
  assert.equal(s.items.some((it) => it.messageId === 'old'), false);
  const pin = s.items.find((it) => it.messageId === 'oldpin');
  assert.ok(pin && pin.pinned === true);
  const lock = s.items.find((it) => it.messageId === 'oldlock');
  assert.ok(lock && lock.locked === true);
  const shared = s.items.filter((it) => it.type === 'shared');
  assert.equal(shared.length, 1);
  assert.equal(shared[0].importance, 0.8);
  assert.equal(shared[0].at, now - 10 * DAY + 2 * HOUR);
  const exam = s.items.find((it) => it.messageId === 'm');
  assert.equal(exam.summary, '聊到了考试的事');
  assert.equal(JSON.stringify(s).includes('偷偷塞进来的原文'), false);
  for (const it of s.items) assertItemShape(it);
});

test('normalizeEpisodes：超过容量淘汰低优先非锁定条目，pinned/locked 保留', () => {
  const now = T0 + 200 * DAY;
  const items = [];
  for (let i = 0; i < EPISODE_MAX_ITEMS + 6; i += 1) {
    items.push({ type: 'shared', summary: '深夜还陪着聊着', at: now - (i + 1) * 12 * HOUR, messageId: 'c' + i, importance: 0.4 + (i % 5) * 0.05, resolved: true });
  }
  items.push({ type: 'exam', summary: '聊到了考试的事', at: now - 120 * DAY, messageId: 'pin', importance: 0.1, resolved: true, pinned: true });
  items.push({ type: 'return', summary: '隔了一阵又回来了', at: now - 120 * DAY, messageId: 'lock', importance: 0.1, resolved: true, locked: true });
  const s = normalizeEpisodes({ items, updatedAt: now, seq: 1, lastFollowedAt: 0 }, now);
  assert.equal(s.items.length, EPISODE_MAX_ITEMS);
  assert.ok(s.items.some((it) => it.messageId === 'pin'));
  assert.ok(s.items.some((it) => it.messageId === 'lock'));
  const ids = new Set(s.items.map((it) => it.id));
  assert.equal(ids.size, s.items.length);
});

test('evolveEpisodes 同摘要窗内重复触发会合并而不是无限堆积，且不修改旧 state', () => {
  const a = evolveEpisodes(null, { text: '今晚一起开黑吧', at: T0, messageId: 's1' });
  const snap = JSON.stringify(a);
  const b = evolveEpisodes(a, { text: '明天再一起玩', at: T0 + HOUR, messageId: 's2' });
  const c = evolveEpisodes(b, { text: '周末一起看电影', at: T0 + 2 * HOUR, messageId: 's3' });
  assert.equal(JSON.stringify(a), snap);
  assert.equal(a.items.length, 1);
  assert.equal(b.items.length, 1);
  assert.equal(c.items.length, 1);
  assert.equal(c.items[0].at, T0 + 2 * HOUR);
});

test('recallEpisodes：按文本召回相关条目，无关文本返回空串；主动关心与冷却', () => {
  const s = evolveEpisodes(null, { text: '明天要考试了', at: T0, messageId: 'm1' });
  const cue = recallEpisodes(s, { text: '考试好紧张', at: T0 + MIN, proactive: false });
  assert.equal(typeof cue, 'string');
  assert.ok(cue.includes('【经历提示】'));
  assert.ok(cue.includes('聊到了考试的事'));
  assert.equal(recallEpisodes(s, { text: '今天天气不错', at: T0 + MIN, proactive: false }), '');
  const care = recallEpisodes(s, { text: '', at: T0 + MIN, proactive: true });
  assert.ok(care.includes('【主动关心】'));
  assert.ok(care.includes('考试'));
  const followed = markFollowed(s, T0 + MIN);
  assert.equal(followed.lastFollowedAt, T0 + MIN);
  assert.equal(s.lastFollowedAt, 0);
  const during = recallEpisodes(followed, { text: '考试', at: T0 + MIN + HOUR, proactive: true });
  assert.ok(!during.includes('【主动关心】'));
  assert.ok(during.includes('【经历提示】'));
  const after = recallEpisodes(followed, { text: '', at: T0 + MIN + EPISODE_FOLLOWUP_COOLDOWN_MS + 1, proactive: true });
  assert.ok(after.includes('【主动关心】'));
  assert.equal(recallEpisodes(null, { text: '考试', at: T0 }), '');
});

test('recallEpisodes：未兑现约定带「还没兑现」并触发主动关心', () => {
  const s = evolveEpisodes(null, { text: '我答应你下次带你去', at: T0, messageId: 'p1' });
  const cue = recallEpisodes(s, { text: '约定还算数吗', at: T0 + MIN, proactive: true });
  assert.ok(cue.includes('约定了一件事'));
  assert.ok(cue.includes('还没兑现'));
  assert.ok(cue.includes('【主动关心】'));
  assert.ok(cue.includes('约定'));
});

test('手工内容永不进入 recall 提示（add 与手工改摘要两种路径）', () => {
  let s = evolveEpisodes(null, { text: '明天考试', at: T0, messageId: 'm1' });
  s = editEpisode(s, { action: 'add', summary: '手工秘密：考试前提醒带准考证', pinned: true }, T0 + MIN);
  const manual = s.items.find((it) => it.type === 'manual');
  assert.ok(manual);
  assert.equal(manual.summary, '手工秘密：考试前提醒带准考证');
  assert.equal(manual.pinned, true);
  assert.equal(manual.locked, false);
  assert.equal(manual.messageId, '');
  const cue = recallEpisodes(s, { text: '考试 准考证 手工秘密', at: T0 + 2 * MIN, proactive: false });
  assert.ok(cue.includes('聊到了考试的事'));
  assert.equal(cue.includes('准考证'), false);
  assert.equal(cue.includes('手工秘密'), false);
  const onlyManual = editEpisode(null, { action: 'add', summary: '只属于手工的内容' }, T0);
  assert.equal(recallEpisodes(onlyManual, { text: '手工 内容', at: T0 + MIN, proactive: true }), '');
  let e = evolveEpisodes(null, { text: '明天考试', at: T0, messageId: 'm2' });
  const examId = e.items[0].id;
  e = editEpisode(e, { action: 'edit', id: examId, summary: '我自己改写的考试提醒' }, T0 + MIN);
  assert.equal(e.items[0].type, 'manual');
  assert.equal(e.items[0].summary, '我自己改写的考试提醒');
  const after = recallEpisodes(e, { text: '考试', at: T0 + 2 * MIN, proactive: false });
  assert.equal(after, '');
});

test('forgetEpisode：按 messageId 撤回，locked 条目受保护', () => {
  let s = evolveEpisodes(null, { text: '明天考试', at: T0, messageId: 'm1' });
  const id = s.items[0].id;
  assert.equal(forgetEpisode(s, 'm1').items.length, 0);
  assert.equal(forgetEpisode(s, 'other').items.length, 1);
  assert.equal(forgetEpisode(s, '').items.length, 1);
  const locked = editEpisode(s, { action: 'edit', id, locked: true }, T0 + MIN);
  assert.equal(forgetEpisode(locked, 'm1').items.length, 1);
  assert.equal(s.items.length, 1);
});

test('editEpisode：add/edit/delete 正常路径与非法输入抛错、锁定保护、解锁', () => {
  const base = evolveEpisodes(null, { text: '我回来了', at: T0, messageId: 'm1' });
  const snap = JSON.stringify(base);
  const added = editEpisode(base, { action: 'add', summary: '  周末一起去吃火锅  ', pinned: true }, T0 + MIN);
  assert.equal(JSON.stringify(base), snap);
  assert.equal(added.items.length, 2);
  const manual = added.items.find((it) => it.type === 'manual');
  assertItemShape(manual);
  assert.equal(manual.summary, '周末一起去吃火锅');
  const locked = editEpisode(added, { action: 'edit', id: manual.id, locked: true }, T0 + 2 * MIN);
  assert.equal(locked.items.find((it) => it.id === manual.id).locked, true);
  assert.throws(() => editEpisode(locked, { action: 'edit', id: manual.id, summary: '改一下' }, T0 + 3 * MIN));
  assert.throws(() => editEpisode(locked, { action: 'edit', id: manual.id, pinned: false }, T0 + 3 * MIN));
  assert.throws(() => editEpisode(locked, { action: 'edit', id: manual.id, locked: true }, T0 + 3 * MIN));
  assert.throws(() => editEpisode(locked, { action: 'edit', id: manual.id, summary: '改一下', locked: false }, T0 + 3 * MIN));
  assert.throws(() => editEpisode(locked, { action: 'delete', id: manual.id }, T0 + 3 * MIN));
  const unlocked = editEpisode(locked, { action: 'edit', id: manual.id, locked: false }, T0 + 3 * MIN);
  assert.equal(unlocked.items.find((it) => it.id === manual.id).locked, false);
  const edited = editEpisode(unlocked, { action: 'edit', id: manual.id, summary: '改成新手工内容', pinned: false }, T0 + 4 * MIN);
  const editedItem = edited.items.find((it) => it.id === manual.id);
  assert.equal(editedItem.summary, '改成新手工内容');
  assert.equal(editedItem.pinned, false);
  const deleted = editEpisode(edited, { action: 'delete', id: manual.id }, T0 + 5 * MIN);
  assert.equal(deleted.items.length, 1);
  assert.equal(deleted.items.some((it) => it.id === manual.id), false);
  assert.throws(() => editEpisode(base, { action: 'nope' }, T0));
  assert.throws(() => editEpisode(base, {}, T0));
  assert.throws(() => editEpisode(base, { action: 'add' }, T0));
  assert.throws(() => editEpisode(base, { action: 'add', summary: '' }, T0));
  assert.throws(() => editEpisode(base, { action: 'add', summary: '   ' }, T0));
  assert.throws(() => editEpisode(base, { action: 'add', summary: 123 }, T0));
  assert.throws(() => editEpisode(base, { action: 'add', summary: 'x'.repeat(EPISODE_MAX_SUMMARY_CHARS + 1) }, T0));
  assert.throws(() => editEpisode(base, { action: 'add', summary: 'ok', pinned: 'yes' }, T0));
  assert.throws(() => editEpisode(base, { action: 'add', summary: 'ok', locked: 1 }, T0));
  assert.throws(() => editEpisode(base, { action: 'edit', summary: '缺 id' }, T0));
  assert.throws(() => editEpisode(base, { action: 'edit', id: 'not-exist', summary: '找不到' }, T0));
  assert.throws(() => editEpisode(base, { action: 'edit', id: base.items[0].id }, T0));
  assert.throws(() => editEpisode(base, { action: 'edit', id: base.items[0].id, summary: '' }, T0));
  assert.throws(() => editEpisode(base, { action: 'delete', id: 'not-exist' }, T0));
  const addedWithId = editEpisode(base, { action: 'add', id: 'mine-1', summary: '带 id 的手工条目' }, T0);
  assert.ok(addedWithId.items.some((it) => it.id === 'mine-1'));
  assert.throws(() => editEpisode(addedWithId, { action: 'add', id: 'mine-1', summary: '重复 id' }, T0));
});

test('evolveEpisodes 不修改传入 state，返回结构稳定', () => {
  const s = evolveEpisodes(null, { text: '我回来了', at: T0, messageId: 'm0' });
  const snap = JSON.stringify(s);
  const next = evolveEpisodes(s, { text: '我答应你下次一起吃饭', at: T0 + MIN, messageId: 'm1', empathy: 0.9, affinity: 80 });
  assert.equal(JSON.stringify(s), snap);
  assert.deepEqual(Object.keys(next).sort(), ['items', 'lastFollowedAt', 'seq', 'updatedAt']);
  assert.equal(next.items.length, 2);
  assert.equal(next.items[1].type, 'promise');
  assert.ok(next.items[1].importance > 0 && next.items[1].importance <= 1);
});
