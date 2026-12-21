// 离线合成验收：只读 bonds.js 与 repair.js，不读写任何真实状态。
import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeRepair, advanceRepair, repairPrompt } from '../src/emotion/repair.js';
import { evolveBond } from '../src/emotion/bonds.js';

const DAY_MS = 86400000;
const MIN_MS = 60000;
const T0 = Date.UTC(2026, 0, 1, 12, 0, 0);
const clone = (v) => JSON.parse(JSON.stringify(v));
const CJK = /[\u4e00-\u9fff]/;

function freezeDeep(obj) {
  if (obj && typeof obj === 'object' && !Object.isFrozen(obj)) {
    Object.freeze(obj);
    for (const v of Object.values(obj)) freezeDeep(v);
  }
  return obj;
}

function conflictStep(prev, at, messageId, events = [{ id: 'insult', w: 1 }], factor = 1) {
  const before = clone(prev.bond);
  const after = evolveBond(before, { at, messageId, events });
  const result = advanceRepair(prev.repair, { at, events, before, after, factor });
  return { before, after, ...result };
}

test('normalizeRepair 默认值、夹紧、中文原因且不改入参', () => {
  const at = T0;
  const base = normalizeRepair(null, at);
  assert.equal(base.stage, 'steady');
  assert.match(base.reason, CJK);
  assert.equal(base.updatedAt, at);
  assert.equal(base.factor, 1);
  assert.equal(base.damage, 0);
  assert.deepEqual(base.recentEvents, []);

  const raw = freezeDeep({
    stage: 'apologized', reason: '', updatedAt: at - 1000,
    damage: 50, progress: 10, trustDebt: 20, repeats: 2, streak: 3,
    factor: 9, weird: true, recentEvents: [{ id: 'praise', at: at - 500 }]
  });
  const snap = clone(raw);
  const norm = normalizeRepair(raw, at);
  assert.equal(norm.factor, 1.3);
  assert.equal(Object.hasOwn(norm, 'weird'), false);
  assert.equal(norm.stage, 'apologized');
  assert.equal(norm.progress, 10);
  assert.deepEqual(raw, snap);
  assert.equal(normalizeRepair({ factor: 0.01 }, at).factor, 0.7);
  assert.equal(normalizeRepair({ factor: 99 }, at).factor, 1.3);
  assert.equal(normalizeRepair({ stage: 'nonsense', damage: 30 }, at).stage, 'hurt');
});

test('冲突 -> 道歉不立即恢复信任 -> 重复道歉不加分', () => {
  const t0 = T0;
  const seed = evolveBond(null, { at: t0 });
  const t1 = t0 + 1000;
  const before = clone(seed);
  const events = [{ id: 'insult', w: 1 }];
  const after = evolveBond(before, { at: t1, messageId: 'm-conflict', events });
  const frozenBefore = freezeDeep(clone(before));
  const frozenAfter = freezeDeep(clone(after));
  const frozenEvents = freezeDeep(clone(events));
  const r1 = advanceRepair(null, { at: t1, events, before, after, factor: 1 });
  assert.equal(r1.repair.stage, 'hurt');
  assert.ok(r1.repair.damage > 20);
  assert.ok(r1.repair.trustDebt > 0);
  assert.equal(r1.repair.repeats, 0);
  assert.match(r1.repair.reason, /冲突|伤/);
  for (const key of ['trust', 'familiarity', 'intimacy', 'respect', 'comfort', 'disappointment']) {
    assert.equal(r1.bond[key], after[key], key);
  }
  assert.deepEqual(before, frozenBefore);
  assert.deepEqual(after, frozenAfter);
  assert.deepEqual(events, frozenEvents);

  const tA = t0 + 30 * MIN_MS;
  const beforeA = clone(r1.bond);
  const eventsA = [{ id: 'apology', w: 1 }];
  const afterA = evolveBond(beforeA, { at: tA, messageId: 'm-apology', events: eventsA });
  assert.ok(afterA.trust > beforeA.trust, '原始 evolveBond 的道歉会给信任加分');
  const prevRepairSnap = freezeDeep(clone(r1.repair));
  const r2 = advanceRepair(r1.repair, { at: tA, events: eventsA, before: beforeA, after: afterA, factor: 1 });
  assert.equal(r2.repair.stage, 'apologized');
  assert.ok(r2.bond.trust <= beforeA.trust + 1e-9, '道歉不能当场把信任加回去');
  assert.ok(r2.bond.trust < afterA.trust);
  assert.equal(r2.repair.progress, 0);
  assert.match(r2.repair.reason, /道歉/);
  assert.match(r2.repair.reason, /信任/);
  assert.deepEqual(r1.repair, clone(prevRepairSnap));
  assert.equal(r2.bond.trust, beforeA.trust);

  const tA2 = tA + 2 * MIN_MS;
  const beforeA2 = clone(r2.bond);
  const eventsA2 = [{ id: 'apology', w: 1 }];
  const afterA2 = evolveBond(beforeA2, { at: tA2, messageId: 'm-apology-2', events: eventsA2 });
  assert.ok(afterA2.trust > beforeA2.trust);
  const r3 = advanceRepair(r2.repair, { at: tA2, events: eventsA2, before: beforeA2, after: afterA2, factor: 1 });
  assert.equal(r3.repair.stage, 'apologized');
  assert.equal(r3.repair.progress, normalizeRepair(r2.repair, tA2).progress, '重复道歉不额外推进修复');
  assert.ok(r3.repair.progress < 0.05);
  assert.ok(r3.bond.trust <= beforeA2.trust + 1e-9, '重复道歉仍不能立刻加信任');
  assert.match(r3.repair.reason, /听过|重复/);
});

test('持续改善才进入 rebuilding，信任只逐步恢复，单次多事件只算一步', () => {
  const t0 = T0;
  const seed = evolveBond(null, { at: t0 });
  const t1 = t0 + 1000;
  const before1 = clone(seed);
  const ev1 = [{ id: 'insult', w: 1 }];
  const after1 = evolveBond(before1, { at: t1, messageId: 'm1', events: ev1 });
  const hurt = advanceRepair(null, { at: t1, events: ev1, before: before1, after: after1, factor: 1 });
  assert.equal(hurt.repair.stage, 'hurt');

  const tA = t0 + 30 * MIN_MS;
  const beforeA = clone(hurt.bond);
  const evA = [{ id: 'apology', w: 1 }];
  const afterA = evolveBond(beforeA, { at: tA, messageId: 'm2', events: evA });
  const ap = advanceRepair(hurt.repair, { at: tA, events: evA, before: beforeA, after: afterA, factor: 1 });
  assert.equal(ap.repair.stage, 'apologized');

  const tB = tA + 15 * MIN_MS;
  const eventsB = [{ id: 'thanks', w: 1 }];
  const beforeB = clone(ap.bond);
  const afterB = evolveBond(beforeB, { at: tB, messageId: 'm3', events: eventsB });
  assert.ok(afterB.trust > beforeB.trust);
  const reb = advanceRepair(ap.repair, { at: tB, events: eventsB, before: beforeB, after: afterB, factor: 1 });
  assert.equal(reb.repair.stage, 'rebuilding');
  assert.ok(reb.repair.progress > 0 && reb.repair.progress < 100);
  assert.ok(reb.bond.trust > beforeB.trust, '开始恢复一点信任');
  assert.ok(reb.bond.trust < afterB.trust, '但不是 evolveBond 给的整份信任');
  assert.match(reb.repair.reason, /重建|行动/);

  const multiEvents = [
    { id: 'thanks', w: 1 }, { id: 'praise', w: 1 },
    { id: 'hug', w: 1 }, { id: 'feedback', w: 1 }
  ];
  const beforeM = clone(ap.bond);
  const afterM = evolveBond(beforeM, { at: tB, messageId: 'm3-multi', events: multiEvents });
  const multi = advanceRepair(ap.repair, { at: tB, events: multiEvents, before: beforeM, after: afterM, factor: 1 });
  assert.equal(multi.repair.stage, 'rebuilding');
  assert.equal(multi.repair.progress, reb.repair.progress, '同一次调用里堆多个正向事件不额外推进');
  assert.equal(multi.repair.streak, 1);

  let spam = reb;
  for (let i = 1; i <= 4; i += 1) {
    const at = tB + i * 30000;
    const before = clone(spam.bond);
    const events = [{ id: 'thanks', w: 1 }];
    const after = evolveBond(before, { at, messageId: `spam-${i}`, events });
    const next = advanceRepair(spam.repair, { at, events, before, after, factor: 1 });
    const gain = next.repair.progress - spam.repair.progress;
    if (i === 1) assert.ok(gain > 0 && gain < 24, '同事件冷却内收益递减');
    if (i >= 4) {
      assert.equal(gain, 0, '刷同一个事件不再推进');
      assert.ok(next.bond.trust <= before.trust + 1e-9, '刷分也不能带回信任');
      assert.match(next.repair.reason, /太密|刷分|不算数/);
    }
    spam = next;
  }

  let cur = reb;
  const cycle = ['praise', 'hug', 'feedback', 'flirt', 'praise_work', 'thanks'];
  for (let i = 0; i < 14 && cur.repair.stage !== 'steady'; i += 1) {
    const at = tB + (i + 1) * 15 * MIN_MS;
    const events = [{ id: cycle[i % cycle.length], w: 1 }];
    const before = clone(cur.bond);
    const after = evolveBond(before, { at, messageId: `sustain-${i}`, events });
    const next = advanceRepair(cur.repair, { at, events, before, after, factor: 1 });
    if (i === 0) {
      assert.equal(next.repair.stage, 'rebuilding');
      assert.ok(next.bond.trust > before.trust && next.bond.trust < after.trust);
    }
    cur = next;
  }
  assert.equal(cur.repair.stage, 'steady', '持续改善最终回到平稳');
  assert.equal(cur.repair.progress, 0);
  assert.equal(cur.repair.damage, 0);
  assert.equal(cur.repair.trustDebt, 0);
  assert.match(cur.repair.reason, /平稳/);
  assert.ok(cur.bond.trust > reb.bond.trust + 1, '重建期间信任逐步回来，而非当场全给');
});

test('重复伤害升级并额外扣分；时间自然淡化', () => {
  const t0 = T0;
  const seed = evolveBond(null, { at: t0 });
  const before1 = clone(seed);
  const ev = [{ id: 'insult', w: 1 }];
  const after1 = evolveBond(before1, { at: t0 + 1000, messageId: 'h1', events: ev });
  const first = advanceRepair(null, { at: t0 + 1000, events: ev, before: before1, after: after1, factor: 1 });
  assert.equal(first.repair.stage, 'hurt');
  assert.equal(first.repair.repeats, 0);

  const t2 = t0 + 6 * MIN_MS;
  const before2 = clone(first.bond);
  const after2 = evolveBond(before2, { at: t2, messageId: 'h2', events: ev });
  const second = advanceRepair(first.repair, { at: t2, events: ev, before: before2, after: after2, factor: 1 });
  assert.equal(second.repair.stage, 'hurt');
  assert.equal(second.repair.repeats, 1);
  assert.ok(second.repair.damage > first.repair.damage, '重复伤害让伤情更重');
  assert.ok(second.repair.trustDebt >= first.repair.trustDebt);
  assert.match(second.repair.reason, /重复|反复/);
  assert.ok(second.bond.trust < after2.trust, '重复伤害额外扣信任');
  assert.ok(second.bond.comfort < after2.comfort, '重复伤害额外扣舒适');
  assert.ok(second.bond.disappointment > after2.disappointment, '重复伤害额外加失望');

  const beforeA = clone(second.bond);
  const evA = [{ id: 'apology', w: 1 }];
  const afterA = evolveBond(beforeA, { at: t2 + MIN_MS, messageId: 'h2-apology', events: evA });
  const afterApology = advanceRepair(second.repair, { at: t2 + MIN_MS, events: evA, before: beforeA, after: afterA, factor: 1 });
  assert.equal(afterApology.repair.stage, 'apologized');
  assert.ok(afterApology.bond.trust <= beforeA.trust + 1e-9, '反复伤害后的道歉也不能立即恢复信任');
  assert.ok(afterApology.repair.repeats >= 1, '旧伤未愈时道歉不清空重复伤害记录');

  const day1 = normalizeRepair(first.repair, t0 + DAY_MS);
  assert.equal(day1.stage, 'hurt', '一天内不会瞬间淡化');
  assert.ok(day1.damage < first.repair.damage && day1.damage > 0);
  assert.deepEqual(first.repair, clone(first.repair));

  const faded = normalizeRepair(first.repair, t0 + 30 * DAY_MS);
  assert.equal(faded.stage, 'steady');
  assert.equal(faded.damage, 0);
  assert.match(faded.reason, /时间|平稳/);
  assert.equal(first.repair.stage, 'hurt', 'normalizeRepair 不改原对象');
  assert.equal(first.repair.damage > 0, true);

  const fadedApology = normalizeRepair(afterApology.repair, t2 + 30 * DAY_MS);
  assert.equal(fadedApology.stage, 'steady');
  assert.match(fadedApology.reason, /时间|平稳/);
});

test('factor 夹紧在 0.7..1.3 且影响重建速度与信任节奏', () => {
  const t0 = T0;
  const seed = evolveBond(null, { at: t0 });
  const before1 = clone(seed);
  const ev1 = [{ id: 'insult', w: 1 }];
  const after1 = evolveBond(before1, { at: t0 + 1000, messageId: 'f1', events: ev1 });
  const hurt = advanceRepair(null, { at: t0 + 1000, events: ev1, before: before1, after: after1, factor: 1 });
  const tA = t0 + 30 * MIN_MS;
  const beforeA = clone(hurt.bond);
  const evA = [{ id: 'apology', w: 1 }];
  const afterA = evolveBond(beforeA, { at: tA, messageId: 'f2', events: evA });
  const ap = advanceRepair(hurt.repair, { at: tA, events: evA, before: beforeA, after: afterA, factor: 1 });
  assert.equal(ap.repair.stage, 'apologized');

  const tB = tA + 15 * MIN_MS;
  const eventsB = [{ id: 'thanks', w: 1 }];
  const beforeB = clone(ap.bond);
  const afterB = evolveBond(beforeB, { at: tB, messageId: 'f3', events: eventsB });
  const low = advanceRepair(clone(ap.repair), { at: tB, events: eventsB, before: beforeB, after: afterB, factor: 0.2 });
  const high = advanceRepair(clone(ap.repair), { at: tB, events: eventsB, before: beforeB, after: afterB, factor: 9 });
  assert.equal(low.repair.factor, 0.7);
  assert.equal(high.repair.factor, 1.3);
  assert.equal(low.repair.stage, 'rebuilding');
  assert.equal(high.repair.stage, 'rebuilding');
  assert.ok(high.repair.progress > low.repair.progress, '高 factor 重建更快');
  assert.ok(high.bond.trust > low.bond.trust, '高 factor 逐步放行更多信任');
  assert.ok(high.bond.trust < afterB.trust && low.bond.trust < afterB.trust, '都没把整份信任当场放行');
  assert.equal(low.bond.familiarity, afterB.familiarity, '不相关维度保持 evolveBond 的结果');
  assert.deepEqual(beforeB, clone(ap.bond));
  assert.deepEqual(afterB, clone(evolveBond(clone(ap.bond), { at: tB, messageId: 'f3', events: eventsB })));
});

test('仅凭 before/after 的记忆与维度变化也能识别冲突和改善', () => {
  const t0 = T0;
  const seed = evolveBond(null, { at: t0 });
  const before = clone(seed);
  const after = evolveBond(before, { at: t0 + 1000, messageId: 'only-delta', events: [{ id: 'insult', w: 1 }] });
  const hurt = advanceRepair(null, { at: t0 + 1000, events: [], before, after, factor: 1 });
  assert.equal(hurt.repair.stage, 'hurt');
  assert.ok(hurt.repair.damage > 20);

  const tA = t0 + 30 * MIN_MS;
  const beforeA = clone(hurt.bond);
  const eventsA = [{ id: 'apology', w: 1 }];
  const afterA = evolveBond(beforeA, { at: tA, messageId: 'only-apology', events: eventsA });
  const ap = advanceRepair(null, { at: tA, events: [], before: beforeA, after: afterA, factor: 1 });
  assert.equal(ap.repair.stage, 'apologized', '没有 events 时也能从新的和解记忆识别道歉');
  assert.ok(ap.bond.trust <= beforeA.trust + 1e-9);

  const tB = tA + 15 * MIN_MS;
  const beforeB = clone(ap.bond);
  const afterB = evolveBond(beforeB, { at: tB, messageId: 'silent-improve', events: [{ id: 'thanks', w: 1 }] });
  const reb = advanceRepair(ap.repair, { at: tB, events: [], before: beforeB, after: afterB, factor: 1 });
  assert.equal(reb.repair.stage, 'rebuilding', '没有 events 时正向维度变化也算持续改善');
  assert.ok(reb.repair.progress > 0);
  assert.ok(reb.bond.trust > beforeB.trust && reb.bond.trust < afterB.trust);
});

test('repairPrompt 输出中文提示并随时间淡化，不改入参', () => {
  const t0 = T0;
  const seed = evolveBond(null, { at: t0 });
  const before = clone(seed);
  const events = [{ id: 'insult', w: 1 }];
  const after = evolveBond(before, { at: t0 + 1000, messageId: 'p1', events });
  const hurt = advanceRepair(null, { at: t0 + 1000, events, before, after, factor: 1 });
  const raw = freezeDeep(clone(hurt.repair));
  const snap = clone(raw);
  const steadyText = repairPrompt(null, t0);
  const hurtText = repairPrompt(raw, t0 + 1000);
  const fadedText = repairPrompt(raw, t0 + 30 * DAY_MS);
  for (const text of [steadyText, hurtText, fadedText]) {
    assert.equal(typeof text, 'string');
    assert.ok(text.length > 10);
    assert.match(text, CJK);
    assert.doesNotMatch(text, /[A-Za-z]/, '提示应为纯中文（数字/标点除外）');
  }
  assert.match(steadyText, /平稳/);
  assert.match(hurtText, /受伤/);
  assert.match(hurtText, /尊重|信任|收住/);
  assert.match(fadedText, /平稳/);
  assert.deepEqual(raw, snap, 'repairPrompt 不改 repair');
  assert.equal(raw.stage, 'hurt');
});
