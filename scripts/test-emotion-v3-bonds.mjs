// 情绪 v3 · 群友关系账（src/emotion/bonds.js）离线合成测试
// 运行：node --test scripts/test-emotion-v3-bonds.mjs（在 job 目录下）
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BOND_BASELINE,
  BOND_KEYS,
  BOND_MAX_MEMORIES,
  BOND_HALF_LIFE_DAYS,
  BOND_MEMORY_TTL_DAYS,
  BOND_MEMORY_TYPES,
  BOND_DESCRIBE_MEMORY_LIMIT,
  normalizeBond,
  evolveBond,
  forgetBond,
  describeBond,
  default as bondsDefault
} from '../src/emotion/bonds.js';
import { observe, emptyEmotionStore, appraise } from '../src/emotion.js';

const T0 = Date.UTC(2026, 0, 10, 4, 0, 0);
const MIN = 60000;
const DAY = 86400000;
const ev = (id, w = 1) => ({ id, label: id, weight: w, w, detail: '' });

function approx(actual, expected, eps = 0.01, msg = '') {
  assert.ok(Math.abs(actual - expected) <= eps, `${msg} expected ~${expected}, got ${actual}`);
}

test('normalizeBond: 空值/脏值给出基线与 0..100 夹取，只保留约定字段', () => {
  const a = normalizeBond(null, T0);
  assert.deepEqual(a, { ...BOND_BASELINE, updatedAt: T0, memories: [] });
  assert.deepEqual(Object.keys(a).sort(), ['comfort', 'disappointment', 'familiarity', 'intimacy', 'memories', 'respect', 'trust', 'updatedAt']);
  assert.deepEqual(Object.keys(normalizeBond(undefined, T0)), Object.keys(a));

  const b = normalizeBond({
    trust: 999, familiarity: -20, intimacy: 'bad', respect: 150, comfort: -50, disappointment: 100.126,
    updatedAt: T0, convKey: 'group:1', userId: 'u1', extra: true, memories: 'nope'
  }, T0);
  assert.equal(b.trust, 100);
  assert.equal(b.familiarity, 0);
  assert.equal(b.intimacy, BOND_BASELINE.intimacy);
  assert.equal(b.respect, 100);
  assert.equal(b.comfort, 0);
  assert.equal(b.disappointment, 100);
  assert.equal(b.convKey, undefined);
  assert.equal(b.userId, undefined);
  assert.equal(b.extra, undefined);
  assert.deepEqual(b.memories, []);
  assert.equal(b.updatedAt, T0);
});

test('normalizeBond: 按半衰期向基线衰减，且不改原对象', () => {
  const raw = {
    trust: 100, familiarity: 70, intimacy: 10, respect: 0, comfort: 90, disappointment: 100,
    updatedAt: T0, memories: []
  };
  const snapshot = JSON.stringify(raw);
  const later = T0 + 30 * DAY;
  const b = normalizeBond(raw, later);
  for (const key of BOND_KEYS) {
    const base = BOND_BASELINE[key];
    const expected = base + (raw[key] - base) * Math.pow(0.5, 30 / BOND_HALF_LIFE_DAYS[key]);
    approx(b[key], expected, 0.02, key);
    assert.ok(b[key] >= 0 && b[key] <= 100);
  }
  assert.equal(b.updatedAt, later);
  assert.equal(JSON.stringify(raw), snapshot, 'normalizeBond 不能改 raw');
  // 再过 1000 天也只会贴回基线，不会越界
  const far = normalizeBond(b, later + 1000 * DAY);
  for (const key of BOND_KEYS) approx(far[key], BOND_BASELINE[key], 0.05, key + ' far');
});

test('normalizeBond: 记忆清洗、去重、过期丢弃、截断到上限', () => {
  const raw = {
    updatedAt: T0,
    memories: [
      { type: 'gratitude', summary: ' 谢了一声  ', at: T0 - 3 * DAY, messageId: ' a ', resolved: true, importance: 0.6 },
      { type: 'bogus', summary: '假类型', at: T0, messageId: 'x', importance: 0.9 },
      { type: 'conflict', summary: '   ', at: T0, messageId: 'y', importance: 0.9 },
      { type: 'conflict', summary: '过期旧账', at: T0 - (BOND_MEMORY_TTL_DAYS + 1) * DAY, messageId: 'old', importance: 0.9 },
      { type: 'gratitude', summary: '重复消息', at: T0 - 2 * DAY, messageId: 'a', importance: 0.4 },
      { type: 'conflict', summary: '未来时间', at: T0 + 30 * DAY, messageId: 'f', importance: 2, resolved: 0 },
      { type: 'feedback', summary: 'x'.repeat(120), at: T0 - DAY, messageId: '', importance: -5 },
      null, 'string'
    ]
  };
  const b = normalizeBond(raw, T0);
  assert.equal(b.memories.length, 3);
  const [g, fb, f] = b.memories;
  assert.deepEqual(g, { type: 'gratitude', summary: '谢了一声', at: T0 - 3 * DAY, messageId: 'a', resolved: true, importance: 0.6 });
  assert.equal(fb.type, 'feedback');
  assert.equal(fb.summary.length, 48);
  assert.equal(fb.importance, 0);
  assert.equal(f.type, 'conflict');
  assert.equal(f.at, T0);
  assert.equal(f.importance, 1);
  assert.equal(f.resolved, false);
  const keys = Object.keys(g).sort();
  assert.deepEqual(keys, ['at', 'importance', 'messageId', 'resolved', 'summary', 'type']);

  const many = [];
  for (let i = 0; i < BOND_MAX_MEMORIES + 10; i += 1) {
    many.push({ type: 'shared', summary: '经历' + i, at: T0 - (BOND_MAX_MEMORIES + 10 - i) * MIN, messageId: 'm' + i, importance: 0.5 });
  }
  const capped = normalizeBond({ updatedAt: T0, memories: many }, T0);
  assert.equal(capped.memories.length, BOND_MAX_MEMORIES);
  assert.equal(capped.memories[0].messageId, 'm10');
  assert.equal(capped.memories.at(-1).messageId, 'm' + (BOND_MAX_MEMORIES + 9));
});

test('evolveBond: 纯函数，不改 previous/events，无事件时只做归一化', () => {
  const prev = Object.freeze({ ...BOND_BASELINE, updatedAt: T0, memories: Object.freeze([]) });
  const events = Object.freeze([Object.freeze(ev('praise', 1))]);
  const out = evolveBond(prev, { events, at: T0 + 1000, messageId: 'm1' });
  assert.notEqual(out, prev);
  assert.equal(out.updatedAt, T0 + 1000);
  assert.ok(out.trust > prev.trust);
  assert.ok(out.familiarity > prev.familiarity);
  assert.equal(prev.trust, BOND_BASELINE.trust, 'previous 不能被改');
  assert.equal(prev.updatedAt, T0);
  const same = evolveBond(prev, { events: [], at: T0 });
  assert.deepEqual(same, normalizeBond(prev, T0));
  const noPrev = evolveBond(undefined, { events: [], at: T0 });
  assert.deepEqual(noPrev, { ...BOND_BASELINE, updatedAt: T0, memories: [] });
});

test('evolveBond: 事件方向正确、按权重缩放、单条同 id 只算一次、范围 0..100', () => {
  const praise = evolveBond(null, { events: [ev('praise', 1)], at: T0 });
  assert.equal(praise.trust, 28.45);
  assert.equal(praise.familiarity, 18.56);
  assert.equal(praise.respect, 38.48);
  assert.equal(praise.comfort, 43.69);

  const heavy = evolveBond(null, { events: [ev('praise', 2)], at: T0 });
  assert.ok(heavy.respect > praise.respect);
  assert.equal(heavy.respect, r2(36 + 2.2 * 2 * 1.125));

  const twice = evolveBond(null, { events: [ev('praise', 1), ev('praise', 1)], at: T0 });
  assert.deepEqual(twice, praise, '同一消息里同 id 事件只算一次');

  const insult = evolveBond(null, { events: [ev('insult', 1)], at: T0, messageId: 'bad-1' });
  assert.equal(insult.trust, 24.85);
  assert.equal(insult.respect, 33.2);
  assert.equal(insult.comfort, 39.55);
  assert.equal(insult.intimacy, 6.6);
  assert.equal(insult.disappointment, 3.33);
  assert.equal(insult.memories.length, 1);
  assert.deepEqual(insult.memories[0], {
    type: 'conflict', summary: '对她说了重话', at: T0, messageId: 'bad-1', resolved: false, importance: 0.7
  });

  // 刷屏：100 条不同 messageId 的辱骂也只会被夹在 0..100，且冲突记忆受冷却不膨胀
  let spam = null;
  for (let i = 0; i < 100; i += 1) {
    spam = evolveBond(spam, { events: [ev('insult', 3)], at: T0 + i * MIN, messageId: 'spam-' + i });
    for (const key of BOND_KEYS) assert.ok(spam[key] >= 0 && spam[key] <= 100, key + ' in bounds');
  }
  assert.equal(spam.trust, 0);
  assert.equal(spam.intimacy, 0);
  assert.ok(spam.disappointment <= 100);
  assert.ok(spam.memories.length <= Math.ceil(100 * MIN / (20 * MIN)) + 1, '冲突记忆按 20 分钟冷却限频');

  // 单条消息每维增量封顶 ±12
  const capped = evolveBond({ ...BOND_BASELINE, updatedAt: T0, memories: [] }, { events: [ev('insult', 3)], at: T0 });
  assert.ok(BOND_BASELINE.trust - capped.trust <= 12.0001);
});

test('evolveBond: empathy 越高正向越受用、负向越轻', () => {
  const high = evolveBond(null, { events: [ev('praise', 1)], at: T0, empathy: 1 });
  const low = evolveBond(null, { events: [ev('praise', 1)], at: T0, empathy: 0 });
  assert.equal(high.trust, r2(28 + 0.4 * 1.5));
  assert.equal(low.trust, r2(28 + 0.4 * 0.75));
  assert.ok(high.respect > low.respect);

  const hiBad = evolveBond(null, { events: [ev('insult', 1)], at: T0, empathy: 1 });
  const loBad = evolveBond(null, { events: [ev('insult', 1)], at: T0, empathy: 0 });
  assert.equal(hiBad.disappointment, 1.9);
  assert.equal(loBad.disappointment, 4.75);
  assert.ok(hiBad.trust > loBad.trust);
  // 越界 empathy 被夹住
  assert.deepEqual(evolveBond(null, { events: [ev('praise', 1)], at: T0, empathy: 9 }), high);
});

test('evolveBond: targeted=false 时只吃环境/共享事件，不记人身冲突', () => {
  const ignored = evolveBond(null, { events: [ev('insult', 1), ev('praise', 1), ev('hug', 1), ev('thanks', 1)], at: T0, targeted: false, messageId: 'm1' });
  assert.deepEqual(ignored, { ...BOND_BASELINE, updatedAt: T0, memories: [] });

  const ambient = evolveBond(null, { events: [ev('late_night', 1), ev('insult', 1)], at: T0, targeted: false, messageId: 'm2' });
  assert.ok(ambient.comfort > BOND_BASELINE.comfort);
  assert.ok(ambient.familiarity > BOND_BASELINE.familiarity);
  assert.equal(ambient.trust, r2(28 + 0.15 * 1.125));
  assert.equal(ambient.memories.length, 1);
  assert.equal(ambient.memories[0].type, 'shared');
  assert.equal(ambient.memories[0].summary, '深夜还陪她聊着');
  assert.equal(ambient.memories[0].resolved, true);
});

test('evolveBond: 记恩记忆只存固定摘要和元数据，不存原文', () => {
  const raw = {
    id: 'thanks', label: '被道谢', weight: 1, w: 1,
    detail: 'SECRET_RAW_TOKEN_abc123',
    text: '谢谢你把我的秘密说出去',
    summary: '不该照抄的原文'
  };
  const b = evolveBond(null, { events: [raw], at: T0, messageId: 'msg-thanks-1' });
  assert.equal(b.memories.length, 1);
  const m = b.memories[0];
  assert.equal(m.type, 'gratitude');
  assert.equal(m.summary, '认真向她道了谢');
  assert.equal(m.messageId, 'msg-thanks-1');
  assert.equal(m.at, T0);
  assert.equal(m.resolved, true);
  assert.ok(m.importance > 0.35 && m.importance <= 1);
  const dump = JSON.stringify(b);
  assert.ok(!dump.includes('SECRET_RAW_TOKEN_abc123'));
  assert.ok(!dump.includes('不该照抄的原文'));
  assert.ok(!dump.includes('谢谢你把我的秘密'));
  assert.deepEqual(Object.keys(m).sort(), ['at', 'importance', 'messageId', 'resolved', 'summary', 'type']);
  // 记忆类型合法
  for (const mem of b.memories) assert.ok(BOND_MEMORY_TYPES.includes(mem.type));

  // 没有 w 时回落 weight（appraise 直接产出的对象只有 weight）
  const fromAppraise = evolveBond(null, { events: [{ id: 'thanks', weight: 1, label: '被道谢' }], at: T0, messageId: 'msg-thanks-1' });
  assert.deepEqual(fromAppraise, b);
});

test('evolveBond: 冲突→道歉翻篇→新冲突，和解记忆与已解决标记正确', () => {
  const conflict = evolveBond(null, { events: [ev('insult', 1)], at: T0, messageId: 'c1' });
  assert.equal(conflict.memories.length, 1);
  assert.equal(conflict.memories[0].resolved, false);

  // 无旧账时道歉：效果打折，不建和解记忆
  const plainSorry = evolveBond(null, { events: [ev('apology', 1)], at: T0, messageId: 's0' });
  assert.equal(plainSorry.memories.length, 0);
  assert.equal(plainSorry.trust, r2(28 + 2.0 * 1.125 * 0.7));
  assert.equal(plainSorry.disappointment, 0);

  const sorryAt = T0 + 10 * MIN;
  const reconciled = evolveBond(conflict, { events: [ev('apology', 1)], at: sorryAt, messageId: 's1' });
  assert.equal(reconciled.memories.length, 2);
  const old = reconciled.memories.find((m) => m.messageId === 'c1');
  assert.equal(old.resolved, true);
  const rec = reconciled.memories.find((m) => m.type === 'reconcile');
  assert.ok(rec);
  assert.equal(rec.summary, '对方认真道了歉，矛盾翻篇');
  assert.equal(rec.messageId, 's1');
  assert.equal(rec.resolved, true);
  assert.ok(reconciled.disappointment < conflict.disappointment);
  assert.ok(reconciled.trust > conflict.trust);
  assert.ok(reconciled.comfort > conflict.comfort);
  assert.equal(conflict.memories[0].resolved, false, '旧 bond 不被修改');

  // 和好后再次冲突：能记新账，新冲突未解决
  const again = evolveBond(reconciled, { events: [ev('insult', 1)], at: sorryAt + 30 * MIN, messageId: 'c2' });
  const fresh = again.memories.find((m) => m.messageId === 'c2');
  assert.ok(fresh);
  assert.equal(fresh.resolved, false);
  assert.equal(again.memories.filter((m) => m.type === 'conflict' && !m.resolved).length, 1);
  // 之后再把新仇也解掉
  const reconciled2 = evolveBond(again, { events: [ev('apology', 1)], at: sorryAt + 60 * MIN, messageId: 's2' });
  assert.equal(reconciled2.memories.filter((m) => m.type === 'conflict' && !m.resolved).length, 0);
});

test('evolveBond: 限频抗刷（冲突冷却/共同经历冷却/记恩冷却/单条消息幂等）', () => {
  // 冲突：20 分钟内重复辱骂不重复建条，但六维照常掉
  const c1 = evolveBond(null, { events: [ev('insult', 1)], at: T0, messageId: 'c1' });
  const c2 = evolveBond(c1, { events: [ev('insult', 1)], at: T0 + 5 * MIN, messageId: 'c2' });
  assert.equal(c2.memories.length, 1);
  assert.ok(c2.trust < c1.trust);
  const c3 = evolveBond(c2, { events: [ev('insult', 1)], at: T0 + 25 * MIN, messageId: 'c3' });
  assert.equal(c3.memories.filter((m) => m.type === 'conflict').length, 2);

  // 同一条消息里多个冲突事件最多建一条冲突记忆
  const multi = evolveBond(null, { events: [ev('insult', 1), ev('dirty_talk', 1), ev('order', 1)], at: T0, messageId: 'multi-1' });
  assert.equal(multi.memories.filter((m) => m.type === 'conflict').length, 1);
  assert.equal(multi.memories[0].summary, '对她说了重话');

  // 共同经历：6 小时内只记一条 shared
  const h1 = evolveBond(null, { events: [ev('hug', 1)], at: T0, messageId: 'h1' });
  assert.equal(h1.memories.length, 1);
  assert.equal(h1.memories[0].type, 'shared');
  const h2 = evolveBond(h1, { events: [ev('media', 1), ev('late_night', 1), ev('poke', 1)], at: T0 + 60 * MIN, messageId: 'h2' });
  assert.equal(h2.memories.filter((m) => m.type === 'shared').length, 1);
  assert.ok(h2.comfort > h1.comfort, '关系刻度照常变化');
  const h3 = evolveBond(h2, { events: [ev('media', 1)], at: T0 + 7 * 60 * MIN, messageId: 'h3' });
  assert.equal(h3.memories.filter((m) => m.type === 'shared').length, 2);

  // 记恩：2 小时内只记一条 gratitude
  const t1 = evolveBond(null, { events: [ev('thanks', 1)], at: T0, messageId: 't1' });
  const t2 = evolveBond(t1, { events: [ev('thanks', 1)], at: T0 + 30 * MIN, messageId: 't2' });
  const t3 = evolveBond(t2, { events: [ev('thanks', 1)], at: T0 + 121 * MIN, messageId: 't3' });
  assert.equal(t2.memories.filter((m) => m.type === 'gratitude').length, 1);
  assert.equal(t3.memories.filter((m) => m.type === 'gratitude').length, 2);
  assert.ok(t2.trust > t1.trust);

  // 同一 messageId 重复调用：幂等
  const dup = evolveBond(t1, { events: [ev('thanks', 1), ev('praise', 1)], at: T0 + 1000, messageId: 't1' });
  assert.deepEqual(dup, normalizeBond(t1, T0 + 1000));
  assert.equal(dup.trust, t1.trust);
});

test('forgetBond: 按 messageId 删记忆，纯函数，不误删其他条', () => {
  const b1 = evolveBond(null, { events: [ev('thanks', 1)], at: T0, messageId: 'm-keep' });
  const b2 = evolveBond(b1, { events: [ev('insult', 1)], at: T0 + 30 * MIN, messageId: 'm-drop' });
  const b3 = evolveBond(b2, { events: [ev('hug', 1)], at: T0 + 60 * MIN, messageId: 'm-keep-2' });
  assert.equal(b3.memories.length, 3);
  const snapshot = JSON.stringify(b3);

  const after = forgetBond(b3, 'm-drop');
  assert.notEqual(after, b3);
  assert.equal(after.memories.length, 2);
  assert.ok(!after.memories.some((m) => m.messageId === 'm-drop'));
  assert.ok(after.memories.some((m) => m.messageId === 'm-keep'));
  assert.ok(after.memories.some((m) => m.messageId === 'm-keep-2'));
  assert.equal(JSON.stringify(b3), snapshot, '原 bond 不被修改');
  for (const key of BOND_KEYS) assert.equal(after[key], b3[key], key + ' 维度保持不变');

  const noMatch = forgetBond(b3, 'not-exist');
  assert.deepEqual(noMatch.memories, b3.memories);
  const empty = forgetBond(b3, '');
  assert.deepEqual(empty.memories, b3.memories);
  assert.notEqual(empty, b3);
  const missing = forgetBond(null, 'x');
  assert.deepEqual(missing.memories, []);
});

test('describeBond: 简短中文关系与经历提示，未和解冲突优先且标出', () => {
  const emptyText = describeBond(null);
  assert.ok(emptyText.includes('【关系印象】'));
  for (const label of ['信任', '熟悉', '亲密', '尊重', '舒适', '失望']) {
    assert.ok(emptyText.includes(label), '缺少维度 ' + label);
  }
  assert.ok(emptyText.includes('还没有值得记下的事'));

  const b = evolveBond(null, { events: [ev('thanks', 1)], at: T0, messageId: 'g1' });
  const b2 = evolveBond(b, { events: [ev('insult', 1)], at: T0 + 30 * MIN, messageId: 'c1' });
  const text = describeBond(b2);
  assert.ok(text.includes('认真向她道了谢'));
  assert.ok(text.includes('对她说了重话（还没翻篇）'));
  assert.ok(text.includes('信任 ' + b2.trust));
  assert.ok(!text.includes('SECRET'));

  const healed = evolveBond(b2, { events: [ev('apology', 1)], at: T0 + 60 * MIN, messageId: 's1' });
  const text2 = describeBond(healed);
  assert.ok(text2.includes('对方认真道了歉，矛盾翻篇'));
  assert.ok(!text2.includes('还没翻篇'));
  assert.ok(text2.length < 600, '提示应当简短');

  // 未和解冲突优先，且最多列 6 条
  const memories = [];
  for (let i = 0; i < 10; i += 1) {
    memories.push({
      type: i < 2 ? 'conflict' : (i % 2 ? 'gratitude' : 'shared'),
      summary: '经历' + i,
      at: T0 - (10 - i) * DAY,
      messageId: 'k' + i,
      resolved: i >= 2,
      importance: i < 2 ? 0.35 : 0.9
    });
  }
  const crafted = describeBond({ ...BOND_BASELINE, updatedAt: T0, memories });
  const bulletLines = crafted.split('\n').filter((l) => l.startsWith('- '));
  assert.equal(bulletLines.length, BOND_DESCRIBE_MEMORY_LIMIT);
  const topTwo = bulletLines.slice(0, 2).join('|');
  assert.ok(topTwo.includes('经历0（还没翻篇）'));
  assert.ok(topTwo.includes('经历1（还没翻篇）'));
  assert.ok(bulletLines[2].includes('经历9'), '其余按重要度/时间排序');
});

test('无跨群/无共享状态：同一人的两份 bond 完全独立，多余字段不落盘', () => {
  const groupA = evolveBond(null, { events: [ev('praise', 1)], at: T0, messageId: 'same-id' });
  const groupB = evolveBond(null, { events: [ev('insult', 1)], at: T0, messageId: 'same-id' });
  assert.ok(groupA.trust > BOND_BASELINE.trust);
  assert.ok(groupB.trust < BOND_BASELINE.trust);
  assert.notEqual(groupA.memories[0]?.type, groupB.memories[0]?.type);

  const withKeys = evolveBond({ ...groupA, convKey: 'group:A', userId: 'u1' }, { events: [], at: T0 });
  assert.equal(withKeys.convKey, undefined);
  assert.equal(withKeys.userId, undefined);
  assert.deepEqual(Object.keys(withKeys).sort(), ['comfort', 'disappointment', 'familiarity', 'intimacy', 'memories', 'respect', 'trust', 'updatedAt']);

  // 模块导出完整
  for (const fn of ['normalizeBond', 'evolveBond', 'forgetBond', 'describeBond']) {
    assert.equal(typeof bondsDefault[fn], 'function');
  }
});

test('与 observe 返回的 applied 事件数组兼容（真实事件形状）', () => {
  const now = T0 + 6 * 60 * MIN; // 当地 12 点附近，避开深夜
  const store = emptyEmotionStore();
  const res = observe(store, {
    convKey: 'group:1001', userId: 'u1', name: '阿明',
    text: '谢谢你，你真厉害', addressedToSelf: true,
    atMs: now, hour: 14
  });
  assert.ok(res.events.length >= 2, '应识别出感谢和夸奖');
  assert.ok(res.events.some((e) => e.id === 'thanks'));
  for (const e of res.events) {
    assert.equal(typeof e.id, 'string');
    assert.equal(typeof e.weight, 'number');
    assert.equal(typeof e.w, 'number');
  }
  const bond = evolveBond(null, { events: res.events, at: now, messageId: 'obs-1', targeted: true });
  assert.equal(bond.memories.length, 1);
  assert.equal(bond.memories[0].type, 'gratitude');
  assert.equal(bond.memories[0].messageId, 'obs-1');
  assert.ok(bond.trust > BOND_BASELINE.trust);
  assert.ok(bond.respect > BOND_BASELINE.respect);
  // 记忆摘要和 observe 的 detail/label 不同源，不外泄原文
  assert.ok(!JSON.stringify(bond).includes('谢谢你'));

  // appraise 产出的对象只有 weight 没有 w，也能直接用
  const ap = appraise({ text: '谢谢', addressedToSelf: true, hour: 14, atMs: now }, undefined, { affinity: 0 });
  const bond2 = evolveBond(null, { events: ap.events, at: now, messageId: 'ap-1' });
  assert.ok(bond2.memories.some((m) => m.type === 'gratitude'));
});

function r2(v) {
  return Math.round(v * 100) / 100;
}
