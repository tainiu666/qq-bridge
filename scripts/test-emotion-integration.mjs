// 情绪引擎：端到端回归（真桥接代码 + 假 QQ 后端）。
//
// 验的是四条真链路：
//   1) 唤醒提示词里确实带着「此刻的心情」这一段；
//   2) 被人指着骂之后，心情转冷、记仇段出现、情绪库落盘到 state/emotion.json；
//   3) 管理员凶她只算调情（不记仇），管理员哄她气能掉一大半；
//   4) 语音合成拿到的情绪偏置随心情走（生气时是冷的那档）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { bridgeHarness } from './audit-bridge-harness.mjs';
import { normalizeEmotionConfig, snapshotOf } from '../src/emotion.js';

let failures = 0;
async function test(name, run) {
  try { await run(); console.log('PASS', name); }
  catch (error) { failures++; console.error('FAIL', name, '—', error?.stack ?? error); }
}

const OWNER = 123; // = harness 默认 config.ownerQQ
const CFG = normalizeEmotionConfig();

function groupEvent({ userId, text, messageId, name = '测试群友' }) {
  return {
    self_id: 3333333333,
    user_id: userId,
    message_id: messageId,
    message: [{ type: 'text', data: { text } }],
    raw_message: text,
    sender: { nickname: name, card: name }
  };
}

function say(h, userId, text, messageId, name) {
  return h.handleIncoming('group', '456', groupEvent({ userId, text, messageId, name }), h.cfg);
}

function moodOf(h, key) {
  return snapshotOf(h.emotionStore, key, CFG, Date.now());
}

await test('唤醒提示词带上「此刻的心情」，没被惹的时候不出现记仇段', async () => {
  const h = await bridgeHarness({ config: { ownerQQ: OWNER } });
  try {
    h.setMode('reserved2');
    await say(h, 7001, '欧鲸鲸你好可爱', 1, '王五');
    const prompt = h.buildWakePromptV2('group:456', 'message');
    assert.ok(prompt.includes('【此刻的心情】'), '提示词必须带心情段，实际：' + prompt.slice(0, 300));
    assert.ok(prompt.includes('自己的读数'), '读数段要在');
    assert.ok(prompt.includes('这一阵只能这么说话'), '说话方式段要在');
    assert.ok(!prompt.includes('脾气·记仇名单'), '没被骂就不该有名单');
  } finally { await h.close(); }
});

await test('被指着骂：心情转冷、记仇段点名、情绪库落盘', async () => {
  const h = await bridgeHarness({ config: { ownerQQ: OWNER } });
  try {
    h.setMode('reserved2');
    const before = moodOf(h, 'group:456');
    await say(h, 7002, '你这傻逼闭嘴', 11, '李四');
    await say(h, 7002, '你这废物', 12, '李四');
    const after = moodOf(h, 'group:456');
    assert.ok(after.mood.anger > before.mood.anger + 0.15, '生气要明显上来：' + before.mood.anger + ' → ' + after.mood.anger);
    assert.ok(after.valence < 0, '心情值该是负的（堵得慌）');
    const prompt = h.buildWakePromptV2('group:456', 'message');
    assert.ok(prompt.includes('脾气·记仇名单'), '记仇段要出来');
    assert.ok(prompt.includes('李四（'), '要点名骂她的人');
    await new Promise((resolve) => setTimeout(resolve, 900));
    const file = path.join(h.temp, 'state', 'emotion.json');
    assert.ok(fs.existsSync(file), '情绪库要落盘到 state/emotion.json');
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.ok(saved.convs && saved.convs['group:456'], '落盘内容要含这个会话');
  } finally { await h.close(); }
});

await test('管理员凶她算调情不算记仇：没有名单，还带点羞', async () => {
  const h = await bridgeHarness({ config: { ownerQQ: OWNER } });
  try {
    h.setMode('reserved2');
    const before = moodOf(h, 'group:456');
    await say(h, OWNER, '你这傻逼闭嘴', 21, '爸爸');
    await say(h, OWNER, '你这废物', 22, '爸爸');
    const prompt = h.buildWakePromptV2('group:456', 'message');
    assert.ok(!prompt.includes('脾气·记仇名单'), '管理员永远不进名单');
    const after = moodOf(h, 'group:456');
    assert.ok(after.mood.shy > before.mood.shy + 0.1, '该羞起来：' + before.mood.shy + ' → ' + after.mood.shy);
    assert.ok(after.mood.anger < 0.5, '不能真生气：' + after.mood.anger);
  } finally { await h.close(); }
});

await test('管理员哄两句：气掉一大半', async () => {
  const h = await bridgeHarness({ config: { ownerQQ: OWNER } });
  try {
    h.setMode('reserved2');
    await say(h, 7003, '你这傻逼', 31, '赵六');
    await say(h, 7003, '你这废物', 32, '赵六');
    const before = moodOf(h, 'group:456');
    assert.ok(before.mood.anger > 0.25, '先得气起来：' + before.mood.anger);
    await say(h, OWNER, '抱抱，别气了，我最疼你', 33, '爸爸');
    const after = moodOf(h, 'group:456');
    assert.ok(after.mood.anger < before.mood.anger * 0.6, '哄完气要掉一大半：' + before.mood.anger + ' → ' + after.mood.anger);
    assert.ok(after.mood.joy >= before.mood.joy, '开心不能往下走');
  } finally { await h.close(); }
});

await test('两个会话各记各的心情，不串场', async () => {
  const h = await bridgeHarness({ config: { ownerQQ: OWNER, allow: { private: ['123'], groups: ['456', '789'] } } });
  try {
    h.setMode('reserved2');
    await h.handleIncoming('group', '456', groupEvent({ userId: 7004, text: '你这傻逼', messageId: 41, name: '孙七' }), h.cfg);
    await h.handleIncoming('group', '789', groupEvent({ userId: 7004, text: '欧鲸鲸你好可爱', messageId: 42, name: '孙七' }), h.cfg);
    const cold = moodOf(h, 'group:456');
    const warm = moodOf(h, 'group:789');
    assert.ok(cold.mood.anger > warm.mood.anger + 0.15, '被骂的群该更气：' + cold.mood.anger + ' vs ' + warm.mood.anger);
    assert.ok(warm.mood.joy > cold.mood.joy + 0.1, '被夸的群该更开心：' + warm.mood.joy + ' vs ' + cold.mood.joy);
    const p456 = h.buildWakePromptV2('group:456', 'message');
    const p789 = h.buildWakePromptV2('group:789', 'message');
    assert.ok(p456.includes('脾气·记仇名单'), '被骂的群有名单');
    assert.ok(!p789.includes('脾气·记仇名单'), '被夸的群没有名单');
  } finally { await h.close(); }
});

await test('语音的情绪偏置：生气时走冷的那档，参数是数字', async () => {
  const h = await bridgeHarness({ config: { ownerQQ: OWNER } });
  try {
    h.setMode('reserved2');
    await say(h, 7005, '你这傻逼闭嘴', 51, '周八');
    await say(h, 7005, '你这废物', 52, '周八');
    const bias = h.emotionVoiceBiasV2('group:456');
    assert.ok(bias, '要有情绪偏置');
    assert.equal(typeof bias.speed, 'number', 'speed 要是数字');
    assert.equal(typeof bias.temperature, 'number', 'temperature 要是数字');
    assert.ok(bias.band >= 1, '生气该有档位：' + bias.band);
    assert.ok(bias.mode === 'cold', '生气时说话模式该是冷的那档，实际：' + bias.mode);
    assert.ok(bias.temperature < 0, '生气时音色要压平一点：' + bias.temperature);
  } finally { await h.close(); }
});

await test('第一次上线：从老 attitude.json 迁移记仇分，并在启动日志里报一声', async () => {
  const old = {
    version: 1,
    users: {
      'group:456::7001': {
        convKey: 'group:456', userId: '7001', name: '王五', score: 4,
        strikes: [{ at: 1, text: '傻逼', weight: 2 }], firstAt: 1, lastAt: 1
      }
    }
  };
  const h = await bridgeHarness({ files: { 'state/attitude.json': JSON.stringify(old) } });
  try {
    const logFile = path.join(h.temp, 'state', 'bridge.log');
    assert.ok(fs.existsSync(logFile), '启动日志该落盘');
    const text = fs.readFileSync(logFile, 'utf8');
    assert.ok(text.includes('[情绪] 已从 attitude.json 迁移 1 个人的记仇分'), '迁移要在启动日志里报一声，实际末尾：' + text.slice(-400));
    const file = path.join(h.temp, 'state', 'emotion.json');
    assert.ok(fs.existsSync(file), '迁移结果要写进 emotion.json');
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(saved.users['group:456::7001'].score, 4, '分数要原样搬过来');
  } finally { await h.close(); }
});

await test('迁移进来的记仇分不会被后来的保存冲掉（21:10 那次线上丢数据就是这条）', async () => {
  const old = {
    version: 1,
    users: {
      'group:456::7001': {
        convKey: 'group:456', userId: '7001', name: '王五', score: 3.6,
        strikes: [{ at: 1, text: '让你说话了吗操你妈', weight: 2 }], firstAt: 1, lastAt: 1
      },
      'group:456::7002': {
        convKey: 'group:456', userId: '7002', name: '李四', score: 4.6,
        strikes: [{ at: 1, text: '你这个废物', weight: 2 }], firstAt: 1, lastAt: 1
      }
    }
  };
  const h = await bridgeHarness({ files: { 'state/attitude.json': JSON.stringify(old) } });
  try {
    h.setMode('reserved2');
    // 迁移刚写完盘时，内存里必须也是这份数据；随便来一条消息触发 800ms 防抖保存，
    // 保存时写的是内存，一旦内存里没有迁移来的人，盘上的两个记仇用户就被抹平了。
    await say(h, 7003, '你这傻逼', 61, '赵六'); // 骂一句才会改心情、才会触发保存
    await new Promise((r) => setTimeout(r, 950));
    const saved = JSON.parse(fs.readFileSync(path.join(h.temp, 'state', 'emotion.json'), 'utf8'));
    assert.equal(saved.users['group:456::7001']?.score, 3.6, '迁移来的王五不能消失：' + JSON.stringify(saved.users));
    assert.equal(saved.users['group:456::7002']?.score, 4.6, '迁移来的李四不能消失');
    assert.ok(saved.convs['group:456'], '会话心情也要存（证明这次写入真的走了内存快照）');
    assert.ok(saved.users['group:456::7003'], '新记的赵六也要一起存：' + JSON.stringify(Object.keys(saved.users)));
  } finally { await h.close(); }
});

await test('记仇记账会一路传到嗓子：名单里有人欠着，语音偏置就变冷', async () => {
  const now = Date.now();
  const seeded = {
    version: 2,
    convs: { 'group:456': { mood: { joy: 0.24, anger: 0.02, hurt: 0.04, shy: 0.12, lust: 0.08, tired: 0.06, bored: 0.06, smug: 0.06 }, moodAt: now } },
    users: { 'group:456::7006': { convKey: 'group:456', userId: '7006', name: '吴九', score: 6, firstAt: now, lastAt: now } }
  };
  const h = await bridgeHarness({ config: { ownerQQ: OWNER }, files: { 'state/emotion.json': JSON.stringify(seeded) } });
  try {
    h.setMode('reserved2');
    const bias = h.emotionVoiceBiasV2('group:456');
    assert.ok(bias, '要有偏置');
    assert.equal(bias.grudgeHeat, 1, '6 分记仇该是满格热度，实际：' + bias.grudgeHeat);
    assert.equal(bias.mode, 'cold', '满格记仇不许走甜档，实际：' + bias.mode);
    assert.ok(bias.temperature < 0, '声音要压平：' + bias.temperature);
    // 同一个球场的另一个人没被记仇，别串味
    const other = h.emotionVoiceBiasV2('group:789');
    assert.ok(!other || other.grudgeHeat === 0, '别人家的仇不能算到她头上：' + JSON.stringify(other));
    // 管理员原谅之后热度要掉下来
    await say(h, OWNER, '/原谅', 61, '爸爸');
    const after = h.emotionVoiceBiasV2('group:456');
    assert.ok(!after || after.grudgeHeat === 0, '原谅完不该还冷着：' + JSON.stringify(after));
  } finally { await h.close(); }
});

await test('按人偏置：对着仇人冷、对着心尖上的人软，同一场子两副嗓子', async () => {
  const now = Date.now();
  const seeded = {
    version: 2,
    convs: { 'group:456': { mood: { joy: 0.24, anger: 0.02, hurt: 0.04, shy: 0.12, lust: 0.08, tired: 0.06, bored: 0.06, smug: 0.06 }, moodAt: now } },
    users: {
      'group:456::7006': { convKey: 'group:456', userId: '7006', name: '吴九', score: 6, firstAt: now, lastAt: now },
      'group:456::7007': { convKey: 'group:456', userId: '7007', name: '{{PERSON_zu79yxrf}}', score: 0, affinity: 76, firstAt: now, lastAt: now }
    }
  };
  const h = await bridgeHarness({ config: { ownerQQ: OWNER }, files: { 'state/emotion.json': JSON.stringify(seeded) } });
  try {
    h.setMode('reserved2');
    const enemy = h.emotionVoiceBiasV2('group:456', { targetUserId: '7006' });
    assert.equal(enemy.grudgeHeat, 1, '对着仇人该满格冷：' + JSON.stringify(enemy));
    assert.equal(enemy.mode, 'cold', '仇人面前不许甜：' + enemy.mode);
    assert.ok(enemy.temperature < 0, '声音要压平：' + enemy.temperature);
    const darling = h.emotionVoiceBiasV2('group:456', { targetUserId: '7007' });
    assert.equal(darling.grudgeHeat, 0, '心尖上的人不该背别人的仇：' + JSON.stringify(darling));
    assert.ok(darling.warmth > 0.8, '该是热的：' + darling.warmth);
    assert.ok(darling.temperature > enemy.temperature, '对喜欢的人声音要更软：' + enemy.temperature + ' vs ' + darling.temperature);
    // 不知道念给谁听：退回整场空气（这屋里有人欠她 6 分 → 满格）
    const fallback = h.emotionVoiceBiasV2('group:456');
    assert.equal(fallback.grudgeHeat, 1, '没有听者就该按整场空气算：' + JSON.stringify(fallback));
    // 路由：@ 的人优先，其次引用那条的发言人，最后退回刚说话的人
    await say(h, 7007, '欧鲸鲸晚上好呀', 71, '温暖的人');
    assert.equal(h.resolveVoiceTargetV2('group:456', {}), '7007', '没给线索就该按刚说话的人');
    assert.equal(h.resolveVoiceTargetV2('group:456', { atUserId: '7006' }), '7006', '@ 的人优先');
    h.noteInboundSenderV2('group:456', 999, 7006);
    assert.equal(h.resolveVoiceTargetV2('group:456', { replyToMessageId: 999 }), '7006', '引用那条的发言人');
    assert.equal(h.resolveVoiceTargetV2('group:456', { atUserId: '7006', replyToMessageId: 999 }), '7006', '@ 和引用同一个人');
  } finally { await h.close(); }
});

await test('按人偏置：膈应的人（没记仇）声音也凉一档，陌生人垫在中间', async () => {
  const now = Date.now();
  const seeded = {
    version: 2,
    convs: { 'group:456': { mood: { joy: 0.24, anger: 0.02, hurt: 0.04, shy: 0.12, lust: 0.08, tired: 0.06, bored: 0.06, smug: 0.06 }, moodAt: now } },
    users: {
      'group:456::7008': { convKey: 'group:456', userId: '7008', name: '郑十', score: 0, affinity: -30, firstAt: now, lastAt: now }
    }
  };
  const h = await bridgeHarness({ config: { ownerQQ: OWNER }, files: { 'state/emotion.json': JSON.stringify(seeded) } });
  try {
    h.setMode('reserved2');
    const annoying = h.emotionVoiceBiasV2('group:456', { targetUserId: '7008' });
    assert.equal(annoying.grudgeHeat, 0, '没骂过她就没有记仇热度：' + annoying.grudgeHeat);
    assert.ok(annoying.chill > 0.4, '膈应该算出来：' + annoying.chill);
    const stranger = h.emotionVoiceBiasV2('group:456', { targetUserId: '7777' });
    assert.equal(stranger.chill, 0, '陌生人没有膈应');
    assert.ok(annoying.temperature < stranger.temperature, '膈应的人声音该比陌生人更凉：' + annoying.temperature + ' vs ' + stranger.temperature);
    assert.ok(annoying.speed > stranger.speed, '膈应的人该念得更快：' + annoying.speed + ' vs ' + stranger.speed);
  } finally { await h.close(); }
});

if (failures > 0) {
  console.error('\n' + failures + ' 项失败');
  process.exit(1);
}
console.log('\n全部通过');