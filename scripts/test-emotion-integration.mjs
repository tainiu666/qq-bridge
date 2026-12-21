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
import { getRelation, normalizeEmotionConfig, snapshotOf } from '../src/emotion.js';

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

function groupEventSegments({ userId, segments, messageId, name = '测试群友' }) {
  return {
    self_id: 3333333333,
    user_id: userId,
    message_id: messageId,
    message: segments,
    raw_message: '',
    sender: { nickname: name, card: name }
  };
}

function saySegments(h, userId, segments, messageId, name) {
  return h.handleIncoming('group', '456', groupEventSegments({ userId, segments, messageId, name }), h.cfg);
}

function privateEvent({ userId, text, messageId, name = '私聊对象' }) {
  return {
    self_id: 3333333333,
    user_id: userId,
    message_id: messageId,
    message: [{ type: 'text', data: { text } }],
    raw_message: text,
    sender: { nickname: name, card: name }
  };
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
    assert.match(prompt, /下面是对群友的语气参考/);
    assert.ok(!prompt.includes('脾气·记仇名单'), '没被骂就不该有名单');
  } finally { await h.close(); }
});

await test('一批群聊混有主人和群友：按触发原话切换语气，群里仍用公开角色卡', async () => {
  const key = 'group:456';
  const h = await bridgeHarness({
    config: { ownerQQ: OWNER, socialV2: { role: { scopeInGroup: false } } },
    files: {
      'roles/小鲸鱼.md': '公开角色内容',
      'roles/私聊测试卡.md': '私聊角色内容',
      'state/current-role.json': JSON.stringify({ role: '私聊测试卡' })
    }
  });
  try {
    h.setMode('reserved2');
    await say(h, 7002, '你这傻逼闭嘴', 101, '李四');
    await say(h, 7002, '你这废物', 102, '李四');
    await say(h, OWNER, '这么得意呀？', 103, '爸爸');
    await say(h, 7002, '我也来接一句', 104, '李四');
    const recent = h.getSocialV2State(key).recentMessages;
    const owner = recent.find(m => m.messageId === '103');
    const guest = recent.find(m => m.messageId === '104');
    assert.equal(owner?.isOwner, true);
    assert.equal(guest?.isOwner, false);
    const ownerPrompt = h.buildWakePromptV2(key, `atMention@seq${owner.seq}`);
    const guestPrompt = h.buildWakePromptV2(key, `atMention@seq${guest.seq}`);

    assert.match(ownerPrompt, /【当前角色】小鲸鱼/);
    assert.doesNotMatch(ownerPrompt, /私聊角色内容|脾气·记仇名单|对群友的语气参考/);
    assert.match(ownerPrompt, /这份心情只供你感知自己/);
    assert.match(ownerPrompt, new RegExp(`seq=${owner.seq} 这条消息[^。]*主人`));
    assert.match(guestPrompt, /对群友的语气参考[\s\S]*脾气·记仇名单/);
    assert.match(guestPrompt, new RegExp(`seq=${guest.seq} 这条消息[^。]*群友`));
    for (const prompt of [ownerPrompt, guestPrompt]) {
      assert.match(prompt, /逐条看你要回的那条消息的 isOwner/);
      assert.match(prompt, /别连着反驳、反问顶回去/);
    }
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
    assert.ok(Math.abs(warm.mood.joy - cold.mood.joy - 0.0936) < 0.001, '被夸的群该更开心：' + warm.mood.joy + ' vs ' + cold.mood.joy);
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
    const bias = h.emotionVoiceBiasV2('group:456', { targetUserId: '7005' });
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
    const bias = h.emotionVoiceBiasV2('group:456', { targetUserId: '7006' });
    assert.ok(bias, '要有偏置');
    assert.equal(bias.grudgeHeat, 1, '6 分记仇该是满格热度，实际：' + bias.grudgeHeat);
    assert.equal(bias.mode, 'cold', '满格记仇不许走甜档，实际：' + bias.mode);
    assert.ok(bias.temperature < 0, '声音要压平：' + bias.temperature);
    // 同一个球场的另一个人没被记仇，别串味
    const other = h.emotionVoiceBiasV2('group:789');
    assert.ok(!other || other.grudgeHeat === 0, '别人家的仇不能算到她头上：' + JSON.stringify(other));
    // 管理员原谅之后热度要掉下来
    await say(h, OWNER, '/原谅', 61, '爸爸');
    const after = h.emotionVoiceBiasV2('group:456', { targetUserId: '7006' });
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
    // 给全群说或对象不明时用自然语气。
    const fallback = h.emotionVoiceBiasV2('group:456');
    assert.equal(fallback.grudgeHeat, 0);
    assert.equal(fallback.mode, 'calm');
    await say(h, 7007, '欧鲸鲸晚上好呀', 71, '温暖的人');
    const st = h.getSocialV2State('group:456');
    const seq = st.lastUnreadSeq;
    await say(h, 7006, '另一条新消息', 72, '另一位');
    assert.equal(h.resolveReplyAudienceV2('group:456', {}).userId, '');
    assert.equal(h.resolveReplyAudienceV2('group:456', { targetSeq: seq }).userId, '7007');
    assert.equal(h.resolveReplyAudienceV2('group:456', { atUserId: '7006', targetSeq: seq }).userId, '7006');
    h.noteInboundSenderV2('group:456', 999, 7006);
    assert.equal(h.resolveReplyAudienceV2('group:456', { replyToMessageId: 999 }).userId, '7006');
    assert.equal(h.resolveReplyAudienceV2('group:456', { replyToMessageId: 71, targetSeq: st.lastUnreadSeq }).userId, '7007');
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

await test('私聊的固定心情不受来信改变，也不新增记仇', async () => {
  const h = await bridgeHarness({ config: { ownerQQ: OWNER, allow: { private: ['7001'], groups: ['456'] } } });
  try {
    h.setMode('reserved2');
    const before = moodOf(h, 'private:7001');
    await h.handleIncoming('private', '7001', privateEvent({ userId: 7001, text: '真是个废物', messageId: 101, name: '私聊人' }), h.cfg);
    const after = moodOf(h, 'private:7001');
    assert.deepEqual(after.mood, before.mood);
    assert.equal(after.events, before.events);
    assert.equal(h.emotionStore.users['private:7001::7001'], undefined);
    const prompt = h.buildWakePromptV2('private:7001', 'message');
    assert.doesNotMatch(prompt, /脾气·记仇名单/);
  } finally { await h.close(); }
});

await test('群里的正常委托和作品反馈不会让大肥鱼记账', async () => {
  const h = await bridgeHarness({ config: { ownerQQ: OWNER } });
  try {
    h.setMode('reserved2');
    const key = 'group:456';
    const sender = 7001;
    const address = { type: 'at', data: { qq: 3333333333 } };
    for (const [messageId, text] of [
      [151, '麻烦帮我画一张'],
      [152, '这张图有点糊，帮我改一下'],
      [153, '这张图腿画歪了，帮我改一下']
    ]) {
      await saySegments(h, sender, [address, { type: 'text', data: { text } }], messageId);
      const relation = getRelation(h.emotionStore, key, String(sender), CFG, Date.now());
      assert.equal(relation.affinity, 0, text);
      assert.equal(relation.grudge, 0, text);
    }
    const moodEvents = h.emotionStore.convs[key].lastEvents.map(event => event.id);
    assert.ok(moodEvents.includes('feedback'));
    assert.doesNotMatch(moodEvents.join(' '), /apology|insult|dirty_talk|rough_flirt|order/);
  } finally { await h.close(); }
});

await test('群聊 @ 机器人才算直接收件人：纯 “真是个废物” 从 @ 她变成被骂', async () => {
  const h = await bridgeHarness({ config: { ownerQQ: OWNER } });
  try {
    h.setMode('reserved2');
    const before = moodOf(h, 'group:456');
    await say(h, 7002, '真是个废物', 102, '路人甲');
    const withoutAt = moodOf(h, 'group:456');
    assert.ok(withoutAt.mood.anger <= before.mood.anger + 0.02, '没有 @ 她时只是吃瓜，不该生气：' + before.mood.anger + ' → ' + withoutAt.mood.anger);
    await saySegments(h, 7003, [
      { type: 'at', data: { qq: 3333333333 } },
      { type: 'text', data: { text: '真是个废物' } }
    ], 103, '李四');
    const after = moodOf(h, 'group:456');
    assert.ok(after.mood.anger > withoutAt.mood.anger + 0.1, '@ 她之后同样的话就该记成被骂：' + withoutAt.mood.anger + ' → ' + after.mood.anger);
    const prompt = h.buildWakePromptV2('group:456', 'message');
    assert.ok(prompt.includes('李四'), '@ 她的人要进记仇段');
  } finally { await h.close(); }
});

await test('群聊 @ 别人时名字/第二人称兜底闭嘴；没有结构化收件人时兜底照旧', async () => {
  const h = await bridgeHarness({ config: { ownerQQ: OWNER } });
  try {
    h.setMode('reserved2');
    const before = moodOf(h, 'group:456');
    await saySegments(h, 7004, [
      { type: 'at', data: { qq: 7009 } },
      { type: 'text', data: { text: '欧鲸鲸你这傻逼' } }
    ], 111, '王五');
    const blocked = h.emotionStore.users['group:456::7004'];
    assert.ok(!blocked || !blocked.score, '@ 别人时不许把这句话记到王五头上：' + JSON.stringify(blocked));
    const prompt = h.buildWakePromptV2('group:456', 'message');
    assert.ok(!prompt.includes('脾气·记仇名单'), '@ 别人时这句不该产生记仇段');
    const afterAtOther = moodOf(h, 'group:456');
    assert.ok(afterAtOther.mood.anger <= before.mood.anger + 0.02, '@ 别人的脏话只能吃瓜，不该真生气');

    // 没有 @ 任何人时，第二人称 + 脏话的原有兜底不能被误伤。
    await say(h, 7005, '你这傻逼', 112, '赵六');
    assert.ok(Number(h.emotionStore.users['group:456::7005']?.score || 0) > 0, '无结构化收件人时第二人称兜底仍要记账');
    assert.ok(h.emotionStore.users['group:456::7005']?.affinity < 0);
  } finally { await h.close(); }
});

function pardonSeed(now) {
  return {
    version: 2,
    convs: {
      'group:456': {
        mood: { joy: 0.24, anger: 0.7, hurt: 0.5, shy: 0.12, lust: 0.08, tired: 0.06, bored: 0.06, smug: 0.06 },
        moodAt: now, lastMessageAt: now, lastIncomingAt: now,
        lastSelfAt: 0, ignoredCountedAt: 0, lastIgnoredAt: 0, events: 1, lastEvents: []
      }
    },
    users: {
      'group:456::7001': {
        convKey: 'group:456', userId: '7001', name: '张三', score: 4, affinity: -20,
        firstAt: now, lastAt: now, strikes: []
      },
      'group:456::7002': {
        convKey: 'group:456', userId: '7002', name: '李四', score: 4, affinity: -20,
        firstAt: now, lastAt: now, strikes: []
      }
    }
  };
}

await test('自然语言点名原谅：只清点名的那个人，别人的记仇和好感不许被顺手改', async () => {
  const now = Date.now();
  const h = await bridgeHarness({ config: { ownerQQ: OWNER }, files: { 'state/emotion.json': JSON.stringify(pardonSeed(now)) } });
  try {
    h.setMode('reserved2');
    const before = moodOf(h, 'group:456');
    await say(h, OWNER, '原谅张三吧', 121, '爸爸');
    assert.equal(h.emotionStore.users['group:456::7001'].score, 0, '张三该被真正赦免');
    assert.equal(h.emotionStore.users['group:456::7002'].score, 4, '李四的记仇不能被全局哄人顺手冲掉');
    assert.equal(h.emotionStore.users['group:456::7002'].affinity, -20, '李四的好感也不许被改');
    const afterNamed = moodOf(h, 'group:456');
    assert.ok(afterNamed.mood.anger < before.mood.anger, '真的赦免了人，共享心情可以缓一点');
    const otherAfterNamed = JSON.stringify(h.emotionStore.users['group:456::7002']);

    // 点了一个查无此人的名字：不许偷偷走全局安抚，别人的账原样不动。
    await say(h, OWNER, '原谅不存在的人', 122, '爸爸');
    assert.equal(JSON.stringify(h.emotionStore.users['group:456::7002']), otherAfterNamed, '未知名字不许动李四的账');
    assert.equal(h.emotionStore.users['group:456::7001'].score, 0);
  } finally { await h.close(); }
});

await test('/原谅 整会话：只清真实欠账，无债的人不会因为再喊一次就涨好感', async () => {
  const now = Date.now();
  const seed = {
    version: 2,
    convs: { 'group:456': { moodAt: now, lastMessageAt: now, lastIncomingAt: now } },
    users: {
      'group:456::7101': {
        convKey: 'group:456', userId: '7101', name: '欠账的', score: 4, affinity: -20,
        firstAt: now, lastAt: now, strikes: []
      },
      'group:456::7102': {
        convKey: 'group:456', userId: '7102', name: '没欠账的', score: 0, affinity: 30,
        firstAt: now, lastAt: now, strikes: []
      }
    }
  };
  const h = await bridgeHarness({ config: { ownerQQ: OWNER }, files: { 'state/emotion.json': JSON.stringify(seed) } });
  try {
    h.setMode('reserved2');
    await say(h, OWNER, '/原谅', 131, '爸爸');
    assert.equal(h.emotionStore.users['group:456::7101'].score, 0, '欠账的要清掉');
    const debtAffinity = h.emotionStore.users['group:456::7101'].affinity;
    assert.ok(debtAffinity > -20, '真的赦免后好感回一点');
    assert.equal(h.emotionStore.users['group:456::7102'].affinity, 30, '本来没债的人好感不许涨');

    await say(h, OWNER, '/原谅', 132, '爸爸');
    assert.equal(h.emotionStore.users['group:456::7101'].affinity, debtAffinity, '再喊一次不能重复涨好感');
    assert.equal(h.emotionStore.users['group:456::7102'].affinity, 30);
  } finally { await h.close(); }
});

await test('主人无事件消息也落盘：平静搭话会更新 lastIncomingAt / mood', async () => {
  const h = await bridgeHarness({ config: { ownerQQ: OWNER } });
  try {
    h.setMode('reserved2');
    const before = moodOf(h, 'group:456');
    await say(h, OWNER, '在吗', 141, '爸爸');
    const conv = h.emotionStore.convs['group:456'];
    assert.ok(conv, '会话必须存在');
    assert.ok(Number(conv.lastIncomingAt) > 0, '最后来消息时间要记');
    assert.ok(conv.mood.hurt <= before.mood.hurt + 0.001, '主人平静搭话不该更委屈');
    await new Promise((resolve) => setTimeout(resolve, 950));
    const saved = JSON.parse(fs.readFileSync(path.join(h.temp, 'state', 'emotion.json'), 'utf8'));
    assert.ok(Number(saved.convs['group:456']?.lastIncomingAt) > 0, '没有事件的消息也要落盘最后来消息时间');
  } finally { await h.close(); }
});

await test('真正拍在机器人身上的 OneBot poke 会进情绪，拍别人不会', async () => {
  const h = await bridgeHarness({ config: { ownerQQ: OWNER } });
  try {
    h.setMode('reserved2');
    const before = moodOf(h, 'group:456');
    await h.handlePokeNotice({
      sub_type: 'poke', self_id: 3333333333, group_id: 456,
      user_id: 7002, sender_id: 7002, target_id: 3333333333, action: '拍了拍', suffix: ''
    });
    const after = moodOf(h, 'group:456');
    assert.ok(after.mood.joy > before.mood.joy, '被拍该有一点开心：' + before.mood.joy + ' → ' + after.mood.joy);
    assert.ok((h.emotionStore.convs['group:456'].lastEvents || []).some((e) => e.id === 'poke'), '要记成 poke 事件');
    const baseline = moodOf(h, 'group:456').mood.joy;
    await h.handlePokeNotice({
      sub_type: 'poke', self_id: 3333333333, group_id: 456,
      user_id: 7002, sender_id: 7002, target_id: 7003, action: '拍了拍', suffix: ''
    });
    assert.ok(moodOf(h, 'group:456').mood.joy <= baseline, '拍别人不该算拍她');
  } finally { await h.close(); }
});

await test('明确引用但查不到发送者，语音回到自然语气', async () => {
  const now = Date.now();
  const seeded = {
    version: 2,
    convs: { 'group:456': { mood: { joy: 0.24, anger: 0.02, hurt: 0.04, shy: 0.12, lust: 0.08, tired: 0.06, bored: 0.06, smug: 0.06 }, moodAt: now, lastMessageAt: now } },
    users: {
      'group:456::7006': { convKey: 'group:456', userId: '7006', name: '吴九', score: 6, firstAt: now, lastAt: now },
      'group:456::7007': { convKey: 'group:456', userId: '7007', name: '温暖的人', score: 0, affinity: 76, firstAt: now, lastAt: now }
    }
  };
  const h = await bridgeHarness({ config: { ownerQQ: OWNER }, files: { 'state/emotion.json': JSON.stringify(seeded) } });
  try {
    h.setMode('reserved2');
    await say(h, 7007, '晚上好', 151, '温暖的人');
    assert.equal(h.resolveReplyAudienceV2('group:456', { replyToMessageId: '999999' }).userId, '');
    const bias = h.emotionVoiceBiasV2('group:456');
    assert.equal(bias.grudgeHeat, 0, '不能借用别人的记仇');
    assert.equal(bias.warmth, 0, '不能借用别人的好感');
    assert.equal(bias.chill, 0, '不能借用别人的膈应');
    assert.equal(bias.mode, 'calm');
  } finally { await h.close(); }
});

await test('群聊引用别人的消息、附件名和纯文字消息各按实际来源记账', async () => {
  const key = 'group:456';
  const userId = 7301;
  const h = await bridgeHarness({ fixtures: { messages: { 880: {
    group_id: 456,
    sender: { user_id: 7302, nickname: '群友乙' },
    message: [{ type: 'text', data: { text: '大肥鱼来了' } }]
  } } } });
  try {
    h.setMode('reserved2');
    const deliver = (messageId, message) => h.handleIncoming('group', '456', {
      ...groupEvent({ userId, messageId, text: '' }), message
    }, h.cfg);
    const score = () => h.emotionStore.users[`${key}::${userId}`]?.score ?? 0;
    await deliver(111, [{ type: 'reply', data: { id: 880 } }, { type: 'text', data: { text: '你这废物' } }]);
    assert.equal(score(), 0, '明确回复群友时不应归到机器人名下');
    await deliver(112, [{ type: 'file', data: { name: '大肥鱼，你这废物' } }]);
    assert.equal(score(), 0, '文件名不能当成群友说的话');
    await deliver(113, '大肥鱼，你这废物');
    assert.ok(score() > 0, 'OneBot 的纯字符串消息仍须记账');
  } finally { await h.close(); }
});

await test('内置表情和普通图片是两种情绪事件', async () => {
  const key = 'group:456';
  const h = await bridgeHarness();
  try {
    h.setMode('reserved2');
    const deliver = (messageId, segment) => h.handleIncoming('group', '456', {
      ...groupEvent({ userId: 7303, messageId, text: '' }), message: [segment]
    }, h.cfg);
    const count = (id) => h.emotionStore.convs[key].lastEvents.filter((event) => event.id === id).length;
    await deliver(114, { type: 'face', data: { id: '1' } });
    assert.equal(count('sticker'), 1);
    assert.equal(count('media'), 0);
    await deliver(115, { type: 'image', data: { file: 'fixture.png' } });
    assert.equal(count('sticker'), 1, '纯图片不累计表情事件');
    assert.equal(count('media'), 1);
  } finally { await h.close(); }
});

if (failures > 0) {
  console.error('\n' + failures + ' 项失败');
  process.exit(1);
}
console.log('\n全部通过');
