import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BASELINE_MOOD, EMOTION_PRIMITIVES, appraise, arousalOf, baselineMood, decayMood,
  describeEmotion, emptyEmotionStore, formatEmotionPrompt,
  forgive, getRelation, grudgeHeatOf, listRelations, migrateAttitudeStore, normalizeEmotionConfig,
  personChillOf, personHeatOf, personWarmthOf,
  normalizeEmotionStore, noteSelfSpoke, observe, relationTierOf,
  renderRelationPrompt, resetMood, snapshotOf, sootheMood, toneProfile, valenceOf,
  voiceToneParams
} from '../src/emotion.js';

const CFG = normalizeEmotionConfig({}, { threshold: 3, strongThreshold: 6, decayDays: 7 });
const CONV = 'group:780075412';
const OWNER = '2861213709';
const T0 = Date.UTC(2026, 9, 26, 12, 0, 0);

function mood(over) {
  return { ...BASELINE_MOOD, ...over };
}

function obs(store, over) {
  return observe(store, {
    cfg: CFG, convKey: CONV, userId: '111', name: '王五', hour: 15, atMs: T0, ...over
  });
}

test('衰减回基线，不回 0：她没事的时候也有底噪', () => {
  const start = mood({ joy: 1, anger: 1 });
  const half = decayMood(start, CFG, T0, T0 + CFG.halfLife.joy * 60000);
  assert.ok(half.joy > BASELINE_MOOD.joy && half.joy < 0.7, '一个半衰期掉到中间：' + half.joy);
  const late = decayMood(start, CFG, T0, T0 + 60 * 86400000);
  for (const p of EMOTION_PRIMITIVES) {
    assert.ok(Math.abs(late[p] - BASELINE_MOOD[p]) < 0.01, p + ' 放了两个月应该回到基线，实际 ' + late[p]);
  }
  assert.ok(BASELINE_MOOD.joy > 0.1, '基线本身不是 0：这是人格底噪');
});

test('心情值 / 兴奋度：生气往下、发骚往上、困了发慢', () => {
  assert.ok(valenceOf(mood({ joy: 0.8 })) > 0.4);
  assert.ok(valenceOf(mood({ anger: 0.7 })) < 0);
  assert.ok(arousalOf(mood({ lust: 0.6 })) > arousalOf(BASELINE_MOOD));
  assert.ok(arousalOf(mood({ tired: 0.9 })) < arousalOf(BASELINE_MOOD));
});

test('事件识别：夸 / 夸本事 / 撩 / 抱 / 道谢 / 道歉 / 使唤', () => {
  const ids = (text, extra) => appraise({ text, addressedToSelf: true, hour: 15, ...extra }, CFG, { affinity: 0 }).events.map((e) => e.id);
  assert.ok(ids('你好可爱').includes('praise'));
  assert.ok(ids('这张图画得真好').includes('praise_work'), '夸本事不能只算普通夸');
  assert.ok(ids('抱抱').includes('hug'));
  assert.ok(ids('想你了宝贝').includes('flirt'));
  assert.ok(ids('谢谢你').includes('thanks'));
  assert.ok(ids('对不起别生气了').includes('apology'));
  assert.ok(ids('给我画一张').includes('order'));
  const notToMe = appraise({ text: '今天天气不错', hour: 15 }, CFG, { affinity: 0 }).events.map((e) => e.id);
  assert.ok(!notToMe.includes('praise'), '没冲她说的夸不算夸她');
});

test('骂人：冲她来才算；不冲她来只能吃瓜', () => {
  const targeted = appraise({ text: '欧鲸鲸你个废物', hour: 15 }, CFG, { affinity: 0 });
  assert.equal(targeted.targeted, true);
  assert.ok(targeted.events.some((e) => e.id === 'insult'));
  const bystander = appraise({ text: '张三真是个废物', hour: 15 }, CFG, { affinity: 0 });
  assert.ok(!bystander.events.some((e) => e.id === 'insult'));
  assert.ok(bystander.events.some((e) => e.id === 'gossip'), '别人挨骂她应该看戏，不是受伤');
});

test('主人凶她是情趣，不是记仇', () => {
  const owner = appraise({ text: '欧鲸鲸你个小废物', addressedToSelf: true, isOwner: true, hour: 15 }, CFG, { affinity: 0 });
  assert.ok(owner.events.some((e) => e.id === 'rough_flirt'));
  assert.ok(!owner.events.some((e) => e.id === 'insult'));
  const store = emptyEmotionStore();
  obs(store, { text: '欧鲸鲸你个废物', addressedToSelf: true, isOwner: true, userId: OWNER, name: '爸爸' });
  assert.equal(getRelation(store, CONV, OWNER, CFG, T0).grudge, 0, '主人永远不进记仇名单');
});

test('单条消息有上限：一句骚话不能把她直接推到 1.0', () => {
  const r = appraise({ text: '抱抱亲亲想你了宝贝你好可爱', addressedToSelf: true, isOwner: true, hour: 15 }, CFG, { affinity: 0 });
  const store = emptyEmotionStore();
  const out = obs(store, { text: '抱抱亲亲想你了宝贝你好可爱', addressedToSelf: true, isOwner: true, userId: OWNER, name: '爸爸' });
  assert.ok(out.snapshotAfter.mood.joy <= 1 && out.snapshotAfter.mood.joy >= 0.5);
  assert.ok(r.events.length >= 2);
});

test('来源权重：同一句话，主人说的比路人说的重', () => {
  const a = emptyEmotionStore();
  const b = emptyEmotionStore();
  const ownerOut = obs(a, { text: '你好可爱', addressedToSelf: true, isOwner: true, userId: OWNER, name: '爸爸' });
  const guestOut = obs(b, { text: '你好可爱', addressedToSelf: true, userId: '222', name: '路人' });
  assert.ok(ownerOut.snapshotAfter.mood.joy > guestOut.snapshotAfter.mood.joy + 0.05);
});

test('疲劳系数：同一句夸刷五遍，第五遍不到第一遍六成', () => {
  const store = emptyEmotionStore();
  const ws = [];
  for (let i = 0; i < 5; i++) {
    const out = obs(store, { text: '你好可爱', addressedToSelf: true, isOwner: true, userId: OWNER, name: '爸爸', atMs: T0 + i * 60000 });
    const ev = out.events.find((e) => e.id === 'praise');
    ws.push(ev.w);
  }
  assert.ok(ws[0] > ws[1] && ws[1] > ws[2], '连刷要越来越没感觉：' + ws.join(' > '));
  assert.ok(ws[4] < ws[0] * 0.6, '第五遍应低于第一遍六成：' + ws.join(' / '));
});

test('被冷落：她说完没人接，来一条不冲她的话就算一次，且只算一次', () => {
  const store = emptyEmotionStore();
  noteSelfSpoke(store, CONV, T0);
  const first = obs(store, { text: '今天天气不错', atMs: T0 + 60000 });
  assert.equal(first.ignoredSelf, true);
  assert.ok(first.events.some((e) => e.id === 'ignore_self'));
  const second = obs(store, { text: '晚饭吃什么', atMs: T0 + 120000 });
  assert.equal(second.ignoredSelf, false, '同一条她的话只算一次被无视');
  const third = obs(store, { text: '欧鲸鲸你干嘛呢', atMs: T0 + 180000 });
  assert.equal(third.ignoredSelf, false, '被点到名就不算冷落');
});

test('冷场和深夜：隔太久会无聊，凌晨会困', () => {
  const store = emptyEmotionStore();
  obs(store, { text: '在吗', atMs: T0, hour: 15 });
  const out = obs(store, { text: '在吗', atMs: T0 + 3 * 3600000, hour: 3 });
  assert.ok(out.events.some((e) => e.id === 'silence'));
  assert.ok(out.events.some((e) => e.id === 'late_night'));
  assert.ok(out.snapshotAfter.mood.tired > BASELINE_MOOD.tired);
});

test('关系：夸多了会亲近，骂多了掉进膈应，再审变仇人', () => {
  const store = emptyEmotionStore();
  for (let i = 0; i < 8; i++) {
    obs(store, { text: '你好可爱', addressedToSelf: true, atMs: T0 + i * 3600000 });
  }
  const warm = getRelation(store, CONV, '111', CFG, T0 + 8 * 3600000);
  assert.ok(warm.affinity > 20, '夸八次要进熟人档：' + warm.affinity);
  assert.equal(warm.label, relationTierOf(warm.affinity).label);
  const cold = emptyEmotionStore();
  for (let i = 0; i < 6; i++) {
    obs(cold, { text: '欧鲸鲸你个废物', atMs: T0 + i * 3600000 });
  }
  const far = getRelation(cold, CONV, '111', CFG, T0 + 6 * 3600000);
  assert.ok(far.affinity <= -35, '反复骂要掉到仇人档：' + far.affinity);
  assert.ok(far.grudge >= 6, '记仇分要够记恨档：' + far.grudge);
});

test('关系会自愈：好感按天往 0 回落', () => {
  const store = emptyEmotionStore();
  for (let i = 0; i < 8; i++) obs(store, { text: '你好可爱', addressedToSelf: true, atMs: T0 + i * 1000 });
  const now = T0 + 1000 * 8;
  const before = getRelation(store, CONV, '111', CFG, now).affinity;
  const later = getRelation(store, CONV, '111', CFG, now + 21 * 86400000).affinity;
  assert.ok(later > 0 && later < before * 0.6, '21 天半衰后应掉一半以上：' + before + ' → ' + later);
});

test('管理员原谅：清掉记仇分，好感回一点', () => {
  const store = emptyEmotionStore();
  obs(store, { text: '欧鲸鲸你个废物', atMs: T0 });
  obs(store, { text: '欧鲸鲸闭嘴', atMs: T0 + 1000 });
  const before = getRelation(store, CONV, '111', CFG, T0 + 2000);
  assert.ok(before.grudge > 0);
  const out = forgive(store, CONV, '王五', { cfg: CFG, nowMs: T0 + 3000 });
  assert.equal(out.changed, true);
  const after = getRelation(store, CONV, '111', CFG, T0 + 3000);
  assert.equal(after.grudge, 0);
  assert.ok(after.affinity > before.affinity);
});

test('心情 → 说话模式：生气冷、委屈软、发骚黏、困了懒、开心跳', () => {
  const t = (over) => toneProfile({ mood: mood(over) }, CFG);
  assert.equal(t({ anger: 0.6 }).mode, 'cold');
  assert.equal(t({ hurt: 0.5 }).mode, 'woeful');
  assert.equal(t({ lust: 0.55 }).mode, 'horny');
  assert.equal(t({ shy: 0.5 }).mode, 'shy');
  assert.equal(t({ joy: 0.7 }).mode, 'playful');
  assert.equal(t({ joy: 0.4 }).mode, 'sweet');
  assert.equal(t({ tired: 0.6 }).mode, 'sleepy');
  assert.equal(t({ bored: 0.35 }).mode, 'bored');
  assert.equal(t({ smug: 0.35 }).mode, 'proud');
  assert.equal(t({}).mode, 'calm');
  assert.ok(t({ anger: 0.9 }).band > t({ anger: 0.2 }).band, '越生气说的话越重');
});

test('声音参数：困了更慢更平，发骚更软，生气更冷', () => {
  const v = (over) => voiceToneParams({ mood: mood(over) }, CFG);
  assert.ok(v({ tired: 0.8 }).speed < 0);
  assert.ok(v({ lust: 0.7 }).temperature > 0);
  assert.ok(v({ anger: 0.7 }).temperature < 0);
  assert.ok(Math.abs(v({}).speed) < 0.05, '平静时不该有明显偏置');
});

test('渲染：心情段有读数、关系段认主人、记仇段沿用老文案', () => {
  const store = emptyEmotionStore();
  obs(store, { text: '你好可爱', addressedToSelf: true, isOwner: true, userId: OWNER, name: '爸爸', atMs: T0 });
  obs(store, { text: '欧鲸鲸你个废物', atMs: T0 + 1000 });
  obs(store, { text: '欧鲸鲸闭嘴', atMs: T0 + 2000 });
  const prompt = formatEmotionPrompt(store, CONV, CFG, { ownerQQ: OWNER, ownerLabel: '爸爸', nowMs: T0 + 3000 });
  assert.match(prompt, /【此刻的心情】/);
  assert.match(prompt, /心情值/);
  assert.match(prompt, /【你心里对这几个人的位置】/);
  assert.match(prompt, /爸爸/);
  assert.match(prompt, /【脾气·记仇名单】/);
  assert.match(prompt, /不许撒娇/);
  assert.match(prompt, /照旧/);
  assert.match(prompt, /王五/);
});

test('渲染：没有关系也没有记仇时只给心情段', () => {
  const store = emptyEmotionStore();
  const prompt = formatEmotionPrompt(store, CONV, CFG, { ownerQQ: OWNER, nowMs: T0 });
  assert.match(prompt, /【此刻的心情】/);
  assert.ok(!prompt.includes('记仇名单'));
  assert.equal(renderRelationPrompt([], {}).length, 0);
});

test('管理员视图：/心情 的那段字', () => {
  const store = emptyEmotionStore();
  obs(store, { text: '你好可爱', addressedToSelf: true, isOwner: true, userId: OWNER, name: '爸爸', atMs: T0 });
  const text = describeEmotion(store, CONV, CFG, { nowMs: T0 + 1000 });
  assert.match(text, /心情：/);
  assert.match(text, /说话：/);
  assert.match(text, /声音：/);
  assert.match(text, /关系：/);
});

test('哄：气消一大半，委屈掉，开心抬起来', () => {
  const store = emptyEmotionStore();
  obs(store, { text: '欧鲸鲸你个废物', atMs: T0 });
  const before = snapshotOf(store, CONV, CFG, T0 + 1000);
  assert.ok(before.mood.anger > 0.1);
  const out = sootheMood(store, CONV, { cfg: CFG, nowMs: T0 + 2000, amount: 0.35 });
  assert.equal(out.changed, true);
  const after = snapshotOf(store, CONV, CFG, T0 + 2000);
  assert.ok(after.mood.anger < before.mood.anger * 0.6, '哄完气要小一大半');
  assert.ok(after.mood.joy >= BASELINE_MOOD.joy + 0.1);
});

test('重置心情：回到基线，清掉连刷记录', () => {
  const store = emptyEmotionStore();
  obs(store, { text: '你好可爱', addressedToSelf: true, isOwner: true, userId: OWNER, name: '爸爸', atMs: T0 });
  resetMood(store, CONV, CFG, T0 + 1000);
  const back = snapshotOf(store, CONV, CFG, T0 + 2000);
  for (const p of EMOTION_PRIMITIVES) assert.ok(Math.abs(back.mood[p] - BASELINE_MOOD[p]) < 0.01);
  assert.equal(store.convs[CONV].lastEvents.length, 0);
});

test('迁移：老的记仇分照搬，好感折成负值，记仇段还能认出来', () => {
  const old = {
    version: 1,
    users: {
      'group:1::9': { convKey: 'group:1', userId: '9', name: '王五', score: 4, strikes: [{ at: T0, text: '傻逼', weight: 2 }], firstAt: T0, lastAt: T0 }
    }
  };
  const store = migrateAttitudeStore(old, T0);
  const key = 'group:1::9';
  assert.equal(store.users[key].score, 4);
  assert.equal(store.users[key].affinity, -24);
  const rel = listRelations(store, 'group:1', { cfg: CFG, nowMs: T0 });
  assert.equal(rel.length, 1);
  assert.equal(rel[0].label, '膈应');
  assert.equal(rel[0].name, '王五');
  const prompt = formatEmotionPrompt(store, 'group:1', CFG, { nowMs: T0 });
  assert.match(prompt, /记仇名单/);
  assert.match(prompt, /王五/);
});

test('存储归一化：越界值夹住，坏数据不炸', () => {
  const store = normalizeEmotionStore({
    convs: { [CONV]: { mood: { joy: 9, anger: -3 }, moodAt: T0, lastEvents: [{ id: 'praise', at: T0, w: 1 }] } },
    users: { 'group:1::9': { affinity: 999, score: -5, name: '  ' } }
  });
  assert.ok(store.convs[CONV].mood.joy <= 1);
  assert.ok(store.convs[CONV].mood.anger >= 0);
  assert.equal(store.convs[CONV].lastEvents.length, 1);
  assert.equal(store.users['group:1::9'].affinity, 100);
  assert.equal(store.users['group:1::9'].score, 0);
  assert.equal(store.users['group:1::9'].name, '某个群友');
  assert.doesNotThrow(() => normalizeEmotionStore(null));
  assert.doesNotThrow(() => normalizeEmotionStore({ convs: 5, users: 'x' }));
  assert.equal(baselineMood(CFG).joy, BASELINE_MOOD.joy);
});

test('关掉开关就彻底不动', () => {
  const off = normalizeEmotionConfig({ enabled: false }, {});
  const store = emptyEmotionStore();
  const out = observe(store, { cfg: off, convKey: CONV, userId: '111', name: '王五', text: '欧鲸鲸你个废物', atMs: T0 });
  assert.equal(out.changed, false);
  assert.equal(out.reason, 'emotion-disabled');
  assert.equal(formatEmotionPrompt(store, CONV, off, { nowMs: T0 }), '');
});

test('记仇热度：名单里有人欠着，声音就跟着冷一格', () => {
  const store = normalizeEmotionStore({
    users: {
      [`${CONV}::7001`]: { convKey: CONV, userId: '7001', name: '王五', score: 4, lastAt: T0 },
      [`${CONV}::7002`]: { convKey: CONV, userId: '7002', name: '赵六', score: 6, lastAt: T0 },
      'group:999::7003': { convKey: 'group:999', userId: '7003', name: '孙七', score: 9, lastAt: T0 }
    }
  });
  // 取最欠的那个：6 分 = strong，满格
  assert.equal(grudgeHeatOf(store, CONV, CFG, T0), 1);
  // 别的场子不串味
  assert.equal(grudgeHeatOf(store, 'group:123', CFG, T0), 0);
  // 只有 4 分：刚过 thr 一点
  const mild = normalizeEmotionStore({
    users: { [`${CONV}::7001`]: { convKey: CONV, userId: '7001', name: '王五', score: 4, lastAt: T0 } }
  });
  const heat = grudgeHeatOf(mild, CONV, CFG, T0);
  assert.ok(heat > 0.3 && heat < 0.6, '4 分该在中间档：' + heat);
  // 没过 thr 就当没仇
  const low = normalizeEmotionStore({
    users: { [`${CONV}::7001`]: { convKey: CONV, userId: '7001', name: '王五', score: 2, lastAt: T0 } }
  });
  assert.equal(grudgeHeatOf(low, CONV, CFG, T0), 0);
  // 老账会过期：7 天前记的 6 分，按 decayDays 衰减后不到 thr
  const stale = normalizeEmotionStore({
    users: { [`${CONV}::7002`]: { convKey: CONV, userId: '7002', name: '赵六', score: 6, lastAt: T0 - 14 * 86400000 } }
  });
  assert.equal(grudgeHeatOf(stale, CONV, CFG, T0), 0);
  assert.doesNotThrow(() => grudgeHeatOf(null, CONV, CFG, T0));
});

test('声音参数：记仇叠上去比光生气更冷，满格直接走冷脸', () => {
  const angry = voiceToneParams({ mood: mood({ anger: 0.8 }) }, CFG);
  const hot = voiceToneParams({ mood: mood({ anger: 0.8 }) }, CFG, { grudgeHeat: 1 });
  assert.ok(hot.temperature < angry.temperature, '记仇要更平：' + angry.temperature + ' → ' + hot.temperature);
  assert.ok(hot.speed > angry.speed, '记仇要更快一点：' + angry.speed + ' → ' + hot.speed);
  assert.ok(hot.rep > angry.rep, '记仇要更重复：' + angry.rep + ' → ' + hot.rep);
  assert.equal(hot.mode, 'cold', '满格记仇不给甜的那档');
  assert.equal(hot.grudgeHeat, 1);
  // 没仇没气：还是基线那档，别乱动
  const calm = voiceToneParams({ mood: mood({}) }, CFG);
  assert.equal(calm.grudgeHeat, 0);
  assert.equal(calm.mode, 'calm');
  assert.equal(calm.temperature, 0);
});

test('按人算账：说给谁听就按谁算，别人欠的不能连坐', () => {
  const store = normalizeEmotionStore({
    users: {
      [`${CONV}::7002`]: { convKey: CONV, userId: '7002', name: '赵六', score: 6, lastAt: T0 },
      [`${CONV}::7003`]: { convKey: CONV, userId: '7003', name: '孙七', score: 0, affinity: 75, lastAt: T0 },
      [`${CONV}::7004`]: { convKey: CONV, userId: '7004', name: '周八', score: 0, affinity: 30, lastAt: T0 },
      'group:999::7002': { convKey: 'group:999', userId: '7002', name: '赵六', score: 6, lastAt: T0 }
    }
  });
  assert.equal(personHeatOf(store, CONV, '7002', CFG, T0), 1, '欠满 6 分的该是满格');
  assert.equal(personHeatOf(store, CONV, '7003', CFG, T0), 0, '没记仇的人不能被别人的仇连坐');
  assert.equal(personHeatOf(store, 'group:999', '7002', CFG, T0), 1, '同一个 QQ 在别的场子照样是仇人');
  assert.equal(personHeatOf(store, CONV, '9999', CFG, T0), 0);
  assert.equal(personHeatOf(store, CONV, '', CFG, T0), 0);
  const heart = personWarmthOf(store, CONV, '7003', CFG, T0);
  assert.ok(heart > 0.85 && heart <= 1, '75 好感该快满：' + heart);
  const familiar = personWarmthOf(store, CONV, '7004', CFG, T0);
  assert.ok(familiar > 0 && familiar < 0.3, '30 好感只是刚熟：' + familiar);
  assert.equal(personWarmthOf(store, CONV, '7002', CFG, T0), 0, '没好感就不给软');
});

test('声音参数：对着心尖上的人，声音自己会软下来', () => {
  const flat = voiceToneParams({ mood: mood({}) }, CFG);
  const warm = voiceToneParams({ mood: mood({}) }, CFG, { warmth: 1 });
  assert.ok(warm.temperature > flat.temperature, '好感要抬温度：' + flat.temperature + ' → ' + warm.temperature);
  assert.ok(warm.speed < flat.speed, '好感要放慢：' + flat.speed + ' → ' + warm.speed);
  assert.ok(warm.rep < flat.rep, '好感要少重复：' + flat.rep + ' → ' + warm.rep);
  assert.equal(warm.warmth, 1);
  // 又恨又亲：记仇优先，别把仇人哄甜了
  const both = voiceToneParams({ mood: mood({}) }, CFG, { grudgeHeat: 1, warmth: 1 });
  assert.equal(both.mode, 'cold', '记仇满格时不许走甜档');
  assert.ok(both.temperature < 0, '记仇压过好感：' + both.temperature);
});

test('按人算账：膈应的人（没骂过她）也该冷一点，不是只有记仇才算', () => {
  const store = normalizeEmotionStore({
    users: {
      'group:456::8001': { convKey: 'group:456', userId: '8001', name: '膈应', score: 0, affinity: -25, lastAt: T0 },
      'group:456::8002': { convKey: 'group:456', userId: '8002', name: '仇人级', score: 0, affinity: -60, lastAt: T0 },
      'group:456::8003': { convKey: 'group:456', userId: '8003', name: '普通人', score: 0, affinity: -5, lastAt: T0 },
      'group:456::8004': { convKey: 'group:456', userId: '8004', name: '好人', score: 0, affinity: 40, lastAt: T0 }
    }
  });
  assert.equal(personChillOf(store, 'group:456', '8001', CFG, T0), 0.38, '-25 好感该是膈应 0.38');
  assert.equal(personChillOf(store, 'group:456', '8002', CFG, T0), 1, '-60 该满格膈应');
  assert.equal(personChillOf(store, 'group:456', '8003', CFG, T0), 0, '-5 还没到膈应线');
  assert.equal(personChillOf(store, 'group:456', '8004', CFG, T0), 0, '好人没有膈应');
  assert.equal(personChillOf(store, 'group:456', '9999', CFG, T0), 0, '不认识的人不膈应');
  const flat = voiceToneParams({ mood: mood({}) }, CFG);
  const cold = voiceToneParams({ mood: mood({}) }, CFG, { chill: 1 });
  assert.ok(cold.temperature < flat.temperature, '膈应要压温度：' + flat.temperature + ' → ' + cold.temperature);
  assert.ok(cold.speed > flat.speed, '膈应要快一点：' + flat.speed + ' → ' + cold.speed);
  assert.ok(cold.rep > flat.rep, '膈应要多重复：' + flat.rep + ' → ' + cold.rep);
  assert.equal(cold.chill, 1);
});
