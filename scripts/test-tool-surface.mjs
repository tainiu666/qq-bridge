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
import { videoSourceId } from '../src/video-delivery.js';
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

async function withBridge(run, config = {}, globals = {}, mode = 'reserved2', files = {}) {
  const h = await bridgeHarness({ config: { socialV2: { sticker: { enabled: false }, proactive: { enabled: false }, qqPacing: { mediaGapMs: 0, mediaMaxPerWindow: 0 }, ...config } }, globals, files });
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
await test('R30 语音总开关关闭时，智能体工具清单与列语音接口一致', async () => {
  await withBridge(async ({ request }) => {
    const voices = await request('voices', { query: '&probe=0' });
    assert.equal(voices.status, 403);
    assert.match(voices.data.error, /语音功能已关闭/);
    const prompt = await request('prompt');
    assert.equal(prompt.status, 200);
    assert.deepEqual(prompt.data.enabledTools.filter(name => /qq_send_voice|qq_list_voices/.test(name)), []);
  }, { voice: { enabled: false }, tools: { sendVoice: true } });
});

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
    // This test exercises GIF delivery receipts. The path guard has its own boundary tests,
    // and the shared harness intentionally lives outside the production workspace roots.
    resolveAllowedVideoPath: source => ({ ok: true, path: source }),
    videoToGif: async (source) => {
      const file = source.replace(/\.mp4$/, '.gif');
      const header = Buffer.from('47494638396101000100800000000000ffffff21f90401000000002c00000000010001000002024401003b', 'hex');
      fs.writeFileSync(file, Buffer.concat([header, fs.readFileSync(source)]));
      return { ok: true, file, bytes: 42, width: 1, fps: 8, seconds: 1, attempts: 1 };
    }
  });
});

await test('同源视频在途时去重，确认送达后允许显式另发 GIF 和保存文件', async () => {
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
    const automatic = path.join(h.temp, 'automatic.mp4');
    const manualCopy = path.join(h.temp, 'manual.mp4');
    const otherEncoding = path.join(h.temp, 'other.mp4');
    fs.writeFileSync(automatic, Buffer.alloc(310 * 1024, 0x31));
    fs.copyFileSync(automatic, manualCopy);
    fs.writeFileSync(otherEncoding, 'same clip in another encoding');
    assert.equal(h.startBiliVideoJob(KEY, url, 101), true);
    const gif = await request('/api/media/video-gif', { body: { key: KEY, url: `${url}?share_source=copy_web` } });
    assert.equal(gif.data.sendStatus, 'processing');
    assert.equal(gif.data.duplicate, true);
    try {
      finishDownload({ ok: true, file: automatic, sourceUrl: url, bytes: fs.statSync(automatic).size });
      await Promise.race([uploading, new Promise((_, reject) => setTimeout(() => reject(new Error('自动上传未开始')), 1500).unref())]);
      const duplicate = await request('/api/images/send-file', { body: { key: KEY, path: manualCopy } });
      assert.equal(duplicate.status, 200, JSON.stringify(duplicate.data));
      assert.equal(duplicate.data.sendStatus, 'sending');
      assert.equal(duplicate.data.sent, false);
      assert.equal(duplicate.data.duplicate, true, '没有 sourceUrl 的重封装文件也要命中同会话在途视频来源');
    } finally { releaseUpload(); }
    for (let i = 0; i < 20 && h.videoDelivery.lookup(KEY, [videoSourceId(url)])?.status !== 'sent'; i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const after = await request('/api/media/video-gif', { body: { key: KEY, url } });
    assert.equal(after.data.sendStatus, 'sent', JSON.stringify(after.data));
    assert.equal(after.data.format, 'gif');
    assert.ok(fs.existsSync(after.data.file));
    const duplicateGif = await request('/api/media/video-gif', { body: { key: KEY, url } });
    assert.equal(duplicateGif.data.duplicate, true);
    assert.equal(duplicateGif.data.format, 'gif');
    const laterGif = await request('/api/media/video-gif', { body: { key: KEY, url, startSec: 1 } });
    assert.equal(laterGif.data.sent, true, JSON.stringify(laterGif.data));
    assert.equal(laterGif.data.startSec, 1);
    assert.notEqual(laterGif.data.file, after.data.file);
    const repeatedLater = await request('/api/media/video-gif', { body: { key: KEY, url, startSec: 1 } });
    assert.equal(repeatedLater.data.duplicate, true);
    const saved = await request('/api/media/save', { body: { key: KEY, url, kind: 'video' } });
    assert.equal(saved.data.saved, true, JSON.stringify(saved.data));
    assert.ok(fs.existsSync(saved.data.path));
    assert.equal(saved.data.sent, false);
    const gallery = await request('/api/media/gallery', { body: { key: KEY, url, file: otherEncoding } });
    assert.equal(gallery.status, 200, JSON.stringify(gallery.data));
    assert.equal(gallery.data.videoSkipped, 1);
    assert.equal(gallery.data.sent, 0);
    assert.deepEqual(uploads, [456]);
  }, { biliVideo: { introNote: false } }, {
    SnowLumaWebSocketClient: class {
      async sendGroupMessage() { return { message_id: 124 }; }
    },
    downloadBiliVideo: async () => download,
    downloadVideo: async () => ({ ok: true, buffer: Buffer.alloc(4096) }),
    downloadWithYtDlp: async (_url, { dir }) => {
      const file = path.join(dir, 'saved.mp4');
      fs.writeFileSync(file, Buffer.alloc(310 * 1024));
      return { ok: true, file };
    },
    videoToGif: async (source) => {
      const file = source.replace(/\.mp4$/, '.gif');
      fs.writeFileSync(file, Buffer.from('47494638396101000100800000000000ffffff21f90401000000002c00000000010001000002024401003b', 'hex'));
      return { ok: true, file, bytes: 42, width: 1, fps: 8, seconds: 1, attempts: 1 };
    },
    hasAudioStream: () => true,
    resolveFfmpegDir: () => '',
    cleanupBiliCache: () => {},
    validateFetchUrl: async (url) => ({ url: new URL(url) }),
    dumpEgoCookiesNetscape: async () => ({ ok: false, error: 'fixture' }),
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

await test('只抓图集返回路径，桥接没有投递或删除媒体', async () => {
  let file;
  await withBridge(async ({ h, request }) => {
    file = path.join(h.temp, 'retained.mp4');
    fs.writeFileSync(file, 'fixture video');
    const result = await request('/api/media/gallery', { body: { key: KEY, url: 'https://example.com/video', send: false } });
    assert.equal(result.status, 200);
    assert.equal(result.data.sent, 0);
    assert.equal(result.data.items[0].path, file);
    assert.equal(fs.existsSync(file), true);
    assert.equal(h.calls.sent.length, 0);
    assert.equal(h.calls.http.some(({ body }) => body?.message?.some((item) => item.type === 'video')), false);
  }, {}, {
    validateFetchUrl: async () => {},
    dumpEgoCookiesNetscape: async () => ({ ok: false, error: 'fixture' }),
    fetchGallery: async () => ({ ok: true, items: [{ file, kind: 'video', bytes: 13 }], total: 1, skipped: 0 }),
  });
});

await test('X 图集重复查询保留未确认提示，只提交一次图片', async () => {
  const url = 'https://x.com/fixture/status/1234567890123';
  let file;
  let sends = 0;
  await withBridge(async ({ h, request }) => {
    file = path.join(h.temp, 'photo.png');
    h.bot.sendGroupMessage = async () => { sends++; return null; };
    for (let i = 0; i < 2; i++) {
      const result = await request('/api/media/gallery', { body: { key: KEY, url } });
      assert.equal(result.status, 200, JSON.stringify(result.data));
      assert.equal(result.data.ok, true);
      assert.equal(result.data.sent, 0);
      assert.equal(result.data.albumUnconfirmed, 1);
      assert.equal(result.data.albumSkipped, 0);
      assert.equal(fs.existsSync(file), false);
    }
    assert.equal(sends, 1);
  }, {}, {
    validateFetchUrl: async () => {},
    dumpEgoCookiesNetscape: async () => ({ ok: false, error: 'fixture' }),
    fetchGallery: async () => {
      fs.writeFileSync(file, Buffer.from('89504e470d0a1a0a', 'hex'));
      return { ok: true, items: [{ file, kind: 'image', src: 'https://pbs.twimg.com/media/fixture' }], total: 1, skipped: 0 };
    },
  });
});

await test('X 图集指定第 2 段只取该段，重复查询仍标明 QQ 回执未知', async () => {
  const url = 'https://x.com/fixture/status/2345678901/video/2';
  const direct = 'https://video.twimg.com/ext_tw_video/789/pu/720x720/second.mp4';
  let scratch;
  let fetches = 0;
  let wholePost = 0;
  await withBridge(async ({ h, request }) => {
    scratch = h.temp;
    const first = await request('/api/media/gallery', { body: { key: KEY, url, send: false } });
    assert.equal(first.status, 200);
    assert.equal(first.data.downloaded, 1);
    const job = h.videoDelivery.claim(KEY, [videoSourceId(url)], 'sending').record;
    h.videoDelivery.finish(job, { status: 'unconfirmed', format: 'video' });
    const again = await request('/api/media/gallery', { body: { key: KEY, url } });
    assert.equal(again.status, 200);
    assert.equal(again.data.videoUnconfirmed, 1);
    assert.equal(again.data.videoSkipped, 0);
    assert.equal(again.data.sent, 0);
    assert.equal(wholePost, 0);
    assert.equal(again.data.downloaded, 0);
    assert.equal(fetches, 1, '该位次回执未确认，重复请求不能再次下载');
    assert.equal(fs.existsSync(first.data.items[0].path), true);
  }, {}, {
    validateFetchUrl: async () => {},
    getXVideoViaFx: async (target) => { assert.equal(target, url); return { ok: true, url: direct }; },
    fetchGallery: async () => { wholePost++; throw Error('抓到了整条推文'); },
    downloadGalleryUrls: async (urls) => {
      assert.deepEqual(Array.from(urls), [direct]);
      const file = path.join(scratch, 'part2-' + ++fetches + '.mp4');
      fs.writeFileSync(file, Buffer.alloc(2048));
      return { ok: true, items: [{ file, kind: 'video', src: direct }], total: 1, skipped: 0 };
    },
  });
});

async function checkGalleryGif({ url, fallback, downloads }) {
  const direct = gifDirect;
  const steps = [];
  let scratch;
  await withBridge(async ({ h, request }) => {
    scratch = h.temp;
    h.bot.sendGroupMessage = async (_id, segments) => {
      steps.push(segments[0]?.type);
      assert.match(segments[0]?.data.file, /^base64:\/\/R0lGOD/);
      return { message_id: 89 };
    };
    const result = await request('/api/media/gallery', { body: { key: KEY, url } });
    assert.equal(result.status, 200, JSON.stringify(result.data));
    assert.deepEqual(steps, [...downloads, 'convert', 'image']);
    assert.equal(result.data.sent, 1);
  }, { x: { useAccount: true } }, {
    validateFetchUrl: async () => {},
    dumpEgoCookiesNetscape: async () => ({ ok: false, error: 'fixture' }),
    fetchGallery: async () => ({ ok: false, error: 'fixture' }),
    getXVideoViaFx: async () => ({ ok: true, video: { url: direct, type: 'gif' } }),
    xTweetMediaEgo: async () => ({ ok: true, videos: [direct], images: [] }),
    downloadGalleryUrls: async urls => {
      steps.push(...urls);
      if (fallback) return { ok: false, error: 'fixture' };
      fs.mkdirSync(path.join(scratch, 'ego-cache'), { recursive: true });
      const file = path.join(scratch, 'ego-cache', 'fallback.mp4');
      fs.writeFileSync(file, Buffer.alloc(9000));
      return { ok: true, items: [{ file, kind: 'video', src: direct }], total: 1, skipped: 0 };
    },
    downloadWithYtDlp: async (target, { dir }) => {
      steps.push(target);
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, 'second.mp4');
      fs.writeFileSync(file, Buffer.alloc(9000));
      return { ok: true, file, bytes: 9000, sourceUrl: target, asGif: false };
    },
    makeVideoThumb: async () => '',
    hasAudioStream: () => true,
    videoToGif: async input => {
      steps.push('convert');
      const file = input + '.gif';
      fs.writeFileSync(file, Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64'));
      return { ok: true, file };
    },
    fetch: async (_url, options) => {
      if (options?.method === 'HEAD') return new Response(null, { headers: { 'content-length': '9000' } });
      const body = JSON.parse(options?.body || '{}');
      if (body.message) steps.push(body.message[0]?.type);
      return Response.json({ status: 'ok', retcode: 0, data: { message_id: 88 } });
    },
  });
}

const gifPost = 'https://x.com/fixture/status/1234567890123';
const gifDirect = 'https://video.twimg.com/tweet_video/789.mp4';
await test('X 原生 GIF 由 ego 图集回退下载后仍走 GIF 通道', () =>
  checkGalleryGif({ url: gifPost, downloads: [gifDirect] }));
await test('X 指定第 2 段直链下载后仍走 GIF 通道', () =>
  checkGalleryGif({ url: gifPost + '/video/2', downloads: [gifDirect] }));
await test('X 指定第 2 段回退 yt-dlp 后仍走 GIF 通道', () =>
  checkGalleryGif({ url: gifPost + '/video/2', fallback: true, downloads: [gifDirect, gifPost + '/video/2'] }));

await test('视频抽帧总开关对外链入口生效', async () => {
  await withBridge(async ({ request }) => {
    const response = await request('/api/media/video-frames', { body: { url: 'https://example.com/demo.mp4' } });
    assert.equal(response.status, 403);
    assert.match(response.data.error, /已关闭/);
  }, { media: { videoEnabled: false } }, {
    validateFetchUrl: async () => assert.fail('关闭时不应该开始取流'),
  });
});

await test('转 GIF 失败按阶段回执，下载临时原片始终清理', async () => {
  await withBridge(async ({ h, request }) => {
    const result = await request('/api/media/video-gif', { body: { key: KEY, url: 'https://example.com/video.mp4', send: false } });
    assert.equal(result.status, 502);
    assert.equal(result.data.stage, 'ffmpeg');
    assert.match(result.data.error, /ffmpeg/i);
    assert.deepEqual(fs.readdirSync(path.join(h.temp, 'state', 'gif-cache')), []);
  }, {}, {
    validateFetchUrl: async () => {},
    dumpEgoCookiesNetscape: async () => ({ ok: false, error: 'fixture' }),
    downloadVideo: async () => ({ ok: true, buffer: Buffer.alloc(4096) }),
    videoToGif: async () => ({ ok: false, stage: 'ffmpeg', attempts: 1 }),
  });
});

await test('补发首条仍等 QQ 回执时，其他视频仍可从磁盘队列恢复', async () => {
  let entered;
  let finish;
  const started = new Promise((resolve) => { entered = resolve; });
  const receipt = new Promise((resolve) => { finish = resolve; });
  const uploads = [];
  const queueLogs = [];
  await withBridge(async ({ h }) => {
    const queue = path.join(h.temp, 'state', 'pending-video.json');
    const items = [1, 2].map((id) => {
      const file = path.join(h.temp, `pending-${id}.mp4`);
      fs.writeFileSync(file, Buffer.alloc(4096, id));
      return { key: KEY, file, at: Date.now(), ids: [`url:fixture-${id}`] };
    });
    fs.writeFileSync(queue, JSON.stringify({ version: 1, items }));
    const flushing = h.flushReadyVideosV2(KEY);
    try {
      await Promise.race([started, new Promise((_, reject) => setTimeout(() => reject(new Error('未开始投递')), 1500).unref())]);
      h.flushReadyVideosV2(KEY);
      assert.equal(uploads.length, 1);
      assert.deepEqual(JSON.parse(fs.readFileSync(queue, 'utf8')).items.map(({ file }) => file), items.map(({ file }) => file));
    } finally { finish(); }
    await Promise.race([flushing, new Promise((_, reject) => setTimeout(() => reject(new Error('补发仍未结束')), 10000).unref())]);
    assert.equal(uploads.length, 2, queueLogs.join('\n'));
    assert.deepEqual(JSON.parse(fs.readFileSync(queue, 'utf8')).items, []);
  }, { biliVideo: { introNote: false }, qqPacing: { mediaGapMs: 0 } }, {
    console: { log: (message) => { if (/补发|视频|未确认/.test(message)) queueLogs.push(message); }, error() {} },
    makeVideoThumb: async () => '',
    fetch: async (_url, init) => {
      const body = JSON.parse(init?.body || '{}');
      if (body.message?.[0]?.type === 'video') {
        uploads.push(body.message[0].data.file);
        entered();
        await receipt;
      }
      return { ok: true, status: 200, json: async () => ({ status: 'ok', retcode: 0, data: { message_id: uploads.length } }) };
    }
  });
});

await test('重启时即使普通去重过期，也不会补发已提交的待发项', async () => {
  await withBridge(async ({ h }) => {
    const file = path.join(h.temp, 'old-inflight.mp4');
    const queuePath = path.join(h.temp, 'state', 'pending-video.json');
    const ids = ['queued-video:restart-fixture', 'url:old-inflight'];
    const at = Date.now() - 11 * 60000;
    fs.writeFileSync(file, Buffer.alloc(4096));
    fs.writeFileSync(queuePath, JSON.stringify({ version: 1, items: [{ key: KEY, file, at, ids }] }));
    fs.writeFileSync(path.join(h.temp, 'state', 'video-delivery.json'), JSON.stringify({
      records: [{ key: KEY, ids, status: 'sending', at: at + 1000 }],
    }));
    h.flushReadyVideosV2(KEY);
    assert.deepEqual(JSON.parse(fs.readFileSync(queuePath, 'utf8')).items, []);
    assert.equal(h.calls.http.some(({ body }) => body?.message?.some((item) => item.type === 'video')), false);
  });
});

await test('X 抽帧优先用直链，动图备用下载仍交给 GIF 路径', async () => {
  const url = 'https://x.com/fixture/status/1234567890';
  const native = { url: 'https://video.twimg.com/tweet_video/example.mp4', type: 'gif' };
  const mp4 = Buffer.alloc(8192);
  mp4.write('ftypisom', 4);
  let directFails = false;
  let ytCalls = 0;
  let gifs = 0;
  let attemptedVideo = 0;
  let sourceFile;
  await withBridge(async ({ h, request }) => {
    sourceFile = path.join(h.temp, 'x-fallback.mp4');
    fs.writeFileSync(sourceFile, mp4);
    const watched = await request('/api/media/video-frames', { body: { url } });
    assert.equal(watched.data.ok, true, JSON.stringify(watched.data));
    assert.ok(watched.data.image.data);
    assert.equal(ytCalls, 0);

    directFails = true;
    h.flushReadyVideosV2(KEY);
    assert.equal(h.startDyxVideoJob(KEY, url, 123), true);
    for (let i = 0; i < 60 && !gifs; i++) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(ytCalls, 1);
    assert.equal(gifs, 1);
    assert.equal(attemptedVideo, 0);
  }, { biliVideo: { introNote: false } }, {
    validateFetchUrl: async () => {},
    dumpEgoCookiesNetscape: async () => ({ ok: false, error: 'fixture' }),
    getXVideoViaFx: async () => ({ ok: true, video: native }),
    getXMediaViaFx: async () => ({ kind: 'video', videos: [native], photos: [] }),
    safeFetchRawBuffer: async () => { if (directFails) throw new Error('fixture transport'); return { buffer: mp4 }; },
    videoToFrameGrid: async () => ({ ok: true, buffer: Buffer.alloc(128), mimeType: 'image/jpeg' }),
    downloadVideo: async () => { ytCalls++; return { ok: false }; },
    downloadWithYtDlp: async () => { ytCalls++; return { ok: true, file: sourceFile, bytes: mp4.length }; },
    videoToGif: async () => { gifs++; return { ok: false, stage: 'ffmpeg' }; },
    fetch: async (_url, init) => {
      if (init?.body && JSON.parse(init.body).message?.[0]?.type === 'video') attemptedVideo++;
      return { ok: true, status: 200, json: async () => ({ status: 'ok', retcode: 0, data: { message_id: 125 } }) };
    }
  });
});

await test('控制台先筛选媒体投递，再截取最新记录', async () => {
  await withBridge(async ({ h, request }) => {
    h.videoDelivery.recordMedia({ scope: 'group:4567', status: 'unconfirmed', mediaType: 'video' });
    for (let i = 0; i < 61; i++) h.videoDelivery.recordMedia({ scope: 'group:4567', status: 'sent', mediaType: 'image' });
    const recent = await request('/api/operations/media-deliveries', { token: '' });
    assert.equal(recent.data.events.length, 60);
    assert.equal(recent.data.counts.unconfirmed, 1);
    const filtered = await request('/api/operations/media-deliveries', { token: '', query: '&scopeQuery=4567&status=unconfirmed&mediaType=video' });
    assert.equal(filtered.data.windowTotal, 62);
    assert.equal(filtered.data.events.length, 1);
    assert.equal(filtered.data.events[0].status, 'unconfirmed');
  });
});

await test('QQ 小程序入站从 qqdocurl 启动一次下载，卡片标题不控制转 GIF 或裁剪', async () => {
  for (const command of ['', '转GIF', '发前十秒']) {
    const downloads = [];
    const url = 'https://bili2233.cn/test123?p=2';
    await withBridge(async ({ h, st }) => {
      st.bootstrapSent = true;
      const card = { app: 'com.tencent.miniapp_01', prompt: '[QQ小程序]帮我截取视频 转GIF', meta: { detail_1: {
        title: '哔哩哔哩', icon: 'https://miniapp.gtimg.cn/icon.jpg', url: 'm.q.qq.com/a/s/example', qqdocurl: url,
      } } };
      await h.handleIncoming('group', '456', {
        self_id: 10002, user_id: 123, group_id: 456, message_id: 98763,
        sender: { card: '测试' }, message: [
          { type: 'json', data: { data: JSON.stringify(card) } }, { type: 'text', data: { text: command } },
        ],
      }, h.cfg);
      assert.ok(st.unread.at(-1).text.includes(url));
      assert.ok(!st.unread.at(-1).text.includes('gtimg'));
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(downloads, command === '发前十秒' ? [] : [[url, !command]]);
      assert.deepEqual(h.calls.videoDownloads, command === '发前十秒' ? [] : [
        { provider: 'yt-dlp', url }, { provider: 'ego', url }
      ]);
      if (command === '发前十秒') assert.equal(st.pendingWakeReason, 'videoClip');
    }, { biliVideo: { enabled: true } }, {
      downloadBiliVideo: async (target, opts) => {
        downloads.push([target, opts.requireAudio]);
        return { ok: false, stage: 'probe', error: 'fixture' };
      },
      cleanupBiliCache: () => {},
    });
  }
});

await test('保存新短链时自动识别视频，确认超限后不换源重试', async () => {
  const calls = [];
  const url = 'https://bili2233.cn/Test123';
  await withBridge(async ({ request }) => {
    const r = await request('/api/media/save', { body: { key: KEY, url } });
    assert.equal(r.status, 400, JSON.stringify(r.data));
    assert.match(r.data.error, /超过 10 分钟/);
    assert.deepEqual(calls, [url]);
  }, {}, {
    validateFetchUrl: async (value) => ({ url: new URL(value) }),
    downloadBiliVideo: async (value) => { calls.push(value); return { ok: false, stage: 'limit', error: '超过 10 分钟' }; },
    downloadWithYtDlp: async () => { calls.push('yt-dlp'); return { ok: false }; },
    fetchVideoViaEgo: async () => { calls.push('dyx'); return { ok: false }; },
  });
});

await test('冷启动入站裁剪意图先登记，旧整条视频待发不会抢先发送', async () => {
  const url = 'https://www.bilibili.com/video/BV1clipintent1234';
  let uploads = 0;
  await withBridge(async ({ h, st }) => {
    h.setMode('reserved2');
    const state = h.getSocialV2State(KEY);
    state.bootstrapSent = true;
    state.wakeConfig.triggers.anyMessage = true;
    const pendingFile = path.join(h.temp, 'pending-whole-video.mp4');
    fs.writeFileSync(pendingFile, Buffer.alloc(9000, 0x31));
    fs.mkdirSync(path.join(h.temp, 'state'), { recursive: true });
    fs.writeFileSync(path.join(h.temp, 'state', 'pending-video.json'), JSON.stringify({ version: 1, items: [{
      key: KEY,
      file: pendingFile,
      title: 'queued whole video',
      at: Date.now(),
      ids: [videoSourceId(url)],
    }] }));
    await h.handleIncoming('group', '456', {
      self_id: 10002,
      user_id: 123,
      group_id: 456,
      message_id: 98761,
      sender: { card: '爸爸', nickname: '爸爸' },
      message: [{ type: 'text', data: { text: `发前十秒 ${url}` } }],
    }, h.cfg);
    assert.equal(uploads, 0, '入站触发的旧待发整条视频必须在 QQ 上传前被移除');
    assert.equal(fs.existsSync(pendingFile), false, '被裁剪意图取消的自动整条文件应清理');
    const ledger = JSON.parse(fs.readFileSync(path.join(h.temp, 'state', 'video-delivery.json'), 'utf8'));
    assert.equal(ledger.records.some((row) => row.variantId === 'clip-intent'), true, '来源意图需在账本中保留，等裁剪工具接手');
    assert.ok(st.unread.length > 0, '裁剪请求仍需投递给大肥鱼');
  }, {}, {
    fetch: async (_url, init) => {
      const body = JSON.parse(init?.body || '{}');
      if (body.message?.[0]?.type === 'video') uploads++;
      return { ok: true, status: 200, json: async () => ({ status: 'ok', retcode: 0, data: { message_id: 88 } }) };
    },
  });
});

await test('潜水时明确视频裁剪请求独立唤醒，并携带消息序号', async () => {
  const requests = [
    '发前十秒 https://www.bilibili.com/video/BV1wGsw6gE6Q',
    '发中间二十秒 https://x.com/user/status/1234567890123456789',
    '截取 20 到 35 秒 https://x.com/user/status/2345678901234567890',
  ];
  for (const text of requests) {
    await withBridge(async ({ h, st }) => {
      st.bootstrapSent = true;
      st.wakeConfig = {
        mode: 'diving', infinite: false,
        sleepUntil: new Date(Date.now() + 3600000).toISOString(),
        batchWindowMs: 60000,
        triggers: { anyMessage: false, atMention: false, nameMention: false, question: false, probability: 0 },
      };
      await h.handleIncoming('group', '456', {
        self_id: 10002, user_id: 123, group_id: 456, message_id: 98762,
        sender: { card: '爸爸', nickname: '爸爸' },
        message: [{ type: 'text', data: { text } }],
      }, h.cfg);
      assert.equal(st.pendingWakeReason, 'videoClip', text);
      assert.equal(st.pendingWakeTrigger.seq, st.lastUnreadSeq, '裁剪唤醒必须指向当前请求');
      assert.equal(st.pendingWakeInitialMs, 2000, '裁剪任务使用定向唤醒窗口');
      await new Promise((resolve) => setTimeout(resolve, 2100));
      assert.equal(st.lastWakeReason, `videoClip@seq${st.lastUnreadSeq}`, '真实唤醒保留裁剪请求序号');
    });
  }
});

await test('普通分享、无链接指令、停用工具和全局暂停不会强制裁剪唤醒', async () => {
  await withBridge(async ({ h, st }) => {
    st.bootstrapSent = true;
    st.wakeConfig = {
      mode: 'diving', infinite: false,
      sleepUntil: new Date(Date.now() + 3600000).toISOString(),
      triggers: { anyMessage: false, atMention: false, nameMention: false, question: false, probability: 0 },
    };
    const cases = [
      { text: '发前十秒' },
      { text: '发前十秒 https://example.invalid/video' },
      { text: '这个视频前十秒很好笑 https://x.com/user/status/1111111111111111111' },
      { text: '发前十秒 https://x.com/user/status/1111111111111111111', disabled: true },
      { text: '发前十秒 https://x.com/user/status/5678901234567890123', paused: true },
    ];
    for (const [index, item] of cases.entries()) {
      h.cfg.socialV2.tools.videoClip = !item.disabled;
      h.socialV2.paused = !!item.paused;
      await h.handleIncoming('group', '456', {
        self_id: 10002, user_id: 123, group_id: 456, message_id: 98770 + index,
        sender: { card: '爸爸', nickname: '爸爸' },
        message: [{ type: 'text', data: { text: item.text } }],
      }, h.cfg);
      assert.equal(st.pendingWakeReason ?? null, null, item.text);
    }
  }, {}, {
    // 普通分享会启动后台下载，模拟无媒体的推文，避免测试结束后继续拉起浏览器。
    getXMediaViaFx: async () => ({ kind: 'none', photos: [], videos: [] }),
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
      assert.equal(first.data.ok, item !== 'unknown', '只有已确认送达或明确回退成功才返回 ok=true');
      assert.equal(first.data.messageId, item === 'unknown' ? undefined : 99);
      const second = await send();
      assert.equal(second.data.sendStatus, first.data.sendStatus);
      assert.equal(second.data.ok, item !== 'unknown', '命中未确认旧记录也不能返回 ok=true');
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

await test('qq_video_clip 正常交付、共享去重、并发占用与失败回退', async () => {
  const url = 'https://www.bilibili.com/video/BV1wGsw6gE6Q';
  let sends = 0;
  let downloadCalls = 0;
  let expectedClipDuration = 10;
  let expectedSourceDuration = 30;
  let sourceDurationKnown = true;
  let mode = 'ok';
  let enteredDownload;
  const downloadStarted = new Promise((resolve) => { enteredDownload = resolve; });
  let finishDownload;
  const gate = new Promise((resolve) => { finishDownload = resolve; });
  await withBridge(async ({ h, st, request }) => {
    await startFixtureQqTurn(h, KEY);
    const sent = await request('/api/media/video-clip', { body: { key: KEY, token: st.agentToken, url, startSec: 0, seconds: 10 } });
    assert.equal(sent.status, 200, JSON.stringify(sent.data));
    assert.equal(sent.data.sendStatus, 'sent');
    assert.equal(sent.data.sent, true);
    assert.equal(sends, 1);
    assert.equal(downloadCalls, 1);
    const secondRange = await request('/api/media/video-clip', { body: { key: KEY, token: st.agentToken, url, startSec: 20, seconds: 5 } });
    assert.equal(secondRange.data.sendStatus, 'sent', JSON.stringify(secondRange.data));
    assert.equal(secondRange.data.duplicate, false, JSON.stringify(secondRange.data));
    assert.equal(sends, 2);
    const rewrappedOriginal = path.join(h.temp, 'rewrapped-original.mp4');
    fs.writeFileSync(rewrappedOriginal, Buffer.alloc(9000, 0x31));
    const originalDuplicate = await request('/api/images/send-file', { body: { key: KEY, path: rewrappedOriginal, sourceUrl: url } });
    assert.equal(originalDuplicate.data.duplicate, true, '改封装后的原视频仍按 sourceUrl 命中已发送片段来源');
    assert.equal(originalDuplicate.data.sendStatus, 'sent');
    assert.equal(sends, 2, '来源已占用时不能额外上传整条视频');
    const xGifUrl = 'https://video.twimg.com/tweet_video/HEWs1NWbYAEpozk.mp4';
    const xGifFile = path.join(h.temp, 'x-gif.mp4');
    fs.writeFileSync(xGifFile, Buffer.alloc(9000, 0x33));
    h.videoDelivery.remember(KEY, 'file:x-gif-source', [videoSourceId(xGifUrl)]);
    h.videoDelivery.finish(h.videoDelivery.claim(KEY, [videoSourceId(xGifUrl)], 'sending').record,
      { status: 'sent', format: 'gif', messageId: 901 }, 'gif');
    const xGifDuplicate = await request('/api/images/send-file', { body: { key: KEY, path: xGifFile, sourceUrl: xGifUrl } });
    assert.equal(xGifDuplicate.data.duplicate, true, 'X 动图直链来源可用于匹配此前 GIF 回传');
    assert.equal(xGifDuplicate.data.sendStatus, 'sent');
    assert.equal(sends, 2, 'X 动图已交付后不得再以 MP4 发送一次');
    const secondRangeAgain = await request('/api/media/video-clip', { body: { key: KEY, token: st.agentToken, url, startSec: 20, seconds: 5 } });
    assert.equal(secondRangeAgain.data.duplicate, true, '相同片段仍受去重保护');
    assert.equal(sends, 2);
    const duplicate = await request('/api/media/video-clip', { body: { key: KEY, token: st.agentToken, url, startSec: 0, seconds: 10 } });
    assert.equal(duplicate.data.duplicate, true);
    assert.equal(sends, 2);
    sourceDurationKnown = false;
    const shortTailUrl = 'https://www.bilibili.com/video/BV1shorttail';
    const shortTail = await request('/api/media/video-clip', { body: { key: KEY, token: st.agentToken, url: shortTailUrl, startSec: 28, seconds: 10 } });
    assert.equal(shortTail.data.sendStatus, 'sent', '靠近尾端的裁剪按实际可用时长生成变体');
    assert.equal(shortTail.data.startSec, 28);
    assert.equal(shortTail.data.seconds, 1.5);
    assert.equal(sends, 3);
    const shortTailAgain = await request('/api/media/video-clip', { body: { key: KEY, token: st.agentToken, url: shortTailUrl, startSec: 28, seconds: 10 } });
    assert.equal(shortTailAgain.data.duplicate, true, '实际尾段变体重复调用仍去重');
    assert.equal(sends, 3);
    sourceDurationKnown = true;
    const collidedUrl = 'https://www.bilibili.com/video/BV1sendingcollision';
    const held = h.videoDelivery.claim(KEY, [videoSourceId(collidedUrl)], 'sending').record;
    const collided = await request('/api/media/video-clip', { body: { key: KEY, token: st.agentToken, url: collidedUrl, startSec: 0, seconds: 10 } });
    assert.equal(collided.data.duplicate, true);
    assert.equal(collided.data.sendStatus, 'sending');
    const ledger = JSON.parse(fs.readFileSync(path.join(h.temp, 'state', 'video-delivery.json'), 'utf8'));
    assert.equal(ledger.records.some((row) => row.variantId && row.status === 'processing'), false,
      '发送点冲突时不得留下裁剪流程的孤立占位');
    h.videoDelivery.finish(held, { status: 'sent', format: 'video', messageId: 88 });
    assert.equal(h.startBiliVideoJob(KEY, url, 101), false, '已裁剪片段会阻止自动回传整条来源视频');
    assert.equal(downloadCalls, 3, '整条自动回传应在下载前被裁剪片段账本拦截');

    mode = 'unconfirmed';
    const uncertainUrl = 'https://www.bilibili.com/video/BV1uncertain000';
    const uncertain = await request('/api/media/video-clip', { body: { key: KEY, token: st.agentToken, url: uncertainUrl, startSec: 0, seconds: 10 } });
    assert.equal(uncertain.status, 200);
    assert.equal(uncertain.data.sendStatus, 'unconfirmed');
    assert.equal(uncertain.data.sent, false);
    const uncertainAgain = await request('/api/media/video-clip', { body: { key: KEY, token: st.agentToken, url: uncertainUrl, startSec: 0, seconds: 10 } });
    assert.equal(uncertainAgain.data.duplicate, true);
    assert.equal(uncertainAgain.data.sendStatus, 'unconfirmed');
    assert.equal(sends, 4);
    const uncertainDifferentRange = await request('/api/media/video-clip', { body: { key: KEY, token: st.agentToken, url: uncertainUrl, startSec: 20, seconds: 5 } });
    assert.equal(uncertainDifferentRange.data.duplicate, true, '同一来源回执未确认时，不同裁剪区间也需先核对');
    assert.equal(uncertainDifferentRange.data.sendStatus, 'unconfirmed');
    assert.equal(sends, 4);

    mode = 'processing';
    const concurrentUrl = 'https://www.bilibili.com/video/BV1concurrent00';
    const firstPending = request('/api/media/video-clip', { body: { key: KEY, token: st.agentToken, url: concurrentUrl, startSec: 0, seconds: 10 } });
    await downloadStarted;
    const duplicatePending = await request('/api/media/video-clip', { body: { key: KEY, token: st.agentToken, url: concurrentUrl, startSec: 0, seconds: 10 } });
    assert.equal(duplicatePending.data.duplicate, true);
    assert.equal(duplicatePending.data.sendStatus, 'processing');
    finishDownload();
    const firstResult = await firstPending;
    assert.equal(firstResult.data.sendStatus, 'sent');
    assert.equal(sends, 5);

    mode = 'fail';
    const failUrl = 'https://www.bilibili.com/video/BV1failure0000';
    const failed = await request('/api/media/video-clip', { body: { key: KEY, token: st.agentToken, url: failUrl, startSec: 0, seconds: 10 } });
    assert.equal(failed.data.sendStatus, 'failed');
    assert.match(failed.data.error, /未回退为整条视频/);
    assert.equal(sends, 5, '失败不得回退整条视频或发送替代预览');

    const badToken = await request('/api/media/video-clip', { token: 'wrong-token', body: { key: KEY, token: st.agentToken, url, startSec: 0, seconds: 10 } });
    assert.equal(badToken.status, 403, 'header/body token 冲突必须拒绝');
  }, {}, {
    downloadBiliVideo: async (_url, { dir, section }) => {
      downloadCalls += 1;
      expectedSourceDuration = 30;
      if (mode === 'processing') {
        enteredDownload();
        await gate;
      }
      if (mode === 'fail') return { ok: false, error: 'yt-dlp 截取下载失败，未回退为整条视频' };
      const file = path.join(dir, 'audit-video-clip-' + downloadCalls + '.mp4');
      fs.writeFileSync(file, Buffer.alloc(9000, 0x44));
      if (!sourceDurationKnown && section.startSec >= 28) expectedSourceDuration = 30;
      expectedClipDuration = Math.min(section.seconds, expectedSourceDuration - section.startSec);
      return { ok: true, file, bytes: 9000, title: 'fixture clip', sourceDurationSec: sourceDurationKnown ? expectedSourceDuration : 0, durationSec: section.seconds, sourceUrl: _url };
    },
    downloadWithYtDlp: async (_url, { dir, section }) => {
      const file = path.join(dir, 'audit-generic-' + downloadCalls + '.mp4');
      fs.writeFileSync(file, Buffer.alloc(9000, 0x44));
      return { ok: true, file, bytes: 9000, title: 'fixture', sourceDurationSec: 30, durationSec: section.seconds, sourceUrl: _url };
    },
    sanitizeVideoUrl: (value) => value,
    ytdlpPlatform: () => 'bilibili',
    validateFetchUrl: async () => {},
    resolveCookiesFileFor: async () => ({ file: '' }),
    clipVideo: async (_source, { output, seconds }) => {
      const unique = String(Date.now()) + Math.random().toString(36).slice(2);
      fs.writeFileSync(output, Buffer.from(unique.repeat(Math.ceil(9000 / unique.length)).slice(0, 9000)));
      return { ok: true, file: output, bytes: 9000, seconds };
    },
    resolveFfmpegDir: () => 'fixture-ffmpeg',
    hasAudioStream: () => true,
    spawnSync: (command, args = []) => {
      if (/ffprobe(?:\.exe)?$/i.test(String(command)) && args.includes('format=duration')) {
        return { status: 0, stdout: sourceDurationKnown ? String(expectedClipDuration) + '\n' : '1.5\n' };
      }
      if (/ffprobe(?:\.exe)?$/i.test(String(command)) && args.includes('stream=width,height:format=duration')) {
        return { status: 0, stdout: `width=640\nheight=360\nduration=${expectedClipDuration}\n` };
      }
      return { status: 0, stdout: '' };
    },
    fetch: async (_url, init) => {
      const body = JSON.parse(init?.body || '{}');
      if (body.message?.[0]?.type === 'video') {
        sends += 1;
        if (mode === 'unconfirmed') {
          return { ok: true, status: 200, json: async () => ({ status: 'async', retcode: 1, data: { message_id: sends } }) };
        }
      }
      return { ok: true, status: 200, json: async () => ({ status: 'ok', retcode: 0, data: { message_id: sends } }) };
    },
  }, 'reserved2', { 'state/cookies/bilibili.txt': 'fixture cookies' });

  await withBridge(async ({ h, st, request }) => {
    await startFixtureQqTurn(h, KEY);
    const off = await request('/api/media/video-clip', { body: { key: KEY, token: st.agentToken, url } });
    assert.equal(off.status, 403, 'qq_video_clip 开关关闭后端点必须拒绝');
  }, { tools: { videoClip: false } });
});

await test('qq_video_clip 遵守会话来源限制，不能从 DSH 主动插话到 QQ', async () => {
  let downloads = 0;
  await withBridge(async ({ h, st, request }) => {
    await h.ensureSession(KEY);
    const blocked = await request('/api/media/video-clip', {
      body: { key: KEY, token: st.agentToken, url: 'https://www.bilibili.com/video/BV1origin000001', startSec: 0, seconds: 10 },
    });
    assert.equal(blocked.status, 403);
    assert.match(blocked.data.error, /当前轮次未确认来自 QQ/);
    assert.equal(downloads, 0, '来源校验必须发生在外网解析和下载之前');
  }, {}, {
    downloadBiliVideo: async () => { downloads++; return { ok: false }; },
    sanitizeVideoUrl: (value) => value,
    ytdlpPlatform: () => 'bilibili',
    validateFetchUrl: async () => {},
    resolveCookiesFileFor: async () => ({ file: '' }),
  });
});

await test('重启恢复旧 B 站待发项后仍要求音轨确认', async () => {
  let uploads = 0;
  class Gateway {
    async sendGroupMessage(_id, message) { return { message_id: 700, message }; }
  }
  await withBridge(async ({ h }) => {
    await startFixtureQqTurn(h, KEY);
    const videoFile = path.join(h.temp, 'legacy-bili.mp4');
    fs.writeFileSync(videoFile, Buffer.alloc(9000));
    fs.writeFileSync(path.join(h.temp, 'state', 'pending-video.json'), JSON.stringify({ version: 1, items: [{
      key: KEY,
      file: videoFile,
      title: 'legacy fixture',
      at: Date.now(),
      ids: ['bili:BVlegacy:1'],
    }] }));
    h.flushReadyVideosV2(KEY);
    for (let attempt = 0; attempt < 80 && uploads === 0; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(uploads, 0, '缺少音轨确认能力时不触发发送');
    assert.equal(fs.existsSync(videoFile), true, '校验失败保留待发文件供人工处理');
  }, {}, {
    SnowLumaWebSocketClient: Gateway,
    hasAudioStream: () => null,
    resolveFfmpegDir: () => '',
    fetch: async (_url, init) => {
      if (JSON.parse(init?.body || '{}').message?.[0]?.type === 'video') uploads++;
      return { ok: true, status: 200, json: async () => ({ status: 'ok', retcode: 0, data: { message_id: 1 } }) };
    },
    makeVideoThumb: async () => '',
  });
});

await test('B站发送前音轨缺失时拦截视频段', async () => {
  let uploads = 0;
  await withBridge(async ({ h }) => {
    await startFixtureQqTurn(h, KEY);
    assert.equal(h.startBiliVideoJob(KEY, 'https://www.bilibili.com/video/BVsilent1234', 102), true);
    for (let attempt = 0; attempt < 80 && !h.calls.sent.some((row) => typeof row.text === 'string' && /视频和预览都没发出去/.test(row.text)); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(uploads, 0, '无音轨视频从未交给 OneBot 上传');
    const bridgeLog = fs.readFileSync(path.join(h.temp, 'state', 'bridge.log'), 'utf8');
    assert.match(bridgeLog, /B 站视频没有音轨/);
  }, { biliVideo: { introNote: false } }, {
    downloadBiliVideo: async (_url, { dir }) => {
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, 'silent-bili.mp4');
      fs.writeFileSync(file, Buffer.alloc(9000));
      return { ok: true, file, bytes: 9000 };
    },
    hasAudioStream: () => false,
    resolveFfmpegDir: () => '',
    cleanupBiliCache: () => {},
    appendActivity: () => {},
    fetch: async (_url, init) => {
      if (JSON.parse(init?.body || '{}').message?.[0]?.type === 'video') uploads++;
      return { ok: true, status: 200, json: async () => ({ status: 'ok', retcode: 0, data: { message_id: 1 } }) };
    },
    makeVideoThumb: async () => '',
  });

});

await test('直接发送 B站缓存文件时按缓存命名识别并校验音轨', async () => {
  let uploads = 0;
  await withBridge(async ({ h, request }) => {
    await startFixtureQqTurn(h, KEY);
    const biliDir = path.join(h.temp, 'state', 'bili');
    fs.mkdirSync(biliDir, { recursive: true });
    const file = path.join(biliDir, 'BV1234567890.local.mp4');
    fs.writeFileSync(file, Buffer.alloc(9000));
    const result = await request('/api/images/send-file', { body: { key: KEY, path: file } });
    const bridgeLog = fs.readFileSync(path.join(h.temp, 'state', 'bridge.log'), 'utf8');
    assert.equal(result.status, 502, JSON.stringify({ data: result.data, bridgeLog }));
    assert.match(bridgeLog, /发送前拦截：B 站视频没有音轨/);
    assert.equal(uploads, 0, '缓存文件在音轨校验前没有发送');
  }, {}, {
    hasAudioStream: () => false,
    resolveFfmpegDir: () => '',
    fetch: async (_url, init) => {
      if (JSON.parse(init?.body || '{}').message?.[0]?.type === 'video') uploads++;
      return { ok: true, status: 200, json: async () => ({ status: 'ok', retcode: 0, data: { message_id: 1 } }) };
    },
    makeVideoThumb: async () => '',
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
    ],
    draws: [
      { channel: 'local', failures: {}, meanMs: null, needsReview: 0, ok: 0, p95Ms: null, timed: 0, total: 0 },
      { channel: 'cloud', failures: {}, meanMs: null, needsReview: 0, ok: 0, p95Ms: null, timed: 0, total: 0 }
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
