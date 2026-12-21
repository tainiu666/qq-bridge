import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BASELINE_MOOD, EMOTION_PRIMITIVES, FATIGUE_MAX_KEYS, FATIGUE_MAX_PER_KEY,
  appraise, arousalOf, baselineMood, decayMood,
  describeEmotion, emptyEmotionStore, formatEmotionPrompt,
  forgive, getRelation, grudgeHeatOf, listRelationLedger, listRelations, migrateAttitudeStore, normalizeEmotionConfig,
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
  // 2026-11-26 收窄：只有明确催促的委托才算「使唤」，常规/客气委托不记账。
  assert.ok(ids('赶紧给我画一张').includes('order'), '催着办事才算被使唤');
  assert.ok(!ids('给我画一张').includes('order'), '常规委托不是使唤');
  assert.ok(!ids('麻烦帮我画一张，谢谢').includes('order'), '客气委托不扣好感');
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

test('被冷落：她说完隔几分钟没人理才算一次，且同一段沉默只算一次', () => {
  const store = emptyEmotionStore();
  noteSelfSpoke(store, CONV, T0);
  const soon = obs(store, { text: '今天天气不错', atMs: T0 + 60000 });
  assert.equal(soon.ignoredSelf, false, '她才说完一分钟，别人接话不算冷落');
  const first = obs(store, { text: '今天天气不错', atMs: T0 + 5 * 60000 });
  assert.equal(first.ignoredSelf, true);
  assert.ok(first.events.some((e) => e.id === 'ignore_self'));
  const second = obs(store, { text: '晚饭吃什么', atMs: T0 + 6 * 60000 });
  assert.equal(second.ignoredSelf, false, '同一条她的话只算一次被无视');
  const named = obs(store, { text: '欧鲸鲸你干嘛呢', addressedToSelf: true, atMs: T0 + 7 * 60000 });
  assert.equal(named.ignoredSelf, false, '冲她来的话不算冷落');
});

test('被冷落有冷却：半小时内再没人理也不连环记账', () => {
  const store = emptyEmotionStore();
  noteSelfSpoke(store, CONV, T0);
  assert.equal(obs(store, { text: '随便说说', atMs: T0 + 5 * 60000 }).ignoredSelf, true);
  noteSelfSpoke(store, CONV, T0 + 10 * 60000);
  assert.equal(obs(store, { text: '随便说说', atMs: T0 + 16 * 60000 }).ignoredSelf, false, '冷却期内不许再记');
  noteSelfSpoke(store, CONV, T0 + 40 * 60000);
  assert.equal(obs(store, { text: '随便说说', atMs: T0 + 46 * 60000 }).ignoredSelf, true, '过了冷却才能再记一次');
});

test('管理员找她说话不算「没人接」，而且能让她缓下来', () => {
  const store = emptyEmotionStore();
  const hot = observe(store, { cfg: CFG, convKey: CONV, userId: OWNER, name: '管理员', text: '欧鲸鲸你个废物', addressedToSelf: true, atMs: T0 });
  assert.ok(hot.snapshotAfter.mood.anger > 0.1, '先把她逗毛：' + hot.snapshotAfter.mood.anger);
  noteSelfSpoke(store, CONV, T0 + 60000);
  const ownerTalks = obs(store, { text: '在吗', isOwner: true, userId: OWNER, name: '管理员', atMs: T0 + 10 * 60000 });
  assert.equal(ownerTalks.ignoredSelf, false, '管理员主动找她不算冷落');
  assert.ok(ownerTalks.snapshotAfter.mood.anger < ownerTalks.snapshotBefore.mood.anger, '管理员一开口气就该落一点');
});

test('使唤不会把气顶满：管理员连使唤十次也只是小不爽', () => {
  const store = emptyEmotionStore();
  for (let i = 0; i < 10; i++) {
    obs(store, { text: '欧鲸鲸给我画一张图', addressedToSelf: true, isOwner: true, userId: OWNER, name: '管理员', atMs: T0 + i * 60000 });
  }
  const snap = snapshotOf(store, CONV, CFG, T0 + 10 * 60000);
  assert.ok(snap.mood.anger < 0.45, '连使唤十次不该到火很大：' + snap.mood.anger);
  assert.ok(snap.mood.hurt < 0.4, '委屈也不该堆起来：' + snap.mood.hurt);
  const tone = toneProfile(snap, CFG);
  assert.notEqual(tone.band, 2, '不该直接跳到最重档：' + tone.mode + '/' + tone.band);
});

test('群聊委托：常规/客气不记账，明确催促或贬低才扣；主人也是轻的', () => {
  const ids = (text, extra) => appraise({ text, addressedToSelf: true, hour: 15, ...extra }, CFG, { affinity: 0 }).events.map((e) => e.id);
  for (const t of ['帮我查一下天气', '麻烦画一张，谢谢', '请帮我写个文案，拜托了', '这张图有点糊，帮我改一下']) {
    assert.ok(!ids(t).includes('order'), t + ' 不该记成被使唤');
    assert.ok(!ids(t).includes('tool_use'), t + ' 不该记成工具人');
  }
  assert.ok(ids('赶紧给我画一张').includes('order'), '催着办事要记账');
  assert.ok(ids('快点，帮我查一下').includes('order'));
  assert.ok(ids('你怎么这么磨蹭，画一张图').some((id) => id === 'order' || id === 'tool_use'), '夹贬低的委托要记账');
  // 好感层面：客气委托不扣分（道谢最多加分），催促才扣一点
  const polite = emptyEmotionStore();
  for (let i = 0; i < 5; i++) {
    obs(polite, { text: '帮我查一下这个', addressedToSelf: true, atMs: T0 + i * 60000 });
  }
  assert.equal(getRelation(polite, CONV, '111', CFG, T0 + 5 * 60000).affinity, 0, '五条常规委托不该扣好感');
  const politeThanks = emptyEmotionStore();
  obs(politeThanks, { text: '帮我查一下这个，谢谢', addressedToSelf: true, atMs: T0 });
  assert.ok(getRelation(politeThanks, CONV, '111', CFG, T0).affinity >= 0, '客气委托更不能扣好感');
  const urged = emptyEmotionStore();
  obs(urged, { text: '赶紧给我画一张', addressedToSelf: true, atMs: T0 });
  const urgedRel = getRelation(urged, CONV, '111', CFG, T0);
  assert.ok(urgedRel.affinity < 0, '催着办事要扣一点：' + urgedRel.affinity);
  assert.ok(urgedRel.affinity > -3, '扣得轻，别一条命令就翻脸：' + urgedRel.affinity);
  // 管理员催：主人这边也算轻的，不会进记仇名单
  const boss = emptyEmotionStore();
  obs(boss, { text: '赶紧给我画一张', addressedToSelf: true, isOwner: true, userId: OWNER, name: '爸爸', atMs: T0 });
  const bossRel = getRelation(boss, CONV, OWNER, CFG, T0);
  assert.ok(bossRel.affinity > -3 && bossRel.affinity < 0, '主人催也只是小不爽：' + bossRel.affinity);
  assert.equal(bossRel.grudge, 0);
});

test('客套「谢谢」不能给同句里夹带的骂人洗账', () => {
  const a = appraise({ text: '谢谢，你真蠢', addressedToSelf: true, hour: 15 }, CFG, { affinity: 0 });
  assert.ok(a.disrespect > 0, '剥掉客套后仍要判出攻击：' + a.disrespect);
  assert.ok(a.events.some((e) => e.id === 'insult'), '谢谢 + 骂人要记 insult');
  const store = emptyEmotionStore();
  obs(store, { text: '谢谢，你个废物', addressedToSelf: true, userId: '444', name: '群友' });
  const rel = getRelation(store, CONV, '444', CFG, T0);
  assert.ok(rel.grudge > 0, '夹带的骂人必须进记仇名单：' + rel.grudge);
  assert.ok(rel.affinity < 0);
  // 纯道谢不受影响
  const pure = appraise({ text: '谢谢你，辛苦了', addressedToSelf: true, hour: 15 }, CFG, { affinity: 0 });
  assert.ok(pure.events.some((e) => e.id === 'thanks'));
  assert.ok(!pure.events.some((e) => e.id === 'insult'));
  // 骂人 + 道歉仍然是骂人（软化词不能洗掉辱骂，最多让记仇轻一点）
  const sorry = appraise({ text: '对不起，不过你个废物', addressedToSelf: true, hour: 15 }, CFG, { affinity: 0 });
  assert.ok(sorry.events.some((e) => e.id === 'insult'));
});

test('别人明确 @ / 引用别人时，正面词不记吃醋；真夸鱼照旧', () => {
  const envyOf = (extra, aff = 50) => appraise({ text: '李四这张图画得真好', hour: 15, ...extra }, CFG, { affinity: aff }).events.some((e) => e.id === 'envy');
  assert.equal(envyOf({ addressedToOther: true }), false, '明确 @ 别人时的夸不记吃醋');
  assert.equal(envyOf({}), true, '没指明收件人、只是夸别人时仍保留吃醋语义');
  assert.equal(envyOf({}, 10), false, '关系不远也不吃醋');
  // 冲她来的夸不能被「@ 别人」规则吃掉：结构化收件人里也有她时 addressedToSelf 先赢
  const toHer = appraise({ text: '欧鲸鲸画得真好', addressedToSelf: true, addressedToOther: true, hour: 15 }, CFG, { affinity: 50 });
  assert.ok(toHer.events.some((e) => e.id === 'praise_work'));
  // 引用别人里的正面词同样不记吃醋（桥接会把引用标成 addressedToOther）
  const quoted = appraise({ text: '李四这张图画得真好', targetText: '回复李四：李四这张图画得真好', addressedToOther: true, hour: 15 }, CFG, { affinity: 50 });
  assert.equal(quoted.targeted, false);
  assert.ok(!quoted.events.some((e) => e.id === 'envy'), '引用别人的夸奖不记吃醋');
  // 感谢 / 人身攻击语义保持不变
  assert.ok(appraise({ text: '谢谢你', addressedToSelf: true, hour: 15 }, CFG, { affinity: 50 }).events.some((e) => e.id === 'thanks'));
  assert.ok(appraise({ text: '你这傻逼', hour: 15 }, CFG, { affinity: 50 }).events.some((e) => e.id === 'insult'));
});

test('哄的时候连无聊一起收：不然气消了还是懒得理人', () => {
  const store = emptyEmotionStore();
  const conv = store.convs[CONV] = { mood: mood({ hurt: 1, bored: 1, anger: 0.8 }), moodAt: T0, lastMessageAt: T0, lastIncomingAt: T0, lastSelfAt: 0, ignoredCountedAt: 0, lastIgnoredAt: 0, events: 3, lastEvents: [] };
  sootheMood(store, CONV, { cfg: CFG, nowMs: T0 + 60000, amount: 0.35 });
  assert.ok(conv.mood.bored < 0.5, '无聊该跟着掉：' + conv.mood.bored);
  assert.ok(conv.mood.hurt < 0.5, '委屈该跟着掉：' + conv.mood.hurt);
});

test('冷场和深夜：隔太久会无聊，凌晨会困', () => {
  const store = emptyEmotionStore();
  obs(store, { text: '在吗', atMs: T0, hour: 15 });
  const out = obs(store, { text: '在吗', atMs: T0 + 3 * 3600000, hour: 3 });
  assert.ok(out.events.some((e) => e.id === 'silence'));
  assert.ok(out.events.some((e) => e.id === 'late_night'));
  assert.ok(out.snapshotAfter.mood.tired > BASELINE_MOOD.tired);
});

test('关系：好感一天一封顶，得分天夸才进熟人；骂人掉分快得多', () => {
  const DAY = 86400000;
  // 用本地 10:00 起算：dayKeyOf 走本机时区，固定 UTC 时间会在某些时区跨午夜，
  // 那样「同一天八条」会横跨两个日封顶窗口，测出来就不稳定了。
  const base = new Date(2026, 9, 26, 10, 0, 0).getTime();
  const praiseDay = (store, day) => {
    for (let i = 0; i < 8; i++) {
      obs(store, { text: '你好可爱', addressedToSelf: true, atMs: base + day * DAY + i * 3600000 });
    }
    return getRelation(store, CONV, '111', CFG, base + day * DAY + 8 * 3600000).affinity;
  };
  const store = emptyEmotionStore();
  const day1 = praiseDay(store, 0);
  assert.ok(day1 > 0, '夸八次当然要涨好感：' + day1);
  assert.ok(day1 <= 4, '现行每日封顶（4）+ 慢增：一天八条进不了熟人档：' + day1);
  // 同一天再加八条也刷不上去：每日正向封顶已经把今天的额度用完了
  const capped = praiseDay(store, 0);
  assert.ok(capped - day1 < 0.2, '同一天额外的夸奖不该再涨：' + day1 + ' → ' + capped);
  const day2 = praiseDay(store, 1);
  assert.ok(day2 > day1, '换一天封顶重置，好感继续涨：' + day1 + ' → ' + day2);
  const day3 = praiseDay(store, 2);
  assert.ok(day3 > day2 && day3 <= 12, '前三天仍受新上限约束：' + day3);
  for (let day=3;day<6;day++) praiseDay(store,day);
  const warm = getRelation(store, CONV, '111', CFG, base + 6 * DAY);
  assert.ok(warm.affinity >= 20);
  assert.equal(warm.label, relationTierOf(warm.affinity).label);
  assert.equal(warm.tier, 'familiar', '该进「挺熟」：' + warm.tier + '/' + warm.affinity);

  const cold = emptyEmotionStore();
  for (let i = 0; i < 2; i++) {
    obs(cold, { text: '欧鲸鲸你个废物', atMs: T0 + i * 3600000 });
  }
  const afterTwo = getRelation(cold, CONV, '111', CFG, T0 + 2 * 3600000);
  assert.ok(afterTwo.affinity <= -20, '骂两句就掉一大截（涨得慢扣得狠）：' + afterTwo.affinity);
  for (let i = 2; i < 6; i++) {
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

test('群友关系台账：同一天重启保留好感预算，次日读数归零', () => {
  const store = emptyEmotionStore();
  const today = new Date(2026, 10, 26, 10).getTime();
  for (let i = 0; i < 12; i++) {
    obs(store, { text: '你好可爱', addressedToSelf: true, atMs: today + i * 15 * 60000 });
  }
  const revived = normalizeEmotionStore(JSON.parse(JSON.stringify(store)));
  const readTime = today + 3 * 3600000;
  const [sameDay] = listRelationLedger(revived, CONV, CFG, readTime);
  assert.equal(sameDay.gainToday, CFG.dailyGainCap);
  assert.equal(sameDay.interactions, 12);
  obs(revived, { text: '你好可爱', addressedToSelf: true, atMs: readTime });
  const [nextPraise] = listRelationLedger(revived, CONV, CFG, readTime);
  assert.equal(nextPraise.affinity, sameDay.affinity);
  const [nextDay] = listRelationLedger(revived, CONV, CFG, new Date(2026, 10, 27, 10).getTime());
  assert.equal(nextDay.gainToday, 0);
  assert.equal(Object.values(revived.users)[0].gainToday, CFG.dailyGainCap, '查看台账不写回状态');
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

test('强度归因：档位只看选中情绪自己的增量，不能被别的亮色情绪抬重', () => {
  const t = (over) => toneProfile({ mood: mood(over) }, CFG);
  // 复现：anger 只涨 0.13（本来就轻微），同一时刻 joy 被夸到 0.99。
  // 旧实现拿所有原语的最大增量当 prominence，于是被判成「火很大」。
  const mild = t({ anger: 0.15, joy: 0.99 });
  assert.equal(mild.mode, 'cold', '气的优先级还在');
  assert.equal(mild.band, 0, 'anger=.15 应该还是轻档：' + mild.label + '/band ' + mild.band);
  assert.equal(mild.label, '有点不爽');
  assert.ok(mild.prominence < 0.18, '档位读数只算 anger 的增量：' + mild.prominence);
  // 反向组合：气真满、joy 只涨一点 → 该重就重，也不受别的原语影响
  const heavy = t({ anger: 0.99, joy: 0.15 });
  assert.equal(heavy.mode, 'cold');
  assert.equal(heavy.band, 2, '真火大要进重档：' + heavy.label);
  assert.ok(heavy.prominence > 0.42);
  const heavyVoice = voiceToneParams({ mood: mood({ anger: 0.99, joy: 0.15 }) }, CFG);
  assert.equal(heavyVoice.band, 2, '音色档位要跟着同一套归因走');
  // 别的模式同理：委屈重就是重，不能被 joy 抬高；开心轻就是轻，不能被气压重
  const hurtHeavy = t({ hurt: 0.8, joy: 0.99 });
  assert.equal(hurtHeavy.mode, 'woeful');
  assert.equal(hurtHeavy.band, 2);
  const joyMild = t({ joy: 0.36 });
  assert.equal(joyMild.mode, 'sweet');
  assert.equal(joyMild.band, 0, 'joy 只涨一点点就该是轻档：' + joyMild.band);
  // 边界：0.18 / 0.42 是实测出来的分档门槛
  assert.equal(t({ anger: 0.2 }).band, 1);
  assert.equal(t({ anger: 0.44 }).band, 2);
  // baseline：什么都没发生就平静、档位 0，不出来吓人
  const calm = t({});
  assert.equal(calm.mode, 'calm');
  assert.equal(calm.band, 0);
  assert.equal(calm.prominence, 0);
  // 记仇热度强制 cold 的既有行为不变：模式切冷，但档位读数仍按她自己气的增量算
  const heat = voiceToneParams({ mood: mood({ anger: 0.15, joy: 0.99 }) }, CFG, { grudgeHeat: 1 });
  assert.equal(heat.mode, 'cold');
  assert.equal(heat.band, 0, '记仇不许把一个轻档气抬成「火很大」：' + heat.label);
  // 气在的时候音色也按同一档：轻微生气不该给最冷的参数
  const mildVoice = voiceToneParams({ mood: mood({ anger: 0.15, joy: 0.99 }) }, CFG);
  assert.equal(mildVoice.band, 0, '音色也不能被 joy 抬重');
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

test('夸本事要有正向语境：批评和请求不能靠「画/图」两个字混成夸奖', () => {
  const ids = (text) => appraise({ text, addressedToSelf: true, hour: 15 }, CFG, { affinity: 0 }).events.map((e) => e.id);
  assert.ok(ids('这张图画得真好').includes('praise_work'));
  assert.ok(ids('这张图真好看').includes('praise_work'));
  for (const bad of ['这张图不行', '这张图不好看', '你画得真难看', '画风越来越烂']) {
    assert.ok(!ids(bad).includes('praise_work'), bad + ' 不是夸本事');
    assert.ok(!ids(bad).includes('praise'), bad + ' 也不是普通夸奖');
  }
  assert.ok(!ids('给我画一张图').includes('praise_work'), '请求不是夸奖');
  const envy = appraise({ text: '这张图真难看', hour: 15 }, CFG, { affinity: 50 });
  assert.ok(!envy.events.some((e) => e.id === 'envy'), '批评别人画得差不该吃醋');
});

test('作品投诉：不记道歉、不升级成催促、身体词不当黄腔，独立辱骂仍落账', () => {
  const ids = (text, extra) => appraise({ text, addressedToSelf: true, hour: 15, ...extra }, CFG, { affinity: 0 }).events.map((e) => e.id);
  // 「帮我改一下」不是「我改」的自我认错；原来的 RE_APOLOGY 会把每个改图请求都当道歉
  assert.ok(ids('我改还不行吗').includes('apology'), '自我认错语境保留');
  assert.ok(ids('我改，别生气了').includes('apology'));
  for (const t of ['这张图有点糊，帮我改一下', '帮我改一下这张图', '麻烦帮我改一下，谢谢', '这张图不行，帮我改！']) {
    assert.ok(!ids(t).includes('apology'), t + ' 不该被认成道歉');
    assert.ok(!ids(t).includes('order') && !ids(t).includes('tool_use'), t + ' 不该记成被使唤');
  }
  // 作品负评里的脏词：是嫌画，不是催人，也不该升级成骂人或催单
  const harsh = ids('这张图垃圾，帮我改一下');
  assert.ok(harsh.includes('feedback'), '本来就是作品负评：' + harsh.join(','));
  assert.ok(!harsh.includes('order') && !harsh.includes('tool_use'), '作品负评不能传给催促分支：' + harsh.join(','));
  assert.ok(!harsh.includes('insult'), '吐槽作品不是人身攻击：' + harsh.join(','));
  // 纯作品意见里的身体词：腿/糊/歪是画面描述，不是黄腔
  const leg = ids('这张图腿画歪了，帮我改一下');
  assert.ok(leg.includes('feedback'), '应只记作品反馈：' + leg.join(','));
  assert.ok(!leg.includes('dirty_talk') && !leg.includes('flirt'), '身体词不能被当成调情/骚扰：' + leg.join(','));
  // 另起一截的真实辱骂照旧落账（作品负评不能整条豁免）
  assert.ok(ids('这张图不行，你个废物').includes('insult'), '同一句里的真正辱骂要落账');
  const mixed = ids('这张图不行，大肥鱼你真蠢');
  assert.ok(mixed.includes('feedback') && mixed.includes('insult'), '点名也不能把辱骂混进作品反馈');
  assert.ok(ids('帮我改一下，你真蠢').includes('insult'));
  assert.ok(ids('插画不行，操你').includes('insult') || ids('插画不行，操你').includes('dirty_talk'),
    '作品分句之外的骚扰不能因为聊画就不算');
  // 好感/心情层面：作品反馈不扣分不记仇
  const store = emptyEmotionStore();
  for (let i = 0; i < 5; i++) {
    obs(store, { text: '这张图垃圾，帮我改一下', addressedToSelf: true, userId: '555', name: '群友', atMs: T0 + i * 60000 });
  }
  assert.equal(getRelation(store, CONV, '555', CFG, T0 + 5 * 60000).affinity, 0, '作品反馈不扣好感');
  assert.equal(getRelation(store, CONV, '555', CFG, T0 + 5 * 60000).grudge, 0, '作品反馈不进记仇名单');
  const snap = snapshotOf(store, CONV, CFG, T0 + 5 * 60000);
  assert.ok(Math.abs(snap.mood.anger - BASELINE_MOOD.anger) < 0.02, '作品反馈不动她的气：' + snap.mood.anger);
  // 主人改图负评：不记仇，也不套「主人凶她=调情」
  const boss = appraise({ text: '这图画得跟垃圾一样，重画', addressedToSelf: true, isOwner: true, hour: 15 }, CFG, { affinity: 0 });
  assert.ok(boss.events.some((e) => e.id === 'feedback'));
  assert.ok(!boss.events.some((e) => e.id === 'rough_flirt'), '改图负评不是调情：' + boss.events.map((e) => e.id).join(','));
  assert.ok(!boss.events.some((e) => e.id === 'insult'));
});

test('复读同一句夸奖不再白刷好感，但隔开时间或骂人照样算数', () => {
  const store = emptyEmotionStore();
  const gains = [];
  for (let i = 0; i < 5; i++) {
    const before = getRelation(store, CONV, '111', CFG, T0 + i * 60000).affinity;
    obs(store, { text: '你好可爱', addressedToSelf: true, atMs: T0 + i * 60000 });
    const after = getRelation(store, CONV, '111', CFG, T0 + i * 60000).affinity;
    gains.push(after - before);
  }
  assert.ok(gains[0] > gains[1] && gains[1] > gains[2], '同一句话连刷的好感收益要递减：' + gains.join(' > '));
  assert.ok(gains[4] < gains[0] * 0.6, '第五遍应低于第一遍六成：' + gains.join(' / '));
  // 隔开疲劳窗口后同一句话恢复完整收益
  obs(store, { text: '你好可爱', addressedToSelf: true, atMs: T0 + 60 * 60000 });
  const spaced = getRelation(store, CONV, '111', CFG, T0 + 60 * 60000).affinity;
  assert.ok(spaced > 0);
  // 真骂人不受正向疲劳影响：记仇照记、strike 照留
  const insult = obs(store, { text: '你这傻逼', addressedToSelf: true, atMs: T0 + 61 * 60000 });
  assert.ok(insult.events.some((e) => e.id === 'insult'));
  assert.ok(getRelation(store, CONV, '111', CFG, T0 + 61 * 60000).grudge > 0, '真挨骂不能被疲劳吞掉');
  assert.ok((store.users[`${CONV}::111`].strikes || []).length > 0);
});

test('深夜影响按时间限流：同一晚刷多少条都只吃一次', () => {
  const store = emptyEmotionStore();
  const first = obs(store, { text: '在吗', atMs: T0, hour: 23 });
  assert.ok(first.events.some((e) => e.id === 'late_night'));
  const spam = obs(store, { text: '还在吗', atMs: T0 + 60000, hour: 23 });
  assert.ok(!spam.events.some((e) => e.id === 'late_night'), '一分钟内第二条不该再叠困意');
  assert.equal(store.convs[CONV].lastLateNightAt, T0, '深夜时间戳要存下来');
  const later = obs(store, { text: '凌晨了', atMs: T0 + CFG.lateNightCooldownMin * 60000, hour: 2 });
  assert.ok(later.events.some((e) => e.id === 'late_night'), '过了间隔才允许再吃一次');
});

test('被无视只记心情，不拿路人的好感出气；真回复和主人搭话会关掉窗口', () => {
  const store = emptyEmotionStore();
  noteSelfSpoke(store, CONV, T0);
  const targeted = obs(store, { text: '在吗', addressedToSelf: true, atMs: T0 + 5 * 60000 });
  assert.equal(targeted.ignoredSelf, false, '冲她来的回复不算冷落');
  assert.equal(store.convs[CONV].lastIgnoredAt, 0, '真回复不能消费 ignore 冷却');
  noteSelfSpoke(store, CONV, T0 + 10 * 60000);
  const ambient = obs(store, { text: '随便说说', atMs: T0 + 16 * 60000 });
  assert.equal(ambient.ignoredSelf, true, '之后的无关群聊仍应记一次被冷落');
  assert.equal(getRelation(store, CONV, '111', CFG, T0 + 16 * 60000).affinity, 0, '无关路人不用为「没人接」掉好感');
  const ownerStore = emptyEmotionStore();
  noteSelfSpoke(ownerStore, CONV, T0);
  const owner = obs(ownerStore, { text: '在吗', isOwner: true, userId: OWNER, name: '爸爸', atMs: T0 + 5 * 60000 });
  assert.equal(owner.ignoredSelf, false);
  assert.equal(ownerStore.convs[CONV].ignoredCountedAt, T0, '主人搭话要关掉待处理的冷落窗口');
  assert.equal(obs(ownerStore, { text: '随便', atMs: T0 + 6 * 60000 }).ignoredSelf, false);
});

test('无事件也会标记 mutated：主人平静安抚和最后来消息时间都要能触发保存', () => {
  const store = emptyEmotionStore();
  const out = obs(store, { text: '在吗', isOwner: true, userId: OWNER, name: '爸爸', atMs: T0 });
  assert.equal(out.changed, false, '没有事件');
  assert.equal(out.mutated, true, '但 lastIncomingAt / 主人安抚已经改了状态');
  assert.equal(store.convs[CONV].lastIncomingAt, T0);
});

test('记仇衰钟和好感钟分开：涨好感或哄人不给旧账续命', () => {
  const old = T0 - 7 * 86400000;
  const store = normalizeEmotionStore({
    convs: { [CONV]: { mood: mood({}), moodAt: T0, lastMessageAt: old, lastIncomingAt: old } },
    users: {
      [`${CONV}::111`]: { convKey: CONV, userId: '111', name: '王五', score: 4, affinity: 0, scoreAt: old, lastAt: old }
    }
  });
  obs(store, { text: '你好可爱', addressedToSelf: true, atMs: T0 });
  const rel = getRelation(store, CONV, '111', CFG, T0);
  assert.ok(rel.affinity > 0, '好感照常涨');
  assert.ok(rel.grudge > 1.9 && rel.grudge < 2.1, '旧仇继续按 scoreAt 半衰，不能因为涨好感回到 4：' + rel.grudge);
  const warmOld = T0 - 21 * 86400000;
  const warm = normalizeEmotionStore({
    convs: { [CONV]: { mood: mood({ anger: 0.4 }), moodAt: warmOld, lastMessageAt: warmOld, lastIncomingAt: warmOld } },
    users: {
      [`${CONV}::222`]: { convKey: CONV, userId: '222', name: '赵六', score: 4, affinity: 40, scoreAt: warmOld, lastAt: warmOld }
    }
  });
  sootheMood(warm, CONV, { cfg: CFG, nowMs: T0, amount: 0.35 });
  const eased = getRelation(warm, CONV, '222', CFG, T0);
  assert.ok(eased.affinity < 30, '哄人不能把已经衰减的旧好感刷新回 40：' + eased.affinity);
  assert.ok(eased.grudge < 1, '旧仇衰减后再乘 0.35：' + eased.grudge);
});

test('高记仇压过亮色心情：标签和音色底子一起走冷档', () => {
  const happy = voiceToneParams({ mood: mood({ joy: 1 }) }, CFG);
  const hot = voiceToneParams({ mood: mood({ joy: 1 }) }, CFG, { grudgeHeat: 1 });
  const cold = voiceToneParams({ mood: mood({ anger: 1 }) }, CFG);
  assert.equal(hot.mode, 'cold');
  assert.equal(hot.label, cold.label, '满格记仇要用冷档标签，不能写「雀跃」');
  assert.ok(hot.temperature < happy.temperature, '开心心情不能把仇人的声音抬暖：' + happy.temperature + ' → ' + hot.temperature);
  assert.ok(hot.temperature < 0);
  assert.equal(voiceToneParams({ mood: mood({}) }, CFG).mode, 'calm', '平静时仍走平静');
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

test('实际收件人：私聊/结构化 @ 她算；明确对别人说时名字与第二人称兜底闭嘴', () => {
  // 元数据直接指向她：哪怕正文是空的，也算「冲她来」。
  assert.equal(appraise({ text: '', addressedToSelf: true, hour: 15 }, CFG, { affinity: 0 }).targeted, true);
  assert.equal(appraise({ text: '', addressedToSelf: true, addressedToOther: true, hour: 15 }, CFG, { affinity: 0 }).targeted, true,
    '至少有一个真实收件人是她时，@ 别人也不能把 addressed 压掉');
  // 群里没有结构化收件人时，仍保留她自己文字里的名字 / 第二人称兜底。
  assert.equal(appraise({ text: '欧鲸鲸你好可爱', hour: 15 }, CFG, { affinity: 0 }).targeted, true);
  assert.equal(appraise({ text: '你这傻逼', hour: 15 }, CFG, { affinity: 0 }).targeted, true);
  // 明确 @ 别人 / 引用别人：她自己文字里的名字和第二人称都不再作数。
  const atOther = appraise({ text: '欧鲸鲸你个废物', targetText: '@李四 欧鲸鲸你个废物', addressedToOther: true, hour: 15 }, CFG, { affinity: 0 });
  assert.equal(atOther.targeted, false, '@ 别人时名字兜底必须让路');
  assert.ok(!atOther.events.some((e) => e.id === 'insult'));
  const quoteOther = appraise({ text: '你这傻逼', targetText: '回复李四：你这傻逼', addressedToOther: true, hour: 15 }, CFG, { affinity: 0 });
  assert.equal(quoteOther.targeted, false, '引用别人时第二人称兜底必须让路');
});

test('实际收件人：隐式兜底只用说话人自己的文字，不被引用原文/展开 @ 昵称污染', () => {
  const quoted = appraise({ text: '', targetText: '[回复 张三] 欧鲸鲸你个废物', hour: 15 }, CFG, { affinity: 0 });
  assert.equal(quoted.targeted, false, '引用里的名字不能替说话人认领');
  assert.ok(!quoted.events.some((e) => e.id === 'insult'));
  const quotedSecondPerson = appraise({ text: '今天天气不错', targetText: '@某人 你这傻逼', hour: 15 }, CFG, { affinity: 0 });
  assert.equal(quotedSecondPerson.targeted, false, '展开的 @ 昵称 / 引用里的第二人称都不参与兜底');
  const ownName = appraise({ text: '欧鲸鲸你好可爱', targetText: '[回复 张三] 今天天气不错', hour: 15 }, CFG, { affinity: 0 });
  assert.equal(ownName.targeted, true, '没有结构化收件人时，自己文字里的名字照旧认');
  assert.ok(ownName.events.some((e) => e.id === 'praise'));
});

function seededRelationStore(rows, moodOver = {}) {
  const users = {};
  for (const [id, row] of Object.entries(rows)) {
    users[`${CONV}::${id}`] = {
      convKey: CONV,
      userId: id,
      name: row.name,
      score: row.score ?? 0,
      affinity: row.affinity ?? 0,
      lastAt: row.lastAt ?? T0,
      strikes: row.strikes ?? []
    };
  }
  const convs = {
    [CONV]: {
      mood: mood(moodOver), moodAt: T0, lastMessageAt: T0, lastIncomingAt: T0,
      lastSelfAt: 0, ignoredCountedAt: 0, lastIgnoredAt: 0, events: 1, lastEvents: []
    }
  };
  return normalizeEmotionStore({ convs, users });
}

test('赦免：精确 QQ 优先，不会顺手清掉同名/相似名的别人', () => {
  const store = seededRelationStore({
    '7001': { name: '同名的人', score: 4, affinity: -10 },
    '7002': { name: '7001', score: 4, affinity: -10 }
  }, { anger: 0.8 });
  const before = snapshotOf(store, CONV, CFG, T0);
  const out = forgive(store, CONV, '7001', { cfg: CFG, nowMs: T0 });
  assert.equal(out.changed, true);
  assert.equal(out.reason, 'pardoned');
  assert.equal(getRelation(store, CONV, '7001', CFG, T0).grudge, 0);
  assert.equal(getRelation(store, CONV, '7002', CFG, T0).grudge, 4, '名字恰好叫 7001 的另一个人不能被误伤');
  const after = snapshotOf(store, CONV, CFG, T0);
  assert.ok(after.mood.anger < before.mood.anger, '真的划掉账之后共享心情可以缓一点');
});

test('赦免：唯一精确名字优先于子串；唯一子串也能命中', () => {
  const store = seededRelationStore({
    '7001': { name: '张三', score: 4 },
    '7002': { name: '张三丰', score: 4 },
    '7003': { name: '李四', score: 4 }
  });
  const out = forgive(store, CONV, '张三', { cfg: CFG, nowMs: T0 });
  assert.equal(out.changed, true);
  assert.equal(getRelation(store, CONV, '7001', CFG, T0).grudge, 0);
  assert.equal(getRelation(store, CONV, '7002', CFG, T0).grudge, 4, '精确名字不能变成子串误伤');
  const sub = forgive(store, CONV, '三丰', { cfg: CFG, nowMs: T0 });
  assert.equal(sub.changed, true);
  assert.equal(getRelation(store, CONV, '7002', CFG, T0).grudge, 0, '唯一子串应命中张三丰');
  assert.equal(getRelation(store, CONV, '7003', CFG, T0).grudge, 4);
});

test('赦免：歧义/查无此人/本来没债都不许改分数、好感或心情', () => {
  const store = seededRelationStore({
    '7001': { name: '张三', score: 4, affinity: -20 },
    '7002': { name: '张三丰', score: 3, affinity: -15 },
    '7003': { name: '李四', score: 0, affinity: 30 }
  }, { anger: 0.8, hurt: 0.5 });
  const before = snapshotOf(store, CONV, CFG, T0);
  const beforeAff = [7001, 7002, 7003].map((id) => getRelation(store, CONV, String(id), CFG, T0).affinity);

  const ambiguous = forgive(store, CONV, '张', { cfg: CFG, nowMs: T0 });
  assert.equal(ambiguous.changed, false);
  assert.equal(ambiguous.reason, 'ambiguous');
  assert.equal(ambiguous.candidates.length, 2);
  const missing = forgive(store, CONV, '王五', { cfg: CFG, nowMs: T0 });
  assert.equal(missing.changed, false);
  assert.equal(missing.reason, 'not-found');
  const noDebt = forgive(store, CONV, '李四', { cfg: CFG, nowMs: T0 });
  assert.equal(noDebt.changed, false);
  assert.equal(noDebt.reason, 'no-grudge');

  assert.equal(getRelation(store, CONV, '7001', CFG, T0).grudge, 4);
  assert.equal(getRelation(store, CONV, '7002', CFG, T0).grudge, 3);
  assert.deepEqual([7001, 7002, 7003].map((id) => getRelation(store, CONV, String(id), CFG, T0).affinity), beforeAff,
    '未知/歧义/无债都不许改好感');
  const after = snapshotOf(store, CONV, CFG, T0);
  assert.equal(after.mood.anger, before.mood.anger, '没实际赦免就不许偷偷消气');
  assert.equal(after.mood.hurt, before.mood.hurt);
});

test('赦免：整会话只清真实欠账，不反复给无债的人涨好感', () => {
  const store = seededRelationStore({
    '7001': { name: '张三', score: 4, affinity: -20 },
    '7002': { name: '李四', score: 0, affinity: 30 },
    '7003': { name: '王五', score: 0, affinity: 0 }
  }, { anger: 0.8 });
  const before = snapshotOf(store, CONV, CFG, T0);
  const first = forgive(store, CONV, '', { cfg: CFG, nowMs: T0 });
  assert.equal(first.changed, true);
  assert.equal(first.affected.length, 1, '只应处理还有账的张三');
  assert.equal(getRelation(store, CONV, '7001', CFG, T0).grudge, 0);
  const paid = getRelation(store, CONV, '7001', CFG, T0).affinity;
  assert.ok(paid > -20);
  assert.equal(getRelation(store, CONV, '7002', CFG, T0).affinity, 30, '无债的人好感不许被顺手抬高');
  assert.equal(getRelation(store, CONV, '7003', CFG, T0).affinity, 0);
  const after = snapshotOf(store, CONV, CFG, T0);
  assert.ok(after.mood.anger < before.mood.anger, '整会话赦免可以缓共享心情');

  const second = forgive(store, CONV, '', { cfg: CFG, nowMs: T0 + 1000 });
  assert.equal(second.changed, false);
  assert.equal(getRelation(store, CONV, '7001', CFG, T0 + 1000).affinity, paid, '再喊一次原谅不能重复涨好感');
});

test('群聊里的强烈情绪只给群友语气参考，接主人时只给读数', () => {
  const store = emptyEmotionStore();
  const conv = store.convs[CONV] = { mood: mood({ anger: 1, hurt: 1, bored: 1 }), moodAt: T0, lastMessageAt: T0, lastIncomingAt: T0, lastSelfAt: 0, ignoredCountedAt: 0, lastIgnoredAt: 0, events: 3, lastEvents: [] };
  const opts = { nowMs: T0 + 60000, ownerQQ: OWNER };
  const text = formatEmotionPrompt(store, CONV, CFG, opts);
  const ownerText = formatEmotionPrompt(store, CONV, CFG, { ...opts, ownerReply: true });
  assert.match(text, /对群友的语气参考/);
  assert.match(text, /只针对当下确实挑衅的群友/);
  assert.match(ownerText, /【此刻的心情】[\s\S]*心情值/);
  assert.match(ownerText, /他有事找你就照常回应/);
  assert.doesNotMatch(ownerText, /语气参考|语气：|主动：|记仇名单/);
  const tone = toneProfile(snapshotOf(store, CONV, CFG, T0 + 60000), CFG);
  assert.ok(tone.band >= 1, '这条测试要在大情绪下跑：' + tone.mode + '/' + tone.band);
  assert.ok(conv.mood.hurt === 1, '状态没丢');
});

test('开心时可以接梗，群聊的高兴档不要求抬杠或连发', () => {
  const store = emptyEmotionStore();
  store.convs[CONV] = { mood: mood({ joy: 1 }), moodAt: T0 };
  const snap = snapshotOf(store, CONV, CFG, T0);
  assert.equal(toneProfile(snap, CFG).mode, 'playful');
  const text = formatEmotionPrompt(store, CONV, CFG, { nowMs: T0 });
  assert.match(text, /笑着认一句/);
  assert.doesNotMatch(text, /抬杠|爱还嘴|抢话|连着发/);
});

// ---- 重复刺激窗口：计分和 UI 的最近事件分开（2026-11-26） ----------------
// 老 bug：observe 拿 lastEvents 的最近 8 条当疲劳窗口，八张图就能把刚说的两次
// 「谢谢」挤出数组，第三次「谢谢」于是被当成第一遍。下面按场景钉住修复。

function eventOf(out, id) {
  return out.events.find((e) => e.id === id);
}

function feedMedia(store, fromMs, count) {
  for (let i = 0; i < count; i++) {
    obs(store, { text: '', hasMedia: true, atMs: fromMs + i * 60000 });
  }
}

test('重复刺激窗口：八张图也挤不掉窗口里的两次「谢谢」', () => {
  const store = emptyEmotionStore();
  obs(store, { text: '谢谢', addressedToSelf: true, atMs: T0 });
  obs(store, { text: '谢啦', addressedToSelf: true, atMs: T0 + 60000 });
  feedMedia(store, T0 + 2 * 60000, 8);
  const conv = store.convs[CONV];
  assert.equal(conv.lastEvents.length, 8, 'UI 那份还是只留 8 条');
  assert.ok(!conv.lastEvents.some((e) => e.id === 'thanks'), '图确实把 UI 里的谢谢挤光了（旧 bug 现场）');
  const third = obs(store, { text: '谢谢', addressedToSelf: true, atMs: T0 + 10 * 60000 });
  assert.equal(eventOf(third, 'thanks').fatigue, 0.53, '计分窗口里两次历史都还在：1/(1+0.45*2)');
  assert.equal(store.convs[CONV].fatigue.ev.thanks.length, 3);
});

test('同人同文：图堆里同一句话的复读收益照旧被压', () => {
  const store = emptyEmotionStore();
  const first = obs(store, { text: '你好可爱', addressedToSelf: true, atMs: T0 });
  assert.equal(eventOf(first, 'praise').relFactor, 1, '第一遍没有历史');
  feedMedia(store, T0 + 60000, 8);
  const again = obs(store, { text: '你好可爱', addressedToSelf: true, atMs: T0 + 9 * 60000 });
  assert.equal(eventOf(again, 'praise').relFactor, 0.69, '同人同文历史仍在窗口：1/(1+0.45*1)');
  const other = obs(store, { text: '你好可爱', addressedToSelf: true, userId: '222', name: '张三', atMs: T0 + 10 * 60000 });
  assert.equal(eventOf(other, 'praise').relFactor, 1, '换个人说同一句不算复读');
});

test('跨窗口恢复：出了疲劳窗口，同一句话重新算满', () => {
  const store = emptyEmotionStore();
  obs(store, { text: '你好可爱', addressedToSelf: true, atMs: T0 });
  feedMedia(store, T0 + 60000, 8);
  const spaced = obs(store, { text: '你好可爱', addressedToSelf: true, atMs: T0 + (CFG.fatigueWindowMin + 1) * 60000 });
  assert.equal(eventOf(spaced, 'praise').relFactor, 1, '过期条目已被窗口淘汰');
  assert.equal(eventOf(spaced, 'praise').fatigue, 1, '同事件也不再打折');
  assert.equal(store.convs[CONV].fatigue.ev.praise.length, 1, '窗口里只剩刚放进去的这一条');
});

test('重启归一化：计分窗口跟着存档一起回来', () => {
  const store = emptyEmotionStore();
  obs(store, { text: '谢谢', addressedToSelf: true, atMs: T0 });
  obs(store, { text: '谢谢', addressedToSelf: true, atMs: T0 + 60000 });
  feedMedia(store, T0 + 2 * 60000, 8);
  const revived = normalizeEmotionStore(JSON.parse(JSON.stringify(store)));
  assert.equal(revived.convs[CONV].fatigue.ev.thanks.length, 2, '计分历史不能因为重启就丢');
  const cont = obs(revived, { text: '谢谢', addressedToSelf: true, atMs: T0 + 9 * 60000 });
  assert.equal(eventOf(cont, 'thanks').fatigue, 0.53, '重启后连刷照旧被压');
  assert.equal(revived.convs[CONV].lastEvents.length, 8);
});

test('旧存档没有计分窗口：用 lastEvents 冷启动，升级那一刻不白送', () => {
  const legacy = {
    version: 2,
    convs: {
      [CONV]: {
        mood: mood({}), moodAt: T0 + 60000, lastMessageAt: T0 + 60000,
        lastEvents: [
          { id: 'thanks', at: T0, w: 1, uid: '', textHash: '' },
          { id: 'thanks', at: T0 + 30000, w: 1, uid: '', textHash: '' }
        ]
      }
    },
    users: {}
  };
  const store = normalizeEmotionStore(legacy);
  assert.equal(store.convs[CONV].fatigue.ev.thanks.length, 2, '老存档的 8 条要能转成计分窗口');
  const next = obs(store, { text: '谢谢', addressedToSelf: true, atMs: T0 + 120000 });
  assert.equal(eventOf(next, 'thanks').fatigue, 0.53, '升级后第一句仍算第三遍');
});

test('状态上限：计分窗口有硬顶，UI 事件只留 8 条，过期条目自动清', () => {
  const store = emptyEmotionStore();
  for (let i = 0; i < 40; i++) {
    obs(store, { text: '谢谢', addressedToSelf: true, atMs: T0 + i * 1000 });
  }
  const conv = store.convs[CONV];
  assert.ok(conv.fatigue.ev.thanks.length <= FATIGUE_MAX_PER_KEY, '单键有上限：' + conv.fatigue.ev.thanks.length);
  assert.ok(conv.lastEvents.length <= 8, 'UI 事件不涨：' + conv.lastEvents.length);
  for (let i = 0; i < 120; i++) {
    obs(store, { text: '你好可爱' + '呀'.repeat(i % 20) + i, addressedToSelf: true, atMs: T0 + i * 1000 });
  }
  const f = store.convs[CONV].fatigue;
  assert.ok(Object.keys(f.tx).length <= FATIGUE_MAX_KEYS, 'tx 键数有上限：' + Object.keys(f.tx).length);
  assert.ok(Object.keys(f.ev).length <= FATIGUE_MAX_KEYS, 'ev 键数有上限：' + Object.keys(f.ev).length);
  for (const k of Object.keys(f.tx)) assert.ok(f.tx[k].length <= FATIGUE_MAX_PER_KEY, 'tx 单键有上限：' + k);
  assert.ok(conv.lastEvents.length <= 8);
  // 跳到一天以后：窗口外条目必须全清，不落盘发霉
  const later = obs(store, { text: '你好可爱', addressedToSelf: true, atMs: T0 + 24 * 60 * 60000 });
  const after = store.convs[CONV].fatigue;
  // 正向事件同时保留个人计数和兼容旧版本的汇总计数。
  assert.ok(after.ev.praise?.length);
  for (const entries of Object.values(after.ev)) {
    assert.deepEqual(entries,[T0 + 24 * 60 * 60000], '每个计数只应留下新消息');
  }
  assert.equal(Object.keys(after.tx).length, 1, 'tx 也只剩这一次的键');
  assert.equal(eventOf(later, 'praise').fatigue, 1);
});
