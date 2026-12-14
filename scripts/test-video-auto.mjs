// 只接模拟 QQ 和模拟下载器。测试启动恢复时不投递唤醒消息。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { bridgeHarness } from './audit-bridge-harness.mjs';
import { sanitizeVideoUrl } from '../src/bili-video.js';
import { extractMultiPlatformVideoUrls } from '../src/video-link-batch.js';
import { videoSourceId } from '../src/video-delivery.js';
import { resolveAllowedVideoPath } from '../src/video-clip.js';

const key = 'group:456';
const bili = 'https://bili2233.cn/Test123';
const x = 'https://x.com/fixture/status/1234567890/video/2';
const dy = 'https://www.douyin.com/video/900000000000000001';
const firstPart = 'https://www.bilibili.com/video/BV1GJ411x7h7?p=2';
const secondPart = 'https://www.bilibili.com/video/BV1wGsw6gE6Q?p=3';
function incomingText(bridge, text) {
  return bridge.handleIncoming('group', '456', { user_id: 123, self_id: 10002, group_id: 456, message_id: 234,
    sender: { card: '测试' }, message: [{ type: 'text', data: { text } }] }, bridge.cfg);
}

for (const suffix of ['截取前10秒', '，请截前10秒', ' 截取前10秒', '截取前 10 秒']) {
  test('06 群聊保留分 P 且不回传整条 ' + suffix, async context => {
    const { h: bridge, requests, videos } = await fixture(context);
    const text = firstPart + suffix;
    assert.deepEqual([...bridge.videoDirectives(text, []).clips], [firstPart]);
    await incomingText(bridge, text);
    await sleep(60);
    assert.deepEqual(requests, []);
    assert.deepEqual(videos, []);
  });
}

for (const separator of ['', ',', '，']) {
  test('R25 别发视频' + separator + '只发GIF，原片不得发出', async context => {
    const { h, requests, videos, gifs, idle } = await fixture(context);
    await incomingText(h, firstPart + ' 别发视频' + separator + '只发GIF');
    await until(() => requests.length > 0 && idle());
    assert.deepEqual(requests, [firstPart]);
    assert.deepEqual({ videos: videos.length, gifs: gifs.length }, { videos: 0, gifs: 1 });
  });
}

test('别发完整版只否定原片，仍按截取前十秒处理', async context => {
  const { h, requests, videos } = await fixture(context);
  const text = firstPart + ' 截取前10秒别发完整版';
  await incomingText(h, text);
  await sleep(60);
  assert.deepEqual({ clips: [...h.videoDirectives(text, []).clips], requests, sent: videos.length },
    { clips: [firstPart], requests: [], sent: 0 });
});

for (const [label, spec, expected] of [
  ['中间片段', { position: 'middle', seconds: 10 }, [25, 10]],
  ['不足时长的尾段', { startSec: 58, seconds: 10 }, [58, 2]],
]) {
  test('重复裁剪只发送一次，回执保留实际区间 ' + label, async context => {
    const cuts = [];
    const { h, videos } = await fixture(context, { globals: {
      // Windows 沙箱允许访问夹具本身，但逐级 lstat 可能无法读取 AppData。
      resolveAllowedVideoPath: (file, roots) => resolveAllowedVideoPath(file, roots, { realpath: fs.realpathSync.native }),
      clipVideo: async (_input, { output, startSec, seconds }) => {
        cuts.push([startSec, seconds]);
        fs.writeFileSync(output, movie);
        return { ok: true, file: output };
      },
    } });
    const source = path.join(h.temp, 'fixture-clip.mp4');
    fs.writeFileSync(source, Buffer.concat([movie, Buffer.from('original')]));
    h.setVideoProbe(file => ({ duration: path.basename(file) === 'fixture-clip.mp4' ? 60 : expected[1] }));
    const request = async () => {
      let result;
      await h.handleVideoClipRequest({ key, path: source, ...spec }, data => { result = data; });
      assert.equal(result?.sendStatus, 'sent', JSON.stringify(result));
      return result;
    };
    const first = await request();
    assert.equal(first.duplicate, false);
    assert.deepEqual([first.startSec, first.seconds], expected);
    const second = await request();
    assert.equal(second.duplicate, true);
    assert.equal(videos.length, 1);
    assert.deepEqual(cuts, [expected]);
    assert.deepEqual([second.startSec, second.seconds], expected);
  });
}

test('06 / 11 末尾斜线、中文查询值、前置指令和混合平台分开判断', async context => {
  const { h: bridge } = await fixture(context);
  const slash = firstPart.split('?')[0] + '/';
  assert.deepEqual([...bridge.videoDirectives(slash + '截取前10秒', []).clips], [slash]);
  assert.deepEqual([...bridge.videoDirectives(slash + '发GIF', []).gifs], [slash]);
  assert.deepEqual([...bridge.videoDirectives('发视频 ' + firstPart + ' 发GIF ' + x, []).gifs], [x]);
  const mixed = bridge.videoDirectives(firstPart + '截取前10秒，' + x + '发GIF', []);
  assert.deepEqual([...mixed.gifs], [x]);
  assert.deepEqual([...mixed.clips], [firstPart]);
  for (const query of ['这条图集很不错', '你好世界', '中文图集', '发GIF']) {
    assert.equal(new URL(sanitizeVideoUrl(firstPart + '&q=' + query)).searchParams.get('q'), query);
  }
});

test('10 中文标点隔开的 B 站和 X 链接保留顺序与位次', async context => {
  const { h: bridge, requests, videos, idle } = await fixture(context);
  await incomingText(bridge, firstPart + '，' + secondPart);
  await until(() => videos.length === 2 && idle());
  assert.deepEqual(requests, [firstPart, secondPart]);
  const other = x.replace('/video/2', '/video/3');
  for (const delimiter of ['，', '。', '、', '；', ',']) {
    assert.deepEqual(extractMultiPlatformVideoUrls(x + delimiter + other, [], sanitizeVideoUrl), [x, other]);
  }
});

test('英文逗号紧邻两个完整链接时分别下载，保留各自的分 P', async context => {
  const { h, requests, videos, idle } = await fixture(context);
  await incomingText(h, firstPart + ',' + secondPart);
  await until(() => requests.length > 0 && idle());
  assert.deepEqual(requests, [firstPart, secondPart]);
  assert.equal(videos.length, 2);
});

for (const [suffix, downloads, gifCount] of [
  ['发GIF', [firstPart, secondPart], 1],
  ['截取前10秒', [firstPart], 0],
]) {
  test('第一条前置发视频，第二条仍执行后置指令 ' + suffix, async context => {
    const { h, requests, videos, gifs, idle } = await fixture(context);
    await incomingText(h, '发视频 ' + firstPart + '，' + secondPart + suffix);
    await until(() => requests.length > 0 && idle());
    assert.deepEqual(requests, downloads);
    assert.equal(gifs.length, gifCount);
    if (gifCount) assert.equal(path.basename(gifs[0]), 'fixture-2.mp4');
    assert.equal(videos.length, 1);
  });
}

for (const [command, expectedGif, expectedDownloads] of [
  ['发GIF', 1, [firstPart, secondPart]], ['截取前10秒', 0, [secondPart]], [' 能不能发GIF？', 0, [firstPart, secondPart]],
]) {
  test('11 同一消息分别指定格式，不串到第二条 ' + command, async context => {
    const { h: bridge, requests, videos, gifs, idle } = await fixture(context);
    await incomingText(bridge, firstPart + command + ' ' + secondPart + '发视频');
    await until(() => videos.length + gifs.length === expectedDownloads.length && idle());
    assert.deepEqual(requests, expectedDownloads);
    assert.equal(gifs.length, expectedGif);
    assert.equal(videos.length, expectedDownloads.length - expectedGif);
  });
}
const movie = Buffer.alloc(9000, 7);
movie.write('ftypisom', 4);
async function until(predicate) {
  for (let i = 0; i < 200; i++) {
    if (predicate()) return;
    await sleep(10);
  }
  assert.fail('等待视频任务状态变化超时');
}
async function fixture(t, { pending, records = [], globals = {} } = {}) {
  const requests = [], videos = [], gifs = [];
  const h = await bridgeHarness({
    config: { sendDelayMs: 0, socialV2: { qqPacing: { enabled: false }, biliVideo: { enabled: true, introNote: false } } },
    files: {
      'state/video-delivery.json': { records },
      ...(pending ? { 'state/pending-video.json': { version: 3, ...pending } } : {}),
    },
    globals: {
      makeVideoThumb: async () => '',
      cleanupBiliCache: () => {},
      hasAudioStream: () => true,
      downloadBiliVideo: async (url, opts) => {
        requests.push(url);
        fs.mkdirSync(opts.dir, { recursive: true });
        const file = path.join(opts.dir, 'fixture-' + requests.length + '.mp4');
        fs.writeFileSync(file, Buffer.alloc(9000, requests.length));
        return { ok: true, file, bytes: 9000, sourceUrl: url };
      },
      getXMediaViaFx: async (url) => {
        requests.push(url);
        return { kind: 'video', videos: [{ url: 'https://video.twimg.com/ext_tw_video/12/a.mp4' }] };
      },
      safeFetchRawBuffer: async () => ({ buffer: movie }),
      downloadDouyinVideo: async (url) => {
        requests.push(url);
        return { ok: true, buffer: movie, bytes: movie.length, sourceUrl: dy };
      },
      videoToGif: async (file) => {
        gifs.push(file);
        fs.writeFileSync(file + '.gif', Buffer.from('47494638396101000100800000000000ffffff21f90401000000002c00000000010001000002024401003b', 'hex'));
        return { ok: true, file: file + '.gif' };
      },
      fetch: async (url, init) => {
        if (init?.method === 'HEAD') return { ok: true, headers: { get: () => '9000' } };
        const data = JSON.parse(init?.body || '{}');
        if (data.message?.[0]?.type === 'video') videos.push(data);
        return { ok: true, status: 200, json: async () => ({ status: 'ok', retcode: 0, data: { message_id: 88 } }) };
      },
      ...globals,
    },
  });
  t.after(() => h.close());
  h.bot.sendGroupMessage = async (id, message) => {
    h.calls.sent.push({ id, message });
    return { message_id: 100 + h.calls.sent.length };
  };
  h.setMode('reserved2');
  h.setSelfIdentity('fixture', '10002');
  h.snowlumaHealth.connected = true;
  h.snowlumaHealth.accountOnline = true;
  const st = h.getSocialV2State(key);
  st.bootstrapSent = true;
  st.wakeConfig = { mode: 'diving', infinite: true, triggers: { probability: 0 } };
  const disk = () => JSON.parse(fs.readFileSync(path.join(h.temp, 'state/pending-video.json'), 'utf8'));
  const idle = () => ['items', 'links', 'active'].every(name => !disk()[name]?.length);
  return { h, st, requests, videos, gifs, disk, idle };
}
function job(url, extra = {}) {
  return { key, url, lane: url === bili ? 'bili' : 'dyx', at: Date.now() - 1000, ids: [videoSourceId(url)], ...extra };
}
for (const [name, url] of [['B站小程序', bili], ['抖音', dy], ['X 指定位次', x]]) {
  test(name + ' 潜水时单次入站即发，重复入站不再发', async t => {
    const { h, st, videos, requests, idle } = await fixture(t);
    const message = url === bili
      ? [{ type: 'json', data: { data: JSON.stringify({ meta: { detail_1: { icon: 'https://example.org/i.jpg', qqdocurl: url } } }) } }]
      : [{ type: 'text', data: { text: url } }];
    const incoming = message_id => h.handleIncoming('group', '456', { message_id, message,
      user_id: 123, self_id: 10002, group_id: 456, sender: { card: '测试' } }, h.cfg);
    await incoming(555);
    await until(() => videos.length && idle());
    assert.equal(videos[0].group_id, 456);
    assert.equal(st.wakeConfig.infinite, true);
    assert.equal(h.calls.prompts.length, 0);
    await incoming(556);
    assert.deepEqual(requests, [url]);
    assert.equal(videos.length, 1);
  });
}
for (const section of ['links', 'active']) {
  test(section + ' 重启后 MP4 已送达，明确要求的 GIF 继续且只发送一次', async t => {
    const { h, gifs, videos, idle } = await fixture(t, {
      pending: { [section]: [job(bili, { asGif: true })] },
      records: [{ ...job(bili), status: 'sent', format: 'video', at: Date.now() - 2000 }],
    });
    h.resumeVideoWorkV2();
    h.resumeVideoWorkV2();
    await until(() => gifs.length && idle());
    assert.equal(gifs.length, 1);
    assert.equal(h.calls.sent.filter(row => row.message?.[0]?.type === 'image').length, 1);
    assert.equal(videos.length, 0);
    assert.equal(h.videoDelivery.lookup(key, [videoSourceId(bili)], null, { format: 'gif' })?.status, 'sent');
  });
}
test('GIF 没有 QQ 回执时不换视频、不重发', async t => {
  const { h, videos, gifs, idle } = await fixture(t);
  let images = 0;
  h.bot.sendGroupMessage = async (_id, message) => {
    if (message?.[0]?.type === 'image') images++;
    return null;
  };
  h.startBiliVideoJob(key, bili, 123, { asGif: true });
  await until(() => gifs.length && idle());
  assert.equal(h.videoDelivery.lookup(key, [videoSourceId(bili)])?.status, 'unconfirmed');
  assert.equal(h.startBiliVideoJob(key, bili, 123, { asGif: true }), false);
  assert.equal(h.startBiliVideoJob(key, bili, 123), false);
  assert.equal(images, 1);
  assert.equal(videos.length, 0);
});

test('正在发送、未确认、过期、错平台和已发相同 GIF 均不恢复', async t => {
  const { h, requests, idle } = await fixture(t, {
    pending: { active: [job(x, { status: 'sending' }), job(dy, { asGif: true }), job(bili, { asGif: true })],
      links: [job(x, { at: Date.now() - 3600000 }), job(x, { lane: 'bili' })] },
    records: [{ ...job(dy), status: 'unconfirmed', format: 'video' }, { ...job(bili), status: 'sent', format: 'gif' }],
  });
  h.resumeVideoWorkV2();
  await sleep(100);
  assert.deepEqual(requests, []);
  assert.equal(idle(), true);
});
test('重启后 X 下载先于排队链接续跑，保留原位次，上一条不会重放', async t => {
  const next = x.replace('/2', '/3');
  const { h, requests, idle } = await fixture(t, { pending: { active: [job(x)], links: [job(x), job(next)] } });
  h.resumeVideoWorkV2();
  await until(() => requests.length === 2 && idle());
  assert.deepEqual(requests, [x, next]);
});
test('重启恢复的任务先于同一发送者刚提交的链接使用额度', async t => {
  const { h, requests, disk } = await fixture(t, { pending: { active: [job(bili, { senderId: 123 })] } });
  h.cfg.socialV2.biliVideo.senderMaxPer10min = 1;
  h.resumeVideoWorkV2();
  h.startBiliVideoJob(key, bili + 'b', 123);
  await until(() => requests.length && !disk().active.length);
  assert.deepEqual(requests, [bili]);
  assert.deepEqual(disk().links.map(row => row.url), [bili + 'b']);
});

test('短链解析后命中已投递分 P，归还额度给下一条', async t => {
  const calls = [];
  const { h, videos, idle } = await fixture(t, {
    records: [{ key, ids: [videoSourceId(firstPart)], at: Date.now(), status: 'sent', format: 'video' }],
    globals: {
      downloadBiliVideo: async (url, { dir }) => {
        calls.push(url);
        fs.mkdirSync(dir, { recursive: true });
        const file = path.join(dir, 'resolved-' + calls.length + '.mp4');
        fs.writeFileSync(file, movie);
        return { ok: true, file, bytes: movie.length, sourceUrl: url === bili ? firstPart : secondPart };
      },
    },
  });
  h.cfg.socialV2.biliVideo.senderMaxPer10min = 1;
  h.startBiliVideoJob(key, bili, 123);
  h.startBiliVideoJob(key, bili + 'b', 123);
  // 下载完成时成品仍可能在等待 QQ 回执。
  await until(idle);
  assert.deepEqual(calls, [bili, bili + 'b']);
  assert.equal(videos.length, 1);
  assert.ok(idle());
});

test('全局暂停和禁用时不出站，恢复后无需新消息即可发送旧成品', async t => {
  const { h, videos, idle } = await fixture(t);
  const file = path.join(h.temp, 'ready.mp4');
  fs.writeFileSync(file, movie);
  fs.writeFileSync(path.join(h.temp, 'state/pending-video.json'), JSON.stringify({ items: [{ ...job(bili), file }] }));
  h.socialV2.paused = true;
  h.resumeVideoWorkV2();
  h.socialV2.paused = false;
  h.cfg.socialV2.biliVideo.enabled = false;
  h.resumeVideoWorkV2();
  await sleep(40);
  assert.equal(videos.length, 0);
  assert.equal(idle(), false);
  h.cfg.socialV2.biliVideo.enabled = true;
  h.resumeVideoWorkV2();
  await until(() => videos.length && idle());
  assert.equal(videos.length, 1);
});

test('TikTok 用户名中的 @ 与 QQ 提及分开，抖音分享页与作品页去重', () => {
  const tiktok = 'https://www.tiktok.com/@fixture.name/video/7812345678123456789';
  assert.deepEqual(extractMultiPlatformVideoUrls(tiktok + '@群友', [], sanitizeVideoUrl), [tiktok]);
  assert.equal(videoSourceId('https://www.iesdouyin.com/share/video/900000000000000001/'), videoSourceId(dy));
  assert.equal(videoSourceId('https://www.douyin.com/?modal_id=900000000000000001'), videoSourceId(dy));
});

test('一个人限频不阻塞其他群员的已排队任务', async t => {
  const { h, requests, videos, disk } = await fixture(t);
  h.cfg.socialV2.biliVideo.senderMaxPer10min = 1;
  h.startBiliVideoJob(key, bili, 123);
  h.startBiliVideoJob(key, bili + 'a', 123);
  h.startBiliVideoJob(key, bili + 'b', 456);
  await until(() => videos.length === 2 && !disk().items.length);
  assert.deepEqual(requests, [bili, bili + 'b']);
  assert.deepEqual(disk().links.map(v => v.url), [bili + 'a']);
});

test('队列满时保留先排好的 8 条，拒绝新链接', async t => {
  const { h, disk, videos, idle } = await fixture(t);
  h.cfg.socialV2.biliVideo.senderMaxPer10min = 20;
  const urls = Array.from({ length: 10 }, (_, i) => bili + i);
  for (const url of urls) h.startBiliVideoJob(key, url, 123);
  assert.deepEqual(disk().links.map(v => v.url), urls.slice(1, 9));
  await until(() => videos.length === 9 && idle());
});

test('同一小程序在群聊和私聊各回传一次，卡片标题不触发转 GIF', async t => {
  const { h, videos, gifs, idle } = await fixture(t);
  const message = [{ type: 'json', data: { data: JSON.stringify({
    prompt: '转GIF', meta: { detail_1: { qqdocurl: bili } }
  }) } }];
  await h.handleIncoming('private', '123', { message, message_id: 101, user_id: 123, self_id: 10002, sender: {} }, h.cfg);
  await h.handleIncoming('group', '456', { message, message_id: 102, group_id: 456, user_id: 123, self_id: 10002, sender: {} }, h.cfg);
  await until(() => videos.length === 2 && idle());
  assert.equal(videos.filter(row => row.user_id === 123).length, 1);
  assert.equal(videos.filter(row => row.group_id === 456).length, 1);
  assert.equal(gifs.length, 0);
});

test('下载失败不扣下一条的额度，错误中的本机路径不进 QQ', async t => {
  let calls = 0;
  const { h, videos, idle } = await fixture(t, { globals: {
    downloadBiliVideo: async (url, opts) => {
      if (++calls === 1) return { ok: false, stage: 'probe', error: 'fixture-local-file.txt' };
      fs.mkdirSync(opts.dir, { recursive: true });
      const file = path.join(opts.dir, 'retry.mp4');
      fs.writeFileSync(file, movie);
      return { ok: true, sourceUrl: url, file, bytes: movie.length };
    },
  } });
  h.cfg.socialV2.biliVideo.senderMaxPer10min = 1;
  h.startBiliVideoJob(key, bili, 123);
  h.startBiliVideoJob(key, bili + 'b', 123);
  await until(() => videos.length === 1 && idle());
  assert.equal(calls, 2);
  assert.doesNotMatch(JSON.stringify(h.calls.sent), /fixture-local-file/);
});

test('两通道同时完成时串行交给 QQ，回执前保留待发文件', async t => {
  const posted = [];
  const statesAtSubmit = [];
  let release;
  const wait = new Promise(resolve => { release = resolve; });
  const { h, disk, idle } = await fixture(t, { globals: {
    fetch: async (url, init) => {
      if (init.method === 'HEAD') return { ok: true, headers: { get: () => '9000' } };
      const file = JSON.parse(init.body).message[0].data.file;
      posted.push(file);
      statesAtSubmit.push(disk().items.find(row => row.file === file)?.status);
      await wait;
      return { ok: true, json: async () => ({ status: 'ok', retcode: 0, data: { message_id: 999 } }) };
    }
  } });
  h.startBiliVideoJob(key, bili, 123);
  h.startDyxVideoJob(key, dy, 123);
  await until(() => posted.length && disk().items.length === 2);
  assert.equal(posted.length, 1);
  assert.equal(disk().items.filter(row => row.status === 'sending').length, 1);
  release();
  await until(() => idle());
  assert.equal(new Set(posted).size, 2);
  assert.deepEqual(statesAtSubmit, ['sending', 'sending']);
});

for (const action of ['暂停', '裁剪']) {
  test('转码期间收到' + action + '时不把未提交的文件视为已投递', async t => {
    let release;
    const wait = new Promise(resolve => { release = resolve; });
    let preparing = false;
    const { h, disk, videos, idle } = await fixture(t, { globals: {
      makeVideoThumb: async () => { preparing = true; await wait; return ''; },
    } });
    h.startBiliVideoJob(key, bili, 123);
    await until(() => preparing);
    assert.notEqual(disk().items[0].status, 'sending');
    assert.equal(h.videoDelivery.lookup(key, [videoSourceId(bili)]).status, 'processing');
    if (action === '暂停') h.socialV2.paused = true;
    else h.noteClipIntent(key, [bili]);
    release();
    await h.flushBiliPendingV2(key);
    assert.equal(videos.length, 0);
    if (action === '暂停') {
      assert.equal(disk().items.length, 1);
      h.socialV2.paused = false;
      h.resumeVideoWorkV2();
      await until(() => videos.length === 1 && idle());
    } else assert.equal(idle(), true);
  });
}
