// 脾气/记仇名单：端到端回归。
//
// 验的是「群友指着她骂 → 桥接记账 → 下次唤醒的提示词里出现名单与硬规矩」这条真链路，
// 以及三条必须守住的边界：管理员永远豁免、名单不跨会话串场、不冲她来的脏话不算账。
//
// 注意用词：脏话得「冲她来」才记账（@ 她 / 点她名字 / 「你这傻逼」这种第二人称贴脸）。
// 群里随口一句「傻逼」是群友互喷或口头禅，一律不算她的账 —— 这条也在下面单独断言。
import assert from 'node:assert/strict';
import { bridgeHarness } from './audit-bridge-harness.mjs';

let failures = 0;
async function test(name, run) {
  try { await run(); console.log('PASS', name); }
  catch (error) { failures++; console.error('FAIL', name, '—', error?.stack ?? error); }
}

const OWNER = 123; // = harness 默认 config.ownerQQ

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

await test('群友指着她骂两次 → 唤醒提示词里出现记仇名单与硬规矩', async () => {
  const h = await bridgeHarness();
  try {
    h.setMode('reserved2');
    await h.handleIncoming('group', '456', groupEvent({ userId: 7001, text: '你这傻逼闭嘴', messageId: 1, name: '王五' }), h.cfg);
    await h.handleIncoming('group', '456', groupEvent({ userId: 7001, text: '你这废物，别说话', messageId: 2, name: '王五' }), h.cfg);
    const prompt = h.buildWakePromptV2('group:456', 'message');
    assert.ok(prompt.includes('脾气·记仇名单'), '提示词必须带脾气段，实际：' + prompt.slice(0, 400));
    assert.ok(prompt.includes('王五'), '必须点名记住的人');
    assert.ok(prompt.includes('不许撒娇'), '硬规矩要在里面');
    assert.ok(prompt.includes('照旧'), '名单外的人要恢复原样');
  } finally { await h.close(); }
});

await test('群里随口一句脏话（没冲她）不算账，名单里不会有这人', async () => {
  const h = await bridgeHarness();
  try {
    h.setMode('reserved2');
    await h.handleIncoming('group', '456', groupEvent({ userId: 7007, text: '傻逼', messageId: 3, name: '孙七' }), h.cfg);
    await h.handleIncoming('group', '456', groupEvent({ userId: 7007, text: '这游戏真垃圾', messageId: 4, name: '孙七' }), h.cfg);
    const prompt = h.buildWakePromptV2('group:456', 'message');
    assert.ok(!prompt.includes('脾气·记仇名单'), '没冲她来的脏话不该进名单，实际：' + prompt.slice(0, 400));
    assert.ok(!/孙七（(介意|冷脸|记恨)）/.test(prompt), '孙七不该出现在记仇名单里');
  } finally { await h.close(); }
});

await test('管理员骂她不算数（豁免），提示词里没有名单段', async () => {
  const h = await bridgeHarness({ config: { ownerQQ: OWNER } });
  try {
    h.setMode('reserved2');
    await h.handleIncoming('group', '456', groupEvent({ userId: OWNER, text: '你这傻逼闭嘴', messageId: 11, name: '爸爸' }), h.cfg);
    await h.handleIncoming('group', '456', groupEvent({ userId: OWNER, text: '你这废物', messageId: 12, name: '爸爸' }), h.cfg);
    const prompt = h.buildWakePromptV2('group:456', 'message');
    assert.ok(!prompt.includes('脾气·记仇名单'), '管理员不进名单');
  } finally { await h.close(); }
});

await test('名单只作用于被骂的那个会话，别的会话不受牵连', async () => {
  const h = await bridgeHarness();
  try {
    h.setMode('reserved2');
    await h.handleIncoming('group', '456', groupEvent({ userId: 7002, text: '你垃圾', messageId: 21, name: '李四' }), h.cfg);
    await h.handleIncoming('group', '456', groupEvent({ userId: 7002, text: '你有病', messageId: 22, name: '李四' }), h.cfg);
    const prompt = h.buildWakePromptV2('group:456', 'message');
    assert.ok(prompt.includes('脾气·记仇名单'), '本群该有记仇段');
    assert.ok(prompt.includes('李四'), '本群要看见李四');
    assert.ok(!h.buildWakePromptV2('group:789', 'message').includes('李四'), '别群不能看到这个名单');
  } finally { await h.close(); }
});

await test('普通聊天不算骂：夸她一句不进名单', async () => {
  const h = await bridgeHarness();
  try {
    h.setMode('reserved2');
    for (let i = 0; i < 3; i += 1) {
      await h.handleIncoming('group', '456', groupEvent({ userId: 7003, text: '欧鲸鲸你好可爱', messageId: 30 + i, name: '赵六' }), h.cfg);
    }
    assert.ok(!h.buildWakePromptV2('group:456', 'message').includes('脾气·记仇名单'));
  } finally { await h.close(); }
});

await test('管理员抱一下说别气了 → 记恨降档（不再记恨）', async () => {
  const h = await bridgeHarness({ config: { ownerQQ: OWNER } });
  try {
    h.setMode('reserved2');
    for (let i = 0; i < 3; i += 1) {
      await h.handleIncoming('group', '456', groupEvent({ userId: 7004, text: '你傻逼', messageId: 40 + i, name: '王五' }), h.cfg);
    }
    assert.ok(h.buildWakePromptV2('group:456', 'message').includes('王五（记恨）'), '先得是记恨档');
    await h.handleIncoming('group', '456', groupEvent({ userId: OWNER, text: '抱抱，别气了', messageId: 50, name: '爸爸' }), h.cfg);
    assert.doesNotMatch(h.buildWakePromptV2('group:456', 'message', true), /脾气·记仇名单/);
    const prompt = h.buildWakePromptV2('group:456', 'message', false);
    assert.ok(!prompt.includes('王五（记恨）'), '被哄过就不该还记恨');
    assert.ok(prompt.includes('王五（介意）'), '应该降成介意档，实际：' + prompt.slice(0, 300));
  } finally { await h.close(); }
});

await test('点名「原谅王五」→ 名单里直接没这人', async () => {
  const h = await bridgeHarness({ config: { ownerQQ: OWNER } });
  try {
    h.setMode('reserved2');
    await h.handleIncoming('group', '456', groupEvent({ userId: 7005, text: '你傻逼', messageId: 60, name: '王五' }), h.cfg);
    await h.handleIncoming('group', '456', groupEvent({ userId: 7006, text: '你废物', messageId: 61, name: '李四' }), h.cfg);
    assert.ok(h.buildWakePromptV2('group:456', 'message').includes('王五'), '先得记上王五');
    await h.handleIncoming('group', '456', groupEvent({ userId: OWNER, text: '算了，原谅王五', messageId: 62, name: '爸爸' }), h.cfg);
    assert.doesNotMatch(h.buildWakePromptV2('group:456', 'message', true), /脾气·记仇名单/);
    const prompt = h.buildWakePromptV2('group:456', 'message', false);
    assert.ok(!/王五（(介意|冷脸|记恨)）/.test(prompt), '王五应该被赦免');
    assert.match(prompt, /李四（(?:介意|冷脸|记恨)）/, '别人不能跟着被赦免');
  } finally { await h.close(); }
});

if (failures > 0) {
  console.error('\n' + failures + ' 项失败');
  process.exit(1);
}
console.log('\n全部通过');
