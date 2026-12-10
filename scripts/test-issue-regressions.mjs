// GitHub issue 回归：把上游 issue 里**已确认可复现**的缺陷钉死，防止回退。
//
// 覆盖：
//   #22 控制台切模式被 5 秒轮询改回去 —— DSH 0.2.0-rc.2 的 settings/update 只写 user 层，
//       同进程内 describe().value 不更新；读取必须 user 优先、value 回退。
//   #11/#19/#23/#26 回合结束信号丢了 → 会话永久 busy —— 回合判忙改为「起始时间 + 15 分钟租约」，
//       无起始时间的残留 collector 不再判忙；collector 保留，迟到回复照常 flush。
//   #29 被 @ 了不理人 —— 机器人昵称/QQ 号必须写进唤醒 prompt（否则 agent 把 @自己 当 @别人）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { bridgeHarness } from './audit-bridge-harness.mjs';

let failures = 0;
async function test(name, run) {
  try { await run(); console.log('PASS', name); }
  catch (error) { failures++; console.error('FAIL', name, '—', error?.stack ?? error); }
}

const KEY = 'group:1001';
const SID = 'session-1';

await test('#22 settingFromDshNamespace：user 层优先、value 回退', async () => {
  const h = await bridgeHarness();
  try {
    const f = h.settingFromDshNamespace;
    assert.equal(f({ value: { mode: 'reserved2' }, user: { mode: 'chat' } }, 'mode'), 'chat', 'user 层必须优先');
    assert.equal(f({ value: { mode: 'reserved2' }, user: {} }, 'mode'), 'reserved2', 'user 为空时回退 value');
    assert.equal(f({ value: { mode: 'reserved2' } }, 'mode'), 'reserved2', '没有 user 键时回退 value');
    assert.equal(f({ user: { ownerQQ: '' }, value: { ownerQQ: '123' } }, 'ownerQQ'), '', '空串也是显式值');
    assert.equal(f(undefined, 'mode'), undefined);
    assert.equal(f({ value: null }, 'mode'), undefined);
  } finally { await h.close(); }
});

await test('#22 refreshMode 采纳控制台刚写入的 user 层（否则 5 秒后被改回去）', async () => {
  const h = await bridgeHarness();
  try {
    h.api.settings.describe = async () => ({
      result: { ok: true, value: {
        namespaces: [
          { ns: 'qq-mode', value: { mode: 'reserved2', ownerQQ: '10001' }, user: { mode: 'chat' } }
        ]
      } }
    });
    await h.refreshMode();
    assert.equal(h.getMode(), 'chat', '必须读 user 层，而不是未热更新的 value');

    // 老行为兜底：从没在控制台写过（user 为空）时仍读 value。
    h.api.settings.describe = async () => ({
      result: { ok: true, value: { namespaces: [{ ns: 'qq-mode', value: { mode: 'reserved' }, user: {} }] } }
    });
    await h.refreshMode();
    assert.equal(h.getMode(), 'reserved');

    // ownerQQ：user 层空串表示「不覆盖 config.json」。
    h.cfg.ownerQQ = 20002;
    h.api.settings.describe = async () => ({
      result: { ok: true, value: { namespaces: [{ ns: 'qq-mode', value: { mode: 'chat', ownerQQ: 30003 }, user: { ownerQQ: '' } }] } }
    });
    await h.refreshMode();
    assert.equal(h.cfg.ownerQQ, 20002, 'user 层空串不得把 config.json 的 ownerQQ 抹掉');

    h.api.settings.describe = async () => ({
      result: { ok: true, value: { namespaces: [{ ns: 'qq-mode', value: { mode: 'chat' }, user: { ownerQQ: '40004' } }] } }
    });
    await h.refreshMode();
    assert.equal(h.cfg.ownerQQ, 40004, 'user 层显式 ownerQQ 必须生效');
  } finally { await h.close(); }
});

await test('#11/#19 回合判忙：无起始时间的残留 collector 不再永久 busy', async () => {
  const h = await bridgeHarness();
  try {
    h.state.sessions[KEY] = SID;
    const st = h.getSocialV2State(KEY);
    const collector = { push() { return true; }, size() { return 1; } };

    assert.equal(h.isConversationBusyV2(KEY, st), false, '空状态不忙');

    h.collectors.set(SID, collector);
    assert.equal(h.isConversationBusyV2(KEY, st), false, '只有 collector、没有起始时间 → 不判忙（旧版这里永久忙）');

    h.v2TurnStartAt.set(SID, Date.now());
    assert.equal(h.isConversationBusyV2(KEY, st), true, '回合刚开始必须判忙');

    h.v2TurnStartAt.set(SID, Date.now() - (h.TURN_BUSY_LEASE_MS + 60_000));
    assert.equal(h.isConversationBusyV2(KEY, st), false, '超过租约必须解除忙碌');
    assert.equal(h.collectors.has(SID), true, '租约过期不能丢掉 collector（迟到回复仍要 flush）');

    h.v2TurnStartAt.delete(SID);
    h.collectors.delete(SID);
    h.v2TurnStartAt.set(SID, Date.now());
    assert.equal(h.isConversationBusyV2(KEY, st), true, '只有起始时间（collector 还没建）也算回合在进行');

    h.promptQueues.set(KEY, { running: true, queue: [] });
    assert.equal(h.isConversationBusyV2(KEY, st), true, 'prompt 在途仍算忙');
  } finally { await h.close(); }
});

await test('#29 唤醒 prompt 必须写明机器人自己的昵称与 QQ 号', async () => {
  const h = await bridgeHarness();
  try {
    h.setSelfIdentity('樰', '10001');
    const line = h.selfIdentityTextV2();
    assert.match(line, /【你的身份】/);
    assert.match(line, /樰/);
    assert.match(line, /10001/);
    assert.match(line, /@樰/, '必须明确「@昵称」指的是自己');

    const prompt = h.buildWakePromptV2(KEY, 'atMention');
    assert.match(prompt, /【你的身份】/, '每次唤醒都要带身份（它是 agent 唯一能对上号的地方）');
    assert.match(prompt, /@樰/);
    assert.match(prompt, /10001/);

    const reminder = h.buildWakeReminderPromptV2(KEY);
    assert.match(reminder, /【你的身份】/, '收尾提醒也要带身份');

    h.setSelfIdentity('', '');
    assert.equal(h.selfIdentityTextV2(), '', '身份未知时不注入空行（不能写「你的昵称是（）」）');
    assert.doesNotMatch(h.buildWakePromptV2(KEY, 'timeout'), /【你的身份】/);
  } finally { await h.close(); }
});

await test('#角色卡注入：reserved2 唤醒提示必须带人格卡正文（旧实现只给角色名）', async () => {
  const h = await bridgeHarness({
    files: {
      'roles/测试人格.md': '# 测试人格\n\n- 性格：偏执、只认一个称呼。\n- 称呼：叫他「宝宝」。\n',
      'state/current-role.json': JSON.stringify({ role: '测试人格', mode: 'active' }),
    },
  });
  try {
    // 人格卡只在私聊（或 scopeInGroup=true 的管理员槽）生效：群聊一律群友人格「小鲸鱼」。
    const OWNER_KEY = 'private:123';
    const prompt = h.buildWakePromptV2(OWNER_KEY, 'atMention');
    assert.match(prompt, /【当前角色】测试人格/);
    assert.match(prompt, /叫他「宝宝」/, '人格卡正文必须进唤醒提示，否则模型只知道名字、按预设即兴发挥');
    assert.doesNotMatch(
      prompt,
      /完整角色卡请调用 qq_get_prompt 查看/,
      '不能只留「请调用 qq_get_prompt」——实测模型不会去调，人设等于没注入',
    );

    // 收尾提醒发生在同一回合内（刚看过全卡），按 #118 的节奏只点名角色、不重复整张卡；
    // 「换卡/新会话必须重新全量」由 scripts/test-role-injection-cadence.mjs 覆盖。
    const reminder = h.buildWakeReminderPromptV2(OWNER_KEY);
    assert.match(reminder, /【当前角色】测试人格/, '收尾提醒仍须点名当前角色');
    assert.doesNotMatch(reminder, /叫他「宝宝」/, '同一回合内不重复整张人格卡（省 token）');

    // 清除所选角色后，群聊保留默认人格，私聊不注入角色卡。
    const plain = await bridgeHarness({ files: { 'state/current-role.json': JSON.stringify({ role: null, mode: 'active' }) } });
    try {
      const groupPrompt = plain.buildWakePromptV2(KEY, 'atMention');
      assert.doesNotMatch(groupPrompt, /测试人格|叫他「宝宝」/, '群聊不使用已清除的自定义卡');
      assert.match(groupPrompt, /【当前角色】小鲸鱼/, '群聊一律群友人格');
      assert.doesNotMatch(plain.buildWakePromptV2('private:123', 'atMention'), /【当前角色】|【角色卡 ——|【角色卡结束】/, '私聊且未启用角色时不注入卡');
    } finally { await plain.close(); }
  } finally { await h.close(); }
});

await test('保存视频的三个下载分支均先校验，只落盘；名单校验失败保留原设置', async () => {
  let bytes = 320 * 1024;
  function video(dir, name) {
    const file = path.join(dir, name + '.mp4');
    fs.writeFileSync(file, Buffer.alloc(bytes));
    return { ok: true, file, bytes };
  }
  const h = await bridgeHarness({ globals: {
    // The media-save path validates the URL through the shared SSRF resolver
    // before dispatching to a downloader. Keep this offline regression
    // deterministic instead of depending on the host DNS configuration.
    validateFetchUrl: async raw => ({ url: new URL(raw), ip: '93.184.216.34', addresses: ['93.184.216.34'] }),
    downloadDouyinVideo: async () => ({ ok: true, buffer: Buffer.alloc(bytes) }),
    downloadWithYtDlp: async (url, { dir }) => url.endsWith('fallback') ? { ok: false } : video(dir, 'regular'),
    fetchVideoViaEgo: async (_url, { dir }) => video(dir, 'fallback')
  } });
  const server = h.startConsoleServer();
  try {
    if (!server.listening) await new Promise(resolve => server.once('listening', resolve));
    const base = 'http://127.0.0.1:' + server.address().port;
    const post = (route, body) => fetch(base + route, { method: 'POST',
      headers: { 'content-type': 'application/json', 'x-console-token': 'fixture-console-token' },
      body: JSON.stringify(body) });
    h.setMode('chat');
    for (const url of ['https://www.douyin.com/video/123', 'https://example.invalid/video', 'https://example.invalid/fallback']) {
      const save = () => post('/api/media/save', { key: 'group:456', kind: 'video', url });
      bytes = 320 * 1024;
      const good = await (await save()).json();
      assert.equal(good.saved, true, JSON.stringify(good));
      assert.equal(good.sent, false);
      assert.ok(fs.existsSync(good.path));
      bytes = 200;
      assert.equal((await save()).status, 400);
    }
    assert.equal(h.calls.http.some(call => /send_(group|private)_msg/.test(call.url)), false);
    const invalid = await post('/api/whitelist', { allow: { groups: ['oops', '456'] } });
    assert.equal(invalid.status, 400);
    assert.deepEqual(Array.from(h.cfg.allow.groups).map(Number), [456]);
  } finally {
    await new Promise(resolve => server.close(resolve));
    await h.close();
  }
});

await test('/role 无参数只查询；/status 区分运行模式和发言状态', async () => {
  const h = await bridgeHarness({ files: { 'state/current-role.json': JSON.stringify({ role: '测试角色', mode: 'active' }), 'roles/测试角色.md': '测试角色' } });
  try {
    h.setMode('reserved2');
    let id = 10;
    const command = async (text) => {
      await h.handleIncoming('group', '456', { self_id: 999, user_id: 123, message_id: ++id,
        raw_message: text, message: [{ type: 'text', data: { text } }], sender: { nickname: '测试管理员' } }, h.cfg);
      return JSON.stringify(h.calls.sent.at(-1));
    };
    assert.match(await command('/role'), /全局管理员角色 测试角色/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(h.temp, 'state/current-role.json'))).role, '测试角色');
    assert.match(await command('/status'), /二代仿真 · 全局发言 正常/);
    assert.match(await command('/role off'), /已清除/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(h.temp, 'state/current-role.json'))).role, null);
  } finally { await h.close(); }
});

await test('同群两人各自换图，冷却有回执', async () => {
  let now = Date.now();
  const buffer = Buffer.from('fixture image');
  const picked = [];
  const clock = class extends Date { static now() { return now; } };
  const h = await bridgeHarness({ config: { sendDelayMs: 0 }, globals: {
    Date: clock,
    findCoserAnywhere: async name => ({
      ok: true, attempts: [], best: { image: name + '-1' }, imageBuffer: buffer, candidates: [{ image: name + '-2' }]
    }),
    selectCoserImage: async candidates => {
      picked.push(candidates[0].image);
      return { candidate: candidates[0], buffer };
    }
  } });
  try {
    h.setMode('chat');
    let messageId = 0;
    const say = async (user, text) => {
      await h.handleIncoming('group', '456', { user_id: user, self_id: 999, message_id: ++messageId, raw_message: text,
        message: [{ type: 'text', data: { text } }], sender: { nickname: '测试' } }, h.cfg);
      const deadline = Date.now() + 3000;
      while (h.findChickenRunning.has('group:456')) {
        assert.ok(Date.now() < deadline, '模拟找图超时');
        await new Promise(resolve => setTimeout(resolve, 5));
      }
      await h.sendChainFor('group:456');
    };
    await say(111, '/找鸡 A');
    await say(222, '/找鸡 B');
    assert.match(JSON.stringify(h.calls.sent), /冷却中/);
    now += 46000;
    await say(222, '/找鸡 B');
    await say(111, '换一张');
    await say(222, '换一张');
    assert.deepEqual(picked, ['A-2', 'B-2']);
  } finally { await h.close(); }
});

if (failures) {
  console.error(`\n${failures} 项失败`);
  process.exitCode = 1;
} else {
  console.log('\n全部通过');
}
