// P3「工具面收敛」回归（2026-10-18）。
//
// 背景（会话实证，docs/audits/AUDIT_2026-10-18_MEDIA_AND_WATERMARK.md §3 P3）：
//   一份 reserved2 会话的请求头是「58 个工具 / 45.5 KB schema（≈14k token/次）」，其中
//     · qq_list_groups / qq_get_group_members / qq_get_group_history：旧无令牌工具，
//       在 reserved2 下**必然** 403，白占 schema 还诱导模型误调（实测 turn10 踩过）；
//     · 而 qq-chat-v2 预设第 6 条又明确叫模型去用 qq_get_group_members 拿 QQ 号。
//
// 本文件验证：
//   1. qq_get_group_members 已是 v2 形态（key + token），走桥接的 /api/socialV2/group-members；
//   2. 二代会话只能查本群，封闭模式只能由绑定的管理员私聊查询允许访问的群；
//   3. 旧只读工具按**启动模式**注册（源代码级断言：DSH 侧注册需要真跑 MCP 子进程，
//      本机沙箱里 spawn EPERM，因此这里退化为结构断言 + 下面的令牌级行为断言）；
//   4. WS 不可用时群成员查询走 HTTP 兜底。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
// 夹具依赖缺失 = 环境前提没满足 ⇒ 跳过，不制造假红。
let bridgeHarness = null;
let startFixtureQqTurn = null;
try { ({ bridgeHarness, startFixtureQqTurn } = await import('./audit-bridge-harness.mjs')); }
catch (error) {
  console.log('⏭  跳过：工具面集成断言（测试夹具依赖不可用）');
  console.log(`   原因：${String(error?.message ?? error).split('\n')[0]}`);
  console.log('   想跑这段：先 npm install，或把 DSH_INSTALL_MODULES 指向已安装 DSH 的 node_modules。');
  console.log('   注意：这是**跳过，不是通过** —— 真实 bridge 闭包没有被这台机器覆盖。');
  process.exit(0);
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const KEY = 'group:456';
let failures = 0;
let tests = 0;
async function test(name, run) {
  tests++;
  try { await run(); console.log('PASS', name); }
  catch (error) { failures++; console.error('FAIL', name, '—', error?.stack ?? error); }
}

async function withBridge(run, config = {}, globals = {}, mode = 'reserved2') {
  const h = await bridgeHarness({ config: { socialV2: { sticker: { enabled: false }, proactive: { enabled: false }, ...config } }, globals });
  h.setMode(mode);
  const st = h.getSocialV2State(KEY);
  const server = h.startConsoleServer();
  if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
  const request = (route, { token = st.agentToken, consoleToken = 'fixture-console-token', key = KEY, query = '', agent = !!token, body } = {}) => new Promise((resolve, reject) => {
    const headers = {};
    if (consoleToken) headers['x-console-token'] = consoleToken;
    if (token) headers['x-agent-token'] = token;
    if (agent) headers['x-agent-call'] = '1';
    if (body) headers['content-type'] = 'application/json';
    const req = http.request({ hostname: '127.0.0.1', port: server.address().port,
      path: `${route.startsWith('/') ? route : `/api/socialV2/${route}`}?key=${encodeURIComponent(key)}${query}`,
      method: body ? 'POST' : 'GET', headers }, (res) => {
      let data = ''; res.setEncoding('utf8');
      res.on('data', (c) => { data += c; });
      res.on('end', () => { try { resolve({ status: res.statusCode, data: JSON.parse(data) }); } catch (e) { reject(e); } });
    });
    req.on('error', reject);
    req.end(body ? JSON.stringify(body) : undefined);
  });
  try { await run({ h, st, request }); }
  finally { await new Promise((resolve) => server.close(resolve)); await h.close(); }
}

// ── 1. 端点行为 ────────────────────────────────────────────────────────────
await test('group-members 返回 userId/nickname/card，并带 count/truncated', async () => {
  await withBridge(async ({ request }) => {
    const out = await request('group-members');
    assert.equal(out.status, 200, JSON.stringify(out.data));
    assert.equal(out.data.count, 3);
    assert.equal(out.data.returned, 3);
    assert.equal(out.data.truncated, false);
    assert.deepEqual(out.data.members.map((m) => m.userId), ['111', '222', '123'], 'userId 必须是字符串（模型要拿它 @ 人）');
    assert.equal(out.data.members[0].nickname, '小明');
    assert.equal(out.data.members[2].role, 'owner');
  });
});

await test('group-members 尊重 limit 上限并标记 truncated', async () => {
  await withBridge(async ({ request }) => {
    const out = await request('group-members', { query: '&limit=2' });
    assert.equal(out.status, 200);
    assert.equal(out.data.returned, 2);
    assert.equal(out.data.truncated, true);
  });
});

await test('控制台可读取 100 人以上的群，MCP 仍受分页上限约束', async () => {
  const members = Array.from({ length: 150 }, (_, i) => ({ user_id: i + 10000, nickname: `成员${i}` }));
  class GroupBot {
    async request() { return { data: members }; }
  }
  await withBridge(async ({ request }) => {
    const console = await request('group-members', { token: '', query: '&all=1' });
    assert.equal(console.status, 200);
    assert.equal(console.data.members.at(-1).nickname, '成员149');
    assert.equal(console.data.returned, 150);
    assert.equal(console.data.truncated, false);
    const agent = await request('group-members', { query: '&all=1&limit=100' });
    assert.equal(agent.status, 200);
    assert.equal(agent.data.returned, 100);
    assert.equal(agent.data.truncated, true);
  }, {}, { SnowLumaWebSocketClient: GroupBot });
});

await test('外号导入是按名字与群合并的原子写入，并保留锁定状态', async () => {
  const rows = [
    { name: '小明', alias: '甲群称呼', group: '456', locked: true, at: 71 },
    { name: '小明', alias: '乙群称呼', group: '789', locked: false, at: 72 }
  ];
  await withBridge(async ({ request }) => {
    const payload = { action: 'import', aliases: rows };
    const write = (body) => request('alias', { token: '', body });
    assert.equal((await request('alias', { body: { ...payload, key: KEY } })).status, 403);
    const imported = await write(payload);
    assert.equal(imported.status, 200);
    assert.equal(imported.data.imported, 2);
    assert.deepEqual(imported.data.aliases.map(({ alias, group, locked, at }) => [alias, group, Boolean(locked), at]), [
      ['甲群称呼', '456', true, 71], ['乙群称呼', '789', false, 72]
    ]);
    assert.equal((await write({ action: 'import', aliases: [{ name: '小明', alias: '改写', group: '456' }, { name: '无效' }] })).status, 400);
    assert.equal((await write({ action: 'import', aliases: [rows[0], rows[0]] })).status, 400);
    assert.equal((await write({ action: 'import', aliases: Array.from({ length: 200 }, (_, i) => ({ name: `样本${i}`, alias: '称呼' })) })).status, 409);
    assert.deepEqual((await write({ action: 'list' })).data.aliases, imported.data.aliases);
  });
});

await test('GIF 回执区分仅生成、发送失败、未确认和已送达，并始终返回产物', async () => {
  let mode = 'unconfirmed';
  let sends = 0;
  class Gateway {
    async sendGroupMessage() {
      sends++;
      if (mode === 'unconfirmed') throw new Error('fixture receipt not confirmed');
      if (mode === 'failed') throw new Error('fixture send failed');
      return { message_id: 123 };
    }
  }
  await withBridge(async ({ h, request }) => {
    for (const [expected, send, status] of [
      ['not_requested', false, 'unconfirmed'], ['unconfirmed', true, 'unconfirmed'], ['failed', true, 'failed'], ['sent', true, 'sent']
    ]) {
      const source = path.join(h.temp, expected + '.mp4');
      fs.writeFileSync(source, 'fixture ' + expected);
      mode = status;
      const before = sends;
      const result = await request('/api/media/video-gif', { body: { key: KEY, path: source, send } });
      assert.equal(result.status, 200);
      assert.equal(result.data.sendStatus, expected);
      assert.equal(result.data.sent, expected === 'sent');
      assert.equal(result.data.messageId, expected === 'sent' ? 123 : undefined);
      assert.equal(sends - before, send ? 1 : 0);
      assert.ok(fs.existsSync(result.data.file));
      if (expected === 'unconfirmed') {
        const duplicate = await request('/api/media/video-gif', { body: { key: KEY, path: source } });
        assert.equal(duplicate.data.duplicate, true);
        assert.equal(duplicate.data.sendStatus, 'unconfirmed');
        assert.equal(sends - before, 1);
      }
    }
  }, {}, {
    SnowLumaWebSocketClient: Gateway,
    videoToGif: async (source) => {
      const file = source.replace(/\.mp4$/, '.gif');
      const header = Buffer.from('47494638396101000100800000000000ffffff21f90401000000002c00000000010001000002024401003b', 'hex');
      fs.writeFileSync(file, Buffer.concat([header, fs.readFileSync(source)]));
      return { ok: true, file, bytes: 42, width: 1, fps: 8, seconds: 1, attempts: 1 };
    }
  });
});

await test('桥接自动回传与大肥鱼改用本地视频、GIF 或图集时，同一会话只发一次', async () => {
  const url = 'https://www.bilibili.com/video/BV1wGsw6gE6Q';
  let finishDownload;
  const download = new Promise((resolve) => { finishDownload = resolve; });
  let enteredUpload;
  const uploading = new Promise((resolve) => { enteredUpload = resolve; });
  let releaseUpload;
  const uploadReceipt = new Promise((resolve) => { releaseUpload = resolve; });
  const uploads = [];
  await withBridge(async ({ h, request }) => {
    await startFixtureQqTurn(h, KEY);
    h.noteBiliWakeV2(KEY);
    const automatic = path.join(h.temp, 'automatic.mp4');
    const manualCopy = path.join(h.temp, 'manual.mp4');
    const otherEncoding = path.join(h.temp, 'other.mp4');
    fs.writeFileSync(automatic, 'video in original format');
    fs.copyFileSync(automatic, manualCopy);
    fs.writeFileSync(otherEncoding, 'same clip in another encoding');
    assert.equal(h.startBiliVideoJob(KEY, url, 101), true);
    const gif = await request('/api/media/video-gif', { body: { key: KEY, url: `${url}?share_source=copy_web` } });
    assert.equal(gif.data.sendStatus, 'processing');
    assert.equal(gif.data.duplicate, true);
    try {
      finishDownload({ ok: true, file: automatic, sourceUrl: url, bytes: 24 });
      await Promise.race([uploading, new Promise((_, reject) => setTimeout(() => reject(new Error('自动上传未开始')), 1500).unref())]);
      const duplicate = await request('/api/images/send-file', { body: { key: KEY, path: manualCopy } });
      assert.equal(duplicate.status, 200, JSON.stringify(duplicate.data));
      assert.equal(duplicate.data.sendStatus, 'sending');
      assert.equal(duplicate.data.sent, false);
    } finally { releaseUpload(); }
    for (let i = 0; i < 20; i++) {
      const after = await request('/api/media/video-gif', { body: { key: KEY, url } });
      if (after.data.sendStatus === 'sent') break;
      assert.equal(after.data.sendStatus, 'sending');
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const gallery = await request('/api/media/gallery', { body: { key: KEY, url, file: otherEncoding } });
    assert.equal(gallery.status, 200, JSON.stringify(gallery.data));
    assert.equal(gallery.data.videoSkipped, 1);
    assert.equal(gallery.data.sent, 0);
    assert.deepEqual(uploads, [456]);
  }, { biliVideo: { introNote: false } }, {
    downloadBiliVideo: async () => download,
    cleanupBiliCache: () => {},
    validateFetchUrl: async () => {},
    resolveCookiesFileFor: async () => ({}),
    fetchGallery: async () => {
      const item = await download;
      const file = path.join(path.dirname(item.file), 'other.mp4');
      return { ok: true, items: [{ kind: 'video', file }], total: 1, skipped: 0 };
    },
    fetch: async (_url, init) => {
      const body = JSON.parse(init?.body || '{}');
      if (body.message?.[0]?.type === 'video') {
        uploads.push(body.group_id);
        enteredUpload();
        await uploadReceipt;
      }
      return { ok: true, status: 200, json: async () => ({ status: 'ok', retcode: 0, data: { message_id: 123 } }) };
    }
  });
});

await test('视频回执不确定只投递一次，明确拒绝才转 GIF', async () => {
  let mode = 'unknown';
  let uploads = 0;
  let gifs = 0;
  let previews = 0;
  class Gateway {
    async sendGroupMessage() { previews++; return { message_id: 99 }; }
  }
  await withBridge(async ({ h, request }) => {
    await startFixtureQqTurn(h, KEY);
    for (const item of ['unknown', 'rejected']) {
      mode = item;
      const file = path.join(h.temp, item + '.mp4');
      fs.writeFileSync(file, item);
      const send = () => request('/api/images/send-file', { body: { key: KEY, path: file } });
      const first = await send();
      assert.equal(first.status, 200, JSON.stringify(first.data));
      assert.equal(first.data.sendStatus, item === 'unknown' ? 'unconfirmed' : 'fallback');
      assert.equal(first.data.messageId, item === 'unknown' ? undefined : 99);
      const second = await send();
      assert.equal(second.data.sendStatus, first.data.sendStatus);
      assert.equal(second.data.duplicate, true);
      assert.equal(second.data.sent, false);
      assert.equal(gifs, item === 'unknown' ? 0 : 1);
      assert.equal(previews, gifs);
    }
    assert.equal(uploads, 2);
  }, {}, {
    SnowLumaWebSocketClient: Gateway,
    fetch: async (_url, init) => {
      if (JSON.parse(init?.body || '{}').message?.[0]?.type === 'video') {
        uploads++;
        if (mode === 'unknown') throw Object.assign(new Error('request interrupted'), { cause: { code: 'ECONNRESET' } });
      }
      return { ok: false, status: 400, json: async () => ({ status: 'failed', retcode: 100, wording: 'highway upload error 921' }) };
    },
    videoToGif: async (source) => {
      gifs++;
      const file = source.replace(/\.mp4$/, '.gif');
      fs.writeFileSync(file, Buffer.from('47494638396101000100800000000000ffffff21f90401000000002c00000000010001000002024401003b', 'hex'));
      return { ok: true, file };
    }
  });
});

await test('group-members 令牌校验：代理令牌错 / 什么令牌都没有，都必须拒', async () => {
  await withBridge(async ({ st, request }) => {
    // 代理令牌存在但不对 → 403（这是 v2 读工具的统一口径）
    const badToken = await request('group-members', { token: 'deadbeef' });
    assert.equal(badToken.status, 403, JSON.stringify(badToken.data));
    // 既没有代理令牌、也没有控制台令牌 → 不该被当成操作者放行
    const nothing = await request('group-members', { token: '', consoleToken: '' });
    assert.ok([401, 403].includes(nothing.status), `无凭据必须拒绝，实际 ${nothing.status}`);
    const privateKey = await request('group-members', { key: 'private:123', token: st.agentToken });
    assert.equal(privateKey.status, 400, '私聊没有群成员概念，必须明确报错而不是瞎查');
    const badKey = await request('group-members', { key: 'group:not-a-number' });
    assert.equal(badKey.status, 400);
  });
});

await test('group-members 不在白名单的群被拒（不会变成任意群枚举入口）', async () => {
  await withBridge(async ({ st, request }) => {
    const out = await request('group-members', { key: 'group:999999', token: st.agentToken });
    assert.equal(out.status, 403, JSON.stringify(out.data));
    // 控制台也受群白名单限制。
    const noToken = await request('group-members', { key: 'group:999999', token: '' });
    assert.equal(noToken.status, 403, `无令牌也不得枚举非白名单群：${JSON.stringify(noToken.data)}`);
  });
});

await test('closed-agent 绑定管理员私聊令牌并遵守群白名单，控制台照常读取', async () => {
  await withBridge(async ({ h, st, request }) => {
    const key = `private:${h.cfg.ownerQQ}`;
    const owner = { key, token: h.getSocialV2State(key).agentToken, query: '&groupId=456' };
    const ok = await request('group-members', owner);
    assert.equal(ok.status, 200, JSON.stringify(ok.data));
    assert.equal(ok.data.key, KEY);
    assert.ok(ok.data.members.length > 0);
    for (const denied of [
      { ...owner, query: '&groupId=999999' },
      { ...owner, key: KEY, token: st.agentToken },
      { ...owner, token: st.agentToken },
      { ...owner, token: '', agent: true }
    ]) assert.equal((await request('group-members', denied)).status, 403);
    assert.equal((await request('group-members', { ...owner, query: '' })).status, 400);
    assert.equal((await request('group-members', { token: '' })).status, 200);
    assert.equal((await request('group-members', { key: 'group:999999', token: '' })).status, 403);
  }, {}, {}, 'closed-agent');
});

await test('reserved2 的 groupId 不能改变已绑定的群', async () => {
  await withBridge(async ({ request }) => {
    assert.equal((await request('group-members', { query: '&groupId=789' })).status, 403);
  });
});

await test('selfcheck 只向绑定会话返回健康状态，控制台保留诊断细节', async () => {
  const report = {
    healthy: false, summary: '1/2 项不通', checks: [
      { id: 'gsv', label: '语音克隆', ok: true, standby: true, detail: '内部服务地址' },
      { id: 'comfyui', label: '出图', ok: false, detail: '本机目录', hint: '内部排查信息' }
    ]
  };
  await withBridge(async ({ request }) => {
    const result = await request('/api/selfcheck');
    assert.equal(result.status, 200);
    assert.equal(result.data.healthy, false);
    assert.deepEqual(result.data.checks, [
      { id: 'gsv', label: '语音克隆', ok: true, standby: true },
      { id: 'comfyui', label: '出图', ok: false }
    ]);
    assert.equal((await request('/api/selfcheck', { agent: true, token: '' })).status, 403);
    assert.equal((await request('/api/selfcheck', { key: 'private:123' })).status, 403);
    const console = await request('/api/selfcheck', { token: '' });
    assert.deepEqual(console.data, report);
  }, {}, { runSelfcheck: async () => report });
});

await test('LoRA 清单给光辉、千问生成可解析的工具参数，H3 条目不推荐调用', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-lora-usage-'));
  try {
    fs.mkdirSync(path.join(dir, '样本'));
    for (const [name, base] of [['example_il.safetensors', 'sdxl_base_v1-0'], ['example-qwen.safetensors', 'qwen_image_2'],
      ['minimax-h3-turbo.safetensors', 'qwen_image_2'], ['example.safetensors', 'sd_1_5']]) {
      const body = Buffer.from(JSON.stringify({ __metadata__: { ss_base_model_version: base } }));
      const len = Buffer.alloc(8);
      len.writeBigUInt64LE(BigInt(body.length));
      fs.writeFileSync(path.join(dir, '样本', name), Buffer.concat([len, body]));
    }
    await withBridge(async ({ h, request }) => {
      h.cfg.loraDir = dir;
      const result = await request('/api/loras/list');
      assert.equal(result.status, 200);
      const byKind = Object.fromEntries(result.data.loras.map((row) => [row.baseKind, row]));
      for (const base of ['illustrious', 'qwen21']) {
        const row = byKind[base];
        assert.match(row.usage, /^comfy_draw\(\{/);
        const args = JSON.parse(row.usage.slice('comfy_draw('.length, -1));
        assert.equal(args.base, base);
        assert.equal(args.loras[0].name, row.file);
        assert.ok(args.prompt);
      }
      // H3 视频工具（comfy_video）已下线：h3 底座条目仍然要能被识别出来（别把清单搞成空的），
      // 但**不再给任何推荐调用** —— 给一句调不通的工具名只会诱导模型去调空气。
      assert.equal(byKind.h3.baseKind, 'h3');
      assert.equal(byKind.h3.usage, '', 'H3 不可用时不得再生成 comfy_video 推荐调用');
      assert.equal(byKind.unknown.usage, '');
      // 整个响应里都不许残留已删除的工具名（否则控制台/模型提示会继续引用它）。
      assert.ok(!JSON.stringify(result.data).includes('comfy_video'));
    });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

await test('工具开关能关掉 group-members（getGroupMembers=false）', async () => {
  await withBridge(async ({ request }) => {
    const out = await request('group-members');
    assert.equal(out.status, 403);
    assert.match(out.data.error, /qq_get_group_members/);
  }, { tools: { getGroupMembers: false } });
});

// ── 2. WS 不可用时走 HTTP 兜底 ─────────────────────────────────────────────
class WsDownBot {
  onPrivateMessage() {} onGroupMessage() {} onNotice() {} onEvent() {} onEventError() {}
  async request() { throw new Error('SnowLuma WebSocket closed before opening'); }
  async getImage() { return null; }
  async fetchFaceEntity() { return null; }
  async connect() {} close() {}
}

await test('WS 挂了，群成员查询仍然可用（HTTP 兜底）', async () => {
  // 这个 fakeFetch 同时服务两条路：WS 抛错后 onebotHttpAction 会打 HTTP 拿成员数组。
  const fetchStub = async (url) => {
    if (String(url).endsWith('/get_group_member_list')) {
      return { ok: true, status: 200, json: async () => ({ status: 'ok', retcode: 0, data: [{ user_id: 999, nickname: 'HTTP 成员', card: '' }] }) };
    }
    return { ok: true, status: 200, json: async () => ({ status: 'ok', retcode: 0, data: {} }) };
  };
  await withBridge(async ({ request }) => {
    const out = await request('group-members');
    assert.equal(out.status, 200, JSON.stringify(out.data));
    assert.deepEqual(out.data.members.map((m) => m.nickname), ['HTTP 成员']);
  }, {}, { SnowLumaWebSocketClient: WsDownBot, fetch: fetchStub });
});

// ── 3. 源码级断言：注册期按模式收敛 ────────────────────────────────────────
await test('旧只读工具按启动模式注册，v2 群成员工具不依赖 closed-agent', async () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/mcp-snowluma-safe.js'), 'utf8');
  assert.match(src, /registerLegacyReadTools/, '必须有按模式决定的注册开关');
  assert.match(src, /mode === '' \|\| bootBridgeMode === 'closed-agent'|bootBridgeMode === '' \|\| bootBridgeMode === 'closed-agent'/,
    '只在 closed-agent（或探测失败）时注册旧只读工具');
  // qq_list_groups / qq_get_group_history 必须包在开关里
  for (const name of ['qq_list_groups', 'qq_get_group_history']) {
    const at = src.indexOf(`'${name}'`);
    assert.ok(at > 0, `${name} 应当仍存在（closed-agent 下要能用）`);
    const guarded = src.lastIndexOf('if (registerLegacyReadTools) {', at);
    assert.ok(guarded > 0, `${name} 必须被 if (registerLegacyReadTools) 包住`);
    const between = src.slice(guarded, at);
    assert.ok(!between.includes('}\n\n//'), `${name} 与开关之间不能夹着别的注册块`);
  }
  // qq_get_group_members 必须是 v2 形态（带 key+token），且不在开关里
  const membersAt = src.indexOf("'qq_get_group_members'");
  assert.ok(membersAt > 0);
  const membersBlock = src.slice(membersAt, membersAt + 900);
  assert.match(membersBlock, /key: z\.string\(\)/, 'v2 形态必须有 key');
  assert.match(membersBlock, /token: z\.string\(\)/, 'v2 形态必须有 token');
  assert.match(membersBlock, /groupId: z\.union\([^\n]+\.optional\(\)/, 'groupId 可选，当前会话 key 和 token 必填');
  assert.ok(src.lastIndexOf('if (registerLegacyReadTools) {', membersAt) < src.indexOf("'qq_list_groups'"),
    'qq_get_group_members 不能落在旧只读工具的注册开关里');
  // 工具开关登记（否则控制台关不掉它）
  assert.match(src, /qq_get_group_members: 'getGroupMembers'/, '工具开关要登记 getGroupMembers');
});

console.log(`\n${failures ? 'FAILED' : 'ALL PASS'}  tests=${tests} failures=${failures}`);
if (failures) process.exit(1);
