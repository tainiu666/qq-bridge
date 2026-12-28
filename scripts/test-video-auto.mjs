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
  test((separator ? 'R25' : 'R22') + ' 别发视频' + separator + '只发GIF，原片不得发出', async context => {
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
    if (gifCount) assert.match(path.basename(gifs[0]), /^bili_\d{8}-\d{6}_\d{2,}_[0-9A-Za-z_-]+\.mp4$/);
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
async function until(predicate, attempts = 200) {
  for (let i = 0; i < attempts; i++) {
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
      downloadWithYtDlp: async () => ({ ok: false, stage: 'probe', error: 'fixture-no-ytdlp' }),
      fetchVideoViaEgo: async () => ({ ok: false, error: 'fixture-no-ego' }),
      probeVideoMetaV2: async () => ({ duration: 5 }),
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
test('网关上传后未返回群消息回执，明确提示去重时长，重贴、换 GIF 或重启都不会补发', async t => {
  let attempts = 0, historyReads = 0;
  const { h, requests, gifs, idle } = await fixture(t, { globals: {
    fetch: async (_url, init) => {
      if (String(_url).endsWith('/get_group_msg_history')) {
        historyReads++;
        return { ok: true, status: 200, json: async () => ({
          status: 'ok', retcode: 0, data: { messages: [] }
        }) };
      }
      const { message } = JSON.parse(init.body);
      assert.equal(message[0].type, 'video');
      attempts++;
      return { ok: true, status: 200, json: async () => ({
        status: 'failed', retcode: 100,
        wording: 'group message delivery was not confirmed: QQ returned no message receipt; check the conversation before retrying'
      }) };
    }
  } });
  const submit = (message_id, text) => h.handleIncoming('group', '456', {
    message_id, user_id: 123, self_id: 10002, group_id: 456,
    sender: { card: '测试' }, message: [{ type: 'text', data: { text } }]
  }, h.cfg);
  await submit(801, bili);
  await until(() => attempts && idle());
  assert.equal(historyReads, 0, '空回执默认不查群历史也不自动补发');
  const ids = [videoSourceId(bili)];
  assert.equal(h.videoDelivery.lookup(key, ids)?.status, 'unconfirmed');
  await submit(802, bili);
  await submit(803, bili + ' 发GIF');
  await h.flushReadyVideosV2(key);
  assert.deepEqual(requests, [bili]);
  assert.equal(attempts, 1);
  assert.equal(gifs.length, 0);
  const { records } = JSON.parse(fs.readFileSync(path.join(h.temp, 'state/video-delivery.json'), 'utf8'));
  const restored = await fixture(t, { records, pending: { active: [job(bili)] } });
  await restored.h.resumeVideoWorkV2();
  assert.equal(restored.h.videoDelivery.lookup(key, ids)?.status, 'unconfirmed');
  assert.equal(restored.h.startBiliVideoJob(key, bili, 123), false);
  assert.equal(restored.requests.length, 0);
  assert.equal(h.calls.sent.length, 2, '未确认提示 + 重贴链接被去重时的明确提示');
  assert.match(h.calls.sent[0].message, /QQ 没给视频回执.*先核对群消息.*不会自动重发/);
  assert.match(h.calls.sent[0].message, /10 分钟内重贴同一链接会被跳过.*确认没收到.*过后再发/);
  assert.match(h.calls.sent[1].message, /回执还没确认.*先核对记录.*不会自动重发/);
});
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

test('恢复成品时，同一排队编号的回执只影响原会话', async t => {
  const ids = ['queued-video:shared-fixture', videoSourceId(bili)];
  const at = Date.now() - 11 * 60000;
  const { h, disk, videos } = await fixture(t, {
    records: [{ key: 'group:789', ids, at, status: 'unconfirmed' }],
  });
  const items = [key, 'group:789', 'private:789'].map((scope, index) => {
    const file = path.join(h.temp, 'queued-' + index + '.mp4');
    fs.writeFileSync(file, movie);
    return { key: scope, ids, at, file, lane: 'bili' };
  });
  fs.writeFileSync(path.join(h.temp, 'state/pending-video.json'), JSON.stringify({ items }));
  h.cfg.socialV2.biliVideo.enabled = false;
  await h.flushReadyVideosV2(key);
  assert.deepEqual(disk().items.map(item => item.key), [key, 'private:789']);
  assert.deepEqual(items.map(item => fs.existsSync(item.file)), [true, false, true]);
  h.cfg.socialV2.biliVideo.enabled = true;
  await Promise.all([h.flushReadyVideosV2(key), h.flushReadyVideosV2(key)]);
  assert.equal(videos.length, 1);
  assert.deepEqual(disk().items.map(item => item.key), ['private:789']);
});

test('重启前账本发生其他写入，仍按排队编号识别已提交的视频', async t => {
  const ids = ['queued-video:restart-before-load', videoSourceId(bili)];
  const at = Date.now() - 11 * 60000;
  const { h, videos, idle } = await fixture(t, { records: [{ key, ids, at, status: 'sending' }] });
  const file = path.join(h.temp, 'before-load.mp4');
  fs.writeFileSync(file, movie);
  fs.writeFileSync(path.join(h.temp, 'state/pending-video.json'), JSON.stringify({ items: [{ key, ids, file, at }] }));
  h.videoDelivery.claim('group:789', ['url:other'], 'queued');
  assert.equal(h.videoDelivery.lookup(key, [videoSourceId(bili)]), undefined);
  assert.equal(h.videoDelivery.pendingFor(key, [videoSourceId(bili)]), null);
  await h.flushReadyVideosV2(key);
  assert.equal(videos.length, 0);
  assert.equal(idle(), true);
  assert.ok(h.videoDelivery.claim(key, [videoSourceId(bili)], 'processing').record);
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

test('同群四条 B 站并行，逆序下载仍按顺序提交，交接不清掉另一条，重启只恢复未提交项', async t => {
  const slow = Promise.withResolvers(), receipt = Promise.withResolvers();
  const started = [], posted = [];
  const { h, disk, idle } = await fixture(t, { globals: {
    downloadBiliVideo: async (url, { dir }) => {
      const n = started.push(url);
      if (n === 1) await slow.promise;
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, n + '.mp4');
      fs.writeFileSync(file, Buffer.alloc(9000, n));
      return { ok: true, sourceUrl: url, file, bytes: 9000 };
    },
    fetch: async (_, init) => {
      posted.push(path.basename(JSON.parse(init.body).message[0].data.file));
      if (posted.length === 1) await receipt.promise;
      return { ok: true, json: async () => ({ status: 'ok', retcode: 0, data: { message_id: posted.length } }) };
    },
  } });
  const urls = [firstPart, secondPart, bili, bili + 1, bili + 2];
  for (const url of urls) h.startBiliVideoJob(key, url, 123);
  await sleep(40);
  assert.deepEqual(started, urls.slice(0, 4));
  assert.deepEqual(posted, []);
  assert.deepEqual(disk().active.map(j => j.url), started);
  slow.resolve();
  await until(() => posted.length === 1);
  const saved = disk();
  assert.deepEqual(saved.active.map(j => j.url), urls.slice(1, 4));
  assert.equal(saved.items[0].status, 'sending');
  receipt.resolve();
  await until(idle);
  assert.deepEqual(posted.map(name => String(name).replace(/\.mp4$/, '').split('_').pop()), ['BV1GJ411x7h7', 'BV1wGsw6gE6Q', 'Test123', 'Test1231', 'Test1232']);
  assert.ok(posted.every(name => /^bili_\d{8}-\d{6}_\d{2,}_/.test(name)));
  const restarted = await fixture(t, { pending: saved });
  restarted.h.resumeVideoWorkV2();
  await until(() => restarted.requests.length === 4 && restarted.idle());
  assert.deepEqual(restarted.requests, urls.slice(1));
});

test('同群 X 后一条 GIF 先下载完成，前一条失败后继续投递', async t => {
  const slow = Promise.withResolvers();
  const calls = [];
  const { h, gifs, idle } = await fixture(t, { globals: {
    getXMediaViaFx: async url => ({ kind: 'video', videos: [{ type: 'gif',
      url: 'https://video.twimg.com/tweet_video/' + (url === x ? 'slow' : 'fast') + '.mp4' }] }),
    safeFetchRawBuffer: async url => {
      calls.push(url);
      if (url.includes('slow')) { await slow.promise; throw Error('fixture'); }
      return { buffer: movie };
    },
    downloadWithYtDlp: async () => ({ ok: false, stage: 'limit', error: 'fixture' }),
  } });
  h.startDyxVideoJob(key, x, 123);
  h.startDyxVideoJob(key, x.replace('/2', '/3'), 123);
  await until(() => calls.length === 2);
  await sleep(25);
  assert.equal(gifs.length, 0);
  slow.resolve();
  await until(idle);
  assert.equal(gifs.length, 1);
});

for (const recoverAt of [2, 3]) test('X 临时 404 第 ' + recoverAt + ' 次恢复后按图集处理一次', async t => {
  let probes = 0, fallback = 0;
  const { h, idle, videos } = await fixture(t, { globals: {
    getXMediaViaFx: async () => ++probes < recoverAt
      ? { ok: false, kind: 'unavailable', error: 'fx HTTP 404；getxbot empty' }
      : { ok: true, kind: 'photos', photos: [{ url: 'https://pbs.twimg.com/media/test.jpg' }] },
    fetchVideoViaDyx: async () => { fallback++; return { ok: false }; },
  } });
  h.startDyxVideoJob(key, x.split('/video/')[0], 123, { asGif: true });
  await until(() => idle() && h.calls.sent.length > 0);
  assert.equal(probes, recoverAt);
  assert.equal(fallback, recoverAt - 2);
  assert.equal(h.calls.sent.length, 1);
  assert.match(h.calls.sent[0].message, /没有可转 GIF 的视频/);
  assert.equal(videos.length, 0);
});

test('并行探测后暂停，后续 X 图集保留在队首，恢复时不重复扣额度', async t => {
  const slow = Promise.withResolvers();
  const post = x.split('/video/')[0];
  let probes = 0;
  const { h, disk, idle, videos } = await fixture(t, { globals: {
    getXMediaViaFx: async url => {
      if (url === post) {
        probes++;
        return { ok: true, kind: 'photos', photos: [{ url: 'https://pbs.twimg.com/media/test.jpg' }] };
      }
      await slow.promise;
      return { kind: 'video', videos: [{ url: 'https://video.twimg.com/ext_tw_video/123/a.mp4' }] };
    },
  } });
  h.cfg.socialV2.biliVideo.senderMaxPer10min = 2;
  h.startDyxVideoJob(key, x, 123);
  h.startDyxVideoJob(key, post, 123, { asGif: true });
  await until(() => probes === 1);
  h.socialV2.paused = true;
  slow.resolve();
  await until(() => !disk().active.length);
  assert.deepEqual(disk().links.map(j => j.url), [post]);
  assert.equal(videos.length, 0);
  assert.equal(h.calls.sent.length, 0);
  h.socialV2.paused = false;
  h.resumeVideoWorkV2();
  await until(() => idle() && h.calls.sent.length > 0);
  assert.equal(probes, 1, '恢复时复用 X 探测缓存');
  assert.match(h.calls.sent[0].message, /没有可转 GIF 的视频/);
  assert.equal(videos.length, 1);
});

test('队列满时保留先排好的 16 条，拒绝新链接', async t => {
  const { h, disk, videos, idle } = await fixture(t);
  h.cfg.socialV2.biliVideo.senderMaxPer10min = 20;
  const urls = Array.from({ length: 21 }, (_, i) => bili + i);
  for (const url of urls) h.startBiliVideoJob(key, url, 123);
  assert.deepEqual(disk().links.map(v => v.url), urls.slice(4, 20));
  await until(() => videos.length === 20 && idle());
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
test('X 选源：HEAD 未知体积时并行探测并按最高分辨率先试，不退回最低档', async t => {
  const high = 'https://video.twimg.com/ext_tw_video/12/pu/vid/high.mp4';
  const mid = 'https://video.twimg.com/ext_tw_video/12/pu/vid/mid.mp4';
  const low = 'https://video.twimg.com/ext_tw_video/12/pu/vid/low.mp4';
  const trial = [];
  const { h, videos, idle } = await fixture(t, { globals: {
    getXMediaViaFx: async () => ({ ok: true, kind: 'video', videos: [{ url: high, width: 1920, height: 1080, type: 'video',
      variants: [{ url: high, width: 1920, height: 1080 }, { url: mid, width: 1280, height: 720 }, { url: low, width: 640, height: 360 }] }] }),
    fetch: async (url, init) => {
      if (init?.method === 'HEAD') {
        trial.push(String(url));
        await new Promise(resolve => setTimeout(resolve, 15));
        return { ok: true, headers: { get: () => '' } };
      }
      const data = JSON.parse(init?.body || '{}');
      if (data.message?.[0]?.type === 'video') videos.push(data);
      return { ok: true, status: 200, json: async () => ({ status: 'ok', retcode: 0, data: { message_id: 88 } }) };
    },
    safeFetchRawBuffer: async (url) => { trial.push('GET ' + url); return { buffer: movie }; },
  } });
  h.startDyxVideoJob(key, x, 123);
  await until(() => videos.length && idle());
  assert.deepEqual(trial.slice(0, 3).sort(), [high, mid, low].sort(), '三个档位并行 HEAD');
  assert.equal(trial[3], 'GET ' + high, '体积未知时先试最高分辨率，由下载器按上限校验');
  assert.equal(videos.length, 1);
});

test('X 自动回传允许恰好 20 分钟的视频', async t => {
  const { h, videos, idle } = await fixture(t, { globals: {
    createQqVideoPreparation: () => ({
      probeVideoMeta: async () => ({ duration: 1200 }),
      prepareVideoForQq: async file => ({ ok: true, filePath: file, metadata: { duration: 1200 } }),
    }),
  } });
  h.startDyxVideoJob(key, x, 123);
  await until(() => idle() && videos.length === 1);
  assert.equal(videos[0].message[0].data.duration, 1200);
});

test('X 选源：最高档确认超限时改选可容纳的最高档', async t => {
  const high = 'https://video.twimg.com/ext_tw_video/13/pu/vid/high.mp4';
  const mid = 'https://video.twimg.com/ext_tw_video/13/pu/vid/mid.mp4';
  const low = 'https://video.twimg.com/ext_tw_video/13/pu/vid/low.mp4';
  const head = [];
  let fetched = '';
  const { h, videos, idle } = await fixture(t, { globals: {
    getXMediaViaFx: async () => ({ ok: true, kind: 'video', videos: [{ url: high, width: 1920, height: 1080, type: 'video',
      variants: [{ url: high, width: 1920, height: 1080 }, { url: mid, width: 1280, height: 720 }, { url: low, width: 640, height: 360 }] }] }),
    fetch: async (url, init) => {
      if (init?.method === 'HEAD') {
        head.push(String(url));
        const len = String(url) === high ? String(200 * 1024 * 1024 + 1) : String(url) === mid ? String(200 * 1024 * 1024) : '9000';
        return { ok: true, headers: { get: () => len } };
      }
      const data = JSON.parse(init?.body || '{}');
      if (data.message?.[0]?.type === 'video') videos.push(data);
      return { ok: true, status: 200, json: async () => ({ status: 'ok', retcode: 0, data: { message_id: 88 } }) };
    },
    safeFetchRawBuffer: async (url) => { fetched = String(url); return { buffer: movie }; },
  } });
  h.startDyxVideoJob(key, x, 123);
  await until(() => videos.length && idle());
  assert.equal(head.length, 3, '所有候选都并行探测过');
  assert.equal(fetched, mid, '跳过已确认超限的最高档，选可容纳的最高档');
});

test('视频转码超过 200MB 时提高 CRF 重试，产物可清理', async () => {
  const { createQqVideoPreparation } = await import('../src/qq-video-preparation.js');
  const files = new Map([['C:/fixture/source.mp4', 60 * 1024 * 1024]]);
  const calls = []; const logs = [];
  const fakeFs = {
    existsSync: (p) => p === '/fixture/bin/ffmpeg' || p === '/fixture/bin/ffprobe' || files.has(p),
    statSync: (p) => ({ size: files.get(p) ?? 0 }),
    unlinkSync: (p) => { files.delete(p); },
  };
  const runProcess = async (cmd, args) => {
    calls.push([cmd, args]);
    if (cmd === '/fixture/bin/ffprobe' && args.includes('stream=codec_name')) return { status: 0, stdout: 'av1\n', stderr: '' };
    if (cmd === '/fixture/bin/ffmpeg') {
      const crf = args[args.indexOf('-crf') + 1];
      const out = args[args.length - 1];
      files.set(out, crf === '23' ? 210 * 1024 * 1024 : 180 * 1024 * 1024);
      return { status: 0, stdout: '', stderr: '' };
    }
    return { status: 1, stdout: '', stderr: 'unexpected' };
  };
  const prep = createQqVideoPreparation({
    getFfmpegPath: () => '/fixture/bin/ffmpeg', runProcess, makeThumbnail: async () => 'thumb.jpg', probeAudio: async () => true,
    fsImpl: fakeFs, pathImpl: path.posix, now: () => 1000, log: (m) => logs.push(m),
  });
  const prepared = await prep.prepareVideoForQq('C:/fixture/source.mp4', { requireAudio: true });
  assert.equal(prepared.ok, true);
  assert.equal(prepared.transcoded, true);
  const crfs = calls.filter(([cmd]) => cmd === '/fixture/bin/ffmpeg').map(([, args]) => args[args.indexOf('-crf') + 1]);
  assert.deepEqual(crfs, ['23', '28']);
  assert.equal(files.get(prepared.filePath), 180 * 1024 * 1024);
  assert.match(logs.join('\n'), /超过 200MB 上限（CRF 23）/);
  prepared.cleanup();
  assert.equal(files.has(prepared.filePath), false, '清理转码产物');
});

test('视频转码多次仍超过 200MB 时保留原片且不留超限产物', async () => {
  const { createQqVideoPreparation } = await import('../src/qq-video-preparation.js');
  const files = new Map([['C:/fixture/source.mp4', 60 * 1024 * 1024]]);
  const crfs = []; const logs = [];
  const fakeFs = {
    existsSync: (p) => p === '/fixture/bin/ffmpeg' || p === '/fixture/bin/ffprobe' || files.has(p),
    statSync: (p) => ({ size: files.get(p) ?? 0 }),
    unlinkSync: (p) => { files.delete(p); },
  };
  const runProcess = async (cmd, args) => {
    if (cmd === '/fixture/bin/ffprobe' && args.includes('stream=codec_name')) return { status: 0, stdout: 'hevc\n', stderr: '' };
    if (cmd === '/fixture/bin/ffmpeg') {
      crfs.push(args[args.indexOf('-crf') + 1]);
      files.set(args[args.length - 1], 230 * 1024 * 1024);
      return { status: 0, stdout: '', stderr: '' };
    }
    return { status: 1, stdout: '', stderr: 'unexpected' };
  };
  const prep = createQqVideoPreparation({
    getFfmpegPath: () => '/fixture/bin/ffmpeg', runProcess, makeThumbnail: async () => 'thumb.jpg', probeAudio: async () => true,
    fsImpl: fakeFs, pathImpl: path.posix, now: () => 1000, log: (m) => logs.push(m),
  });
  const prepared = await prep.prepareVideoForQq('C:/fixture/source.mp4', { requireAudio: true });
  assert.equal(prepared.ok, true);
  assert.equal(prepared.transcoded, false);
  assert.equal(prepared.filePath, 'C:/fixture/source.mp4');
  assert.deepEqual(crfs, ['23', '28', '32']);
  assert.deepEqual([...files.keys()], ['C:/fixture/source.mp4'], '超限转码产物全部删除');
  assert.match(logs.join('\n'), /放弃转码，保留原片/);
});
test('下载失败冷却跳过时提示重试等待秒数', async t => {
  const { createVideoDownloadScheduler } = await import('../src/video-download-scheduler.js');
  const { createVideoDeliveryTracker } = await import('../src/video-delivery.js');
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  try {
    const tracker = createVideoDeliveryTracker();
    const notices = [];
    const scheduler = createVideoDownloadScheduler({
      videoDelivery: tracker,
      workers: { bili: async ({ fail }) => { fail(); }, dyx: async ({ fail }) => { fail(); } },
      getLimits: () => ({ senderMaxPer10min: 5, senderWindowMin: 10 }),
      autoMediaAllowed: () => true, hasClipIntent: () => false,
      gifDeliveryPolicy: () => ({ format: 'gif' }), videoPlatformName: () => 'B站',
      savePendingVideoV2: () => {}, ttlMs: 1800000,
      notifyVideoGate: (noticeKey, text) => notices.push({ key: noticeKey, text }), log: () => {},
    });
    assert.equal(scheduler.start(key, 'bili', firstPart, 42), true);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(notices.length, 0, '首次失败走正常错误回执，不额外发冷却提示');
    t.mock.timers.tick(1000);
    assert.equal(scheduler.start(key, 'bili', firstPart, 42), false);
    assert.equal(notices.length, 1);
    assert.equal(notices[0].key, key);
    assert.match(notices[0].text, /刚才这条链接处理失败，\d+ 秒后可重试/);
  } finally {
    t.mock.timers.reset();
  }
});

test('抽帧逐个尝试全部候选临时目录，不再截断为前三个', () => {
  const src = fs.readFileSync(new URL('../src/video-frames.js', import.meta.url), 'utf8');
  assert.match(src, /for \(const base of frameTempBases\(o\)\) \{/);
  assert.doesNotMatch(src, /frameTempBases\(o\)\.slice\(0, 3\)/);
});
test('B站自动回传直连失败时带 cookie 回落 yt-dlp', async t => {
  const calls = [];
  const { h, videos, idle } = await fixture(t, { globals: {
    downloadBiliVideo: async (url, opts) => { calls.push(['direct', opts]); return { ok: false, stage: 'probe', error: 'direct-fail' }; },
    downloadWithYtDlp: async (url, opts) => {
      calls.push(['ytdlp', opts]);
      fs.mkdirSync(opts.dir, { recursive: true });
      const file = path.join(opts.dir, 'yt-fallback.mp4');
      fs.writeFileSync(file, movie);
      return { ok: true, file, bytes: movie.length, sourceUrl: url, title: 'yt-fallback' };
    },
    fetchVideoViaEgo: async () => { calls.push(['ego']); return { ok: false, error: 'should-not-run' }; },
  } });
  fs.mkdirSync(path.join(h.temp, 'state', 'cookies'), { recursive: true });
  fs.writeFileSync(path.join(h.temp, 'state', 'cookies', 'default.txt'), '# cookies\n');
  h.startBiliVideoJob(key, firstPart, 123);
  await until(() => videos.length && idle());
  assert.equal(calls.length, 2, 'yt-dlp 成功后不再调用第三方站');
  assert.equal(calls[0][0], 'direct');
  assert.equal(calls[1][0], 'ytdlp');
  assert.ok(calls[0][1].cookieFile.endsWith('default.txt'), '官方直连带 cookie');
  assert.ok(calls[1][1].cookieFile.endsWith('default.txt'), 'yt-dlp 回落带 cookie');
  assert.equal(calls[1][1].requireAudio, true);
  assert.equal(calls[1][1].maxBytes, 200 * 1024 * 1024);
  assert.equal(calls[1][1].maxDurationSec, 1200);
  assert.equal(videos.length, 1);
});

test('B站自动回传 yt-dlp 也失败时回落 ego，GIF 不强制音轨', async t => {
  let audioChecks = 0;
  let egoFile = '';
  const { h, gifs, videos, idle } = await fixture(t, { globals: {
    downloadBiliVideo: async () => ({ ok: false, stage: 'probe', error: 'direct-fail' }),
    downloadWithYtDlp: async () => ({ ok: false, stage: 'probe', error: 'ytdlp-fail' }),
    fetchVideoViaEgo: async (url, opts) => {
      fs.mkdirSync(opts.dir, { recursive: true });
      egoFile = path.join(opts.dir, 'ego-fallback.mp4');
      fs.writeFileSync(egoFile, movie);
      return { ok: true, file: egoFile, bytes: movie.length, title: 'ego-fallback' };
    },
    hasAudioStream: () => { audioChecks++; return false; },
  } });
  h.startBiliVideoJob(key, bili, 123, { asGif: true });
  await until(() => gifs.length && idle());
  assert.equal(gifs.length, 1);
  assert.match(path.basename(gifs[0]), /^bili_\d{8}-\d{6}_\d{2,}_Test123\.mp4$/);
  assert.equal(videos.length, 0, '明确要求 GIF 时只走 GIF 通道');
  assert.equal(audioChecks, 0, 'GIF 不要求音轨');
});

test('B站 ego 兜底缺少可确认音轨时丢弃文件并拦截视频发送', async t => {
  let egoFile = '';
  const { h, videos, idle } = await fixture(t, { globals: {
    downloadBiliVideo: async () => ({ ok: false, stage: 'probe', error: 'direct-fail' }),
    downloadWithYtDlp: async () => ({ ok: false, stage: 'probe', error: 'ytdlp-fail' }),
    fetchVideoViaEgo: async (url, opts) => {
      fs.mkdirSync(opts.dir, { recursive: true });
      egoFile = path.join(opts.dir, 'ego-silent.mp4');
      fs.writeFileSync(egoFile, movie);
      return { ok: true, file: egoFile, bytes: movie.length, title: 'ego-silent' };
    },
    hasAudioStream: () => false,
  } });
  h.startBiliVideoJob(key, firstPart, 123);
  await until(() => h.calls.sent.some(row => /没有取得可确认的音轨/.test(row.message || '')) && idle());
  assert.equal(videos.length, 0);
  assert.equal(fs.existsSync(egoFile), false, '拦截后的无声文件已删除');
});

test('B站直连确认超限时不换源重试', async t => {
  let directCalls = 0;
  const { h, videos, idle } = await fixture(t, { globals: {
    downloadBiliVideo: async () => { directCalls++; return { ok: false, stage: 'limit', error: '超过 20 分钟上限' }; },
    downloadWithYtDlp: async () => { throw new Error('不应回落 yt-dlp'); },
    fetchVideoViaEgo: async () => { throw new Error('不应回落 ego'); },
  } });
  h.startBiliVideoJob(key, firstPart, 123);
  await until(() => h.calls.sent.some(row => /超过 20 分钟上限/.test(row.message || '')) && idle());
  assert.equal(directCalls, 1);
  assert.equal(videos.length, 0);
});
test('图集续发分流只剔除本次图集链接，B站与其它多平台各自保留', () => {
  const src = fs.readFileSync(new URL('../src/group-incoming.js', import.meta.url), 'utf8');
  assert.match(src, /let restDirectives = directives;/);
  assert.match(src, /restDirectives = \{ \.\.\.directives, multi: directives\.multi\.filter\(\(url\) => xStatusIdOfV2\(url\) !== albumId\) \};/);
  assert.match(src, /restDirectives = \{ \.\.\.directives, multi: \[\] \};/);
  assert.match(src, /maybeHandleBiliShareV2\(key, videoText, event\.message \?\? \[\], event\.user_id, restDirectives\)/);
  assert.match(src, /if \(!albumContinue \|\| restDirectives\.multi\.length\) \{[\s\S]{0,260}maybeHandleDyxShareV2\(key, videoText, event\.message \?\? \[\], event\.user_id, restDirectives\)/);
});

test('B站 ego 兜底超过时长上限时丢弃文件并报超限', async t => {
  let egoFile = '';
  const { h, videos, idle } = await fixture(t, { globals: {
    downloadBiliVideo: async () => ({ ok: false, stage: 'probe', error: 'direct-fail' }),
    downloadWithYtDlp: async () => ({ ok: false, stage: 'probe', error: 'ytdlp-fail' }),
    fetchVideoViaEgo: async (url, opts) => {
      fs.mkdirSync(opts.dir, { recursive: true });
      egoFile = path.join(opts.dir, 'ego-too-long.mp4');
      fs.writeFileSync(egoFile, movie);
      return { ok: true, file: egoFile, bytes: movie.length, title: 'ego-too-long' };
    },
    createQqVideoPreparation: () => ({ probeVideoMeta: async () => ({ duration: 1201 }), prepareVideoForQq: async (file) => ({ ok: true, filePath: file }) }),
    hasAudioStream: () => true,
  } });
  h.startBiliVideoJob(key, firstPart, 123);
  await until(() => h.calls.sent.some(row => /超过 20 分钟上限/.test(row.message || '')) && idle());
  assert.equal(videos.length, 0);
  assert.equal(fs.existsSync(egoFile), false, '超限兜底文件已删除');
});

test('裁剪探测等待期间其他群可发文字，同一片段只裁一次并保留小数秒', { timeout: 10000 }, async t => {
  const probing = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const cuts = [];
  const probes = [];
  const { h, videos } = await fixture(t, { globals: {
    resolveAllowedVideoPath: (file, roots) => resolveAllowedVideoPath(file, roots, { realpath: fs.realpathSync.native }),
    runMediaProcess: async (_command, args, { timeoutMs }) => {
      if (!args.includes('format=duration')) return { status: 0, stdout: '' };
      const original = args.at(-1) === source;
      probes.push([original, timeoutMs]);
      if (original) {
        probing.resolve();
        await resume.promise;
      }
      return { status: 0, stdout: original ? '60.375000' : '2.125000' };
    },
    clipVideo: async (_input, { output, startSec, seconds }) => {
      cuts.push([startSec, seconds]);
      fs.writeFileSync(output, movie);
      return { ok: true, file: output };
    },
  } });
  h.cfg.allow.groups.push('457');
  const source = path.join(h.temp, 'source.mp4');
  fs.writeFileSync(source, Buffer.concat([movie, Buffer.from('original')]));
  async function request() {
    let result;
    await h.handleVideoClipRequest({ key, path: source, startSec: 58.25, seconds: 10 }, data => { result = data; });
    return result;
  }
  const first = request();
  try {
    await Promise.race([probing.promise, first.then(() => assert.fail('裁剪跳过了异步时长探测'))]);
    assert.equal((await h.sendToQQ('group:457', '跨群文字')).sent, 1);
    const duplicate = await request();
    assert.equal(duplicate.sendStatus, 'processing');
    assert.equal(duplicate.duplicate, true);
    assert.equal(cuts.length, 0);
    assert.equal(videos.length, 0);
  } finally {
    resume.resolve();
    await first;
  }
  const sent = await first;
  assert.equal(sent.sendStatus, 'sent', JSON.stringify(sent));
  assert.deepEqual([sent.startSec, sent.seconds], [58.25, 2.125]);
  assert.deepEqual(cuts, [[58.25, 2.125]]);
  assert.deepEqual(probes, [[true, 30000], [false, 30000]]);
  assert.equal(videos.length, 1);
});

for (const [audio, reason] of [[false, '截取片段没有音轨'], [null, '无法确认截取片段音轨']]) {
  test('裁剪等待异步验音结果并清理失败产物，' + reason, async t => {
    let outputFile;
    let checked;
    const { h, videos } = await fixture(t, { globals: {
      resolveAllowedVideoPath: (file, roots) => resolveAllowedVideoPath(file, roots, { realpath: fs.realpathSync.native }),
      clipVideo: async (_input, { output }) => {
        outputFile = output;
        fs.writeFileSync(output, movie);
        return { ok: true, file: output };
      },
      hasAudioStreamAsync: async file => { checked = file; return audio; },
    } });
    const source = path.join(h.temp, 'source.mp4');
    fs.writeFileSync(source, Buffer.concat([movie, Buffer.from('original')]));
    let result;
    await h.handleVideoClipRequest({ key, path: source, seconds: 10 }, data => { result = data; });
    assert.equal(result.sendStatus, 'failed');
    assert.equal(result.error, reason);
    assert.ok(outputFile);
    assert.equal(checked, outputFile);
    assert.equal(fs.existsSync(outputFile), false);
    assert.equal(fs.existsSync(source), true);
    assert.equal(videos.length, 0);
  });
}

for (const broken of [0, 3]) {
  test('X 七动图后接另一帖，失败项 ' + broken, async t => {
    const post = x.split('/video/')[0];
    const next = post + '1';
    const urls = Array.from({ length: 7 }, (_, i) => 'https://video.twimg.com/tweet_video/g' + (i+1) + '.mp4');
    const { h, gifs, videos, idle } = await fixture(t, { globals: {
      getXMediaViaFx: async url => ({ kind: 'video', videos: url === post
        ? urls.map(url => ({ url, type: 'gif' })) : [{ url: 'https://video.twimg.com/ext_tw_video/9876/a.mp4' }] }),
      safeFetchRawBuffer: async url => {
        const n = urls.indexOf(url) + 1;
        if (broken && n === broken) throw Error('fixture');
        return { buffer: Buffer.concat([movie, Buffer.from([n])]) };
      },
    } });
    await incomingText(h, post + ' ' + next + ' 都发');
    await until(() => idle());
    assert.equal(gifs.length, broken ? 6 : 7);
    assert.equal(videos.length, 1);
    for (const [i, url] of urls.entries()) {
      const record = h.videoDelivery.lookup(key, [videoSourceId(url)]);
      assert.equal(record?.status, i + 1 === broken ? undefined : 'sent');
    }
  });
}

test('X 单档四项跳过 HEAD，断线只重试下载一次，403 不重试', async t => {
  const urls = [1,2,3,4].map(i => 'https://video.twimg.com/ext_tw_video/' + i + '/a.mp4');
  const attempts = [0,0,0,0];
  let heads = 0, sends = 0;
  const { h, idle } = await fixture(t, { globals: {
    getXMediaViaFx: async () => ({ kind: 'video', videos: urls.map(url => ({ url })) }),
    safeFetchRawBuffer: async (url, max, opts) => {
      const i = urls.indexOf(url);
      attempts[i]++;
      if (i === 2) throw Error('抓取失败：HTTP 403');
      if (i === 3 || (i === 0 && attempts[i] === 1)) throw Error('Client network socket disconnected before secure TLS connection was established');
      if (i === 0) assert.equal(opts.timeoutMs, 30000);
      return { buffer: Buffer.concat([movie, Buffer.from([i])]) };
    },
    fetch: async (_, init) => {
      if (init.method === 'HEAD') { heads++; return { ok: false }; }
      if (JSON.parse(init.body).message?.[0]?.type === 'video') sends++;
      return { ok: true, status: 200, json: async () => ({ status: 'ok', retcode: 0, data: { message_id: 88 } }) };
    },
  } });
  await incomingText(h, x.split('/video/')[0]);
  await until(() => idle());
  assert.deepEqual(attempts, [2,1,1,2]);
  assert.equal(heads, 0);
  assert.equal(sends, 2);
});

test('恢复多动图跳过已交接的项，同一链接再次出现只提交一次', async t => {
  const post = x.split('/video/')[0];
  const urls = ['a','b','c'].map(id => 'https://video.twimg.com/tweet_video/' + id + '.mp4');
  const fetched = [];
  const { h, gifs, idle } = await fixture(t, {
    pending: { active: [{ key, lane: 'dyx', at: Date.now(), url: post, completed: [videoSourceId(urls[0])] }] },
    globals: {
      getXMediaViaFx: async () => ({ kind: 'video', videos: urls.map(url => ({ url, type: 'gif' })) }),
      safeFetchRawBuffer: async url => {
        fetched.push(url);
        return { buffer: Buffer.concat([movie, Buffer.from(url)]) };
      },
    },
  });
  h.resumeVideoWorkV2();
  await until(() => fetched.length && idle());
  assert.deepEqual(fetched, urls.slice(1));
  assert.equal(gifs.length, 2);
  assert.equal(h.startDyxVideoJob(key, post, 123), false);
});

test('同帖首项 GIF 回执未知，第二项继续，指定首项直链不重复提交', async t => {
  const post = x.split('/video/')[0];
  const urls = ['first','second'].map(id => 'https://video.twimg.com/tweet_video/' + id + '.mp4');
  const { h, gifs, idle } = await fixture(t, { globals: {
    getXMediaViaFx: async () => ({ kind: 'video', videos: urls.map(url => ({ url, type: 'gif' })) }),
    safeFetchRawBuffer: async url => ({ buffer: Buffer.concat([movie, Buffer.from(url)]) }),
  } });
  let attempts = 0;
  h.bot.sendGroupMessage = async (_, message) => {
    if (message[0]?.type === 'image' && ++attempts === 1) return null;
    return { message_id: 100 + attempts };
  };
  h.startDyxVideoJob(key, post, 123);
  await until(idle);
  assert.deepEqual(urls.map(url => h.videoDelivery.lookup(key, [videoSourceId(url)])?.status), ['unconfirmed', 'sent']);
  assert.equal(h.startDyxVideoJob(key, urls[0], 123, { asGif: true }), false);
  assert.equal(attempts, 2);
  assert.equal(gifs.length, 2);
});

test('单条消息中的 12 个 X 链接按顺序处理，不在第 8 条截断', async t => {
  const urls = Array.from({ length: 12 }, (_, i) => 'https://x.com/fixture/status/' + (1234567890 + i));
  const seen = [];
  const { h, videos, idle } = await fixture(t, { globals: {
    getXMediaViaFx: async url => {
      seen.push(url);
      return { kind: 'video', videos: [{ url: 'https://video.twimg.com/ext_tw_video/' + url.split('/').pop() + '/a.mp4' }] };
    },
    safeFetchRawBuffer: async url => ({ buffer: Buffer.concat([movie, Buffer.from(url)]) }),
  } });
  await incomingText(h, urls.join(' '));
  await until(idle);
  assert.deepEqual(seen, urls);
  assert.equal(videos.length, urls.length);
});

test('突发 24 个不同链接各提交两次：八路下载、同群逐条提交、逐通道有序且仅一次', async t => {
  const gate = Promise.withResolvers(), started = [], posted = [];
  const b = Array.from({ length: 12 }, (_, i) => bili + 'burst' + i);
  const xPosts = b.map((_, i) => 'https://x.com/fixture/status/' + (2234567890 + i));
  let sending = 0, peak = 0;
  async function payload(id) {
    started.push(id);
    await gate.promise;
    await sleep((4 - id % 4) * 3);
    return Buffer.concat([movie, Buffer.from([id])]);
  }
  const { h, disk, idle } = await fixture(t, { globals: {
    downloadBiliVideo: async (url, { dir }) => {
      const id = b.indexOf(url), file = path.join(dir, 'burst-' + id + '.mp4');
      const bytes = await payload(id);
      fs.writeFileSync(file, bytes);
      return { ok: true, file, bytes: bytes.length, sourceUrl: url };
    },
    getXMediaViaFx: async url => ({ kind: 'video', videos: [
      { url: 'https://video.twimg.com/ext_tw_video/' + (2234567890 + xPosts.indexOf(url)) + '/a.mp4' },
    ] }),
    safeFetchRawBuffer: async url => ({ buffer: await payload(Number(url.split('/')[4]) - 2234567890 + 12) }),
    fetch: async (_, init) => {
      if (init.method === 'HEAD') return { ok: true, headers: { get: () => '9001' } };
      const segment = JSON.parse(init.body).message[0];
      if (segment.type === 'video') {
        posted.push(fs.readFileSync(segment.data.file).at(-1));
        peak = Math.max(peak, ++sending);
        await sleep(4);
        sending--;
      }
      return { ok: true, status: 200, json: async () => ({ status: 'ok', retcode: 0, data: { message_id: 100 + posted.length } }) };
    },
  } });
  for (let round = 0; round < 2; round++) for (let i = 0; i < 12; i++) {
    h.startBiliVideoJob(key, b[i], 123);
    h.startDyxVideoJob(key, xPosts[i], 123);
  }
  try {
    await until(() => started.length >= 8);
    assert.equal(started.length, 8);
    assert.equal(disk().active.length, 8);
    assert.equal(disk().links.length, 16);
  } finally { gate.resolve(); }
  await until(idle, 1000);
  const expected = Array.from({ length: 24 }, (_, i) => i);
  assert.deepEqual([...started].sort((a,b) => a-b), expected);
  assert.deepEqual(posted.filter(n => n < 12), expected.slice(0, 12));
  assert.deepEqual(posted.filter(n => n >= 12), expected.slice(12));
  assert.equal(peak, 1);
  for (const url of [...b, ...xPosts]) assert.equal(h.videoDelivery.lookup(key, [videoSourceId(url)])?.status, 'sent');
});

test('四路下载暂停后按原顺序恢复，不把后三条倒插到队首', async t => {
  const gate = Promise.withResolvers();
  const urls = Array.from({ length: 6 }, (_, i) => 'https://x.com/fixture/status/' + (3234567890 + i));
  const { h, idle, disk } = await fixture(t, { globals: {
    getXMediaViaFx: async () => {
      await gate.promise;
      return { ok: true, kind: 'photos', photos: [{ url: 'https://pbs.twimg.com/media/test.jpg' }] };
    },
  } });
  for (const url of urls) h.startDyxVideoJob(key, url, 123, { asGif: true });
  h.socialV2.paused = true;
  gate.resolve();
  await until(() => !disk().active.length);
  assert.deepEqual(disk().links.map(j => j.url), urls);
  h.socialV2.paused = false;
  h.resumeVideoWorkV2();
  await until(idle, 1000);
  assert.equal(h.calls.sent.filter(v => /没有可转 GIF/.test(v.message)).length, urls.length);
});

test('同群单消息混发 12 个 X 链接并重贴：4 组双图、4 个 GIF、4 个视频逐项对账', async t => {
  const urls = Array.from({ length: 12 }, (_, i) => 'https://x.com/fixture/status/' + (4234567890 + i));
  const seen = [], expected = [];
  const { h, idle } = await fixture(t, { globals: {
    getXMediaViaFx: async url => {
      const i = urls.indexOf(url);
      if (i % 3 === 0) return { ok: true, kind: 'photos', photos: [0, 1].map(j => ({
        url: 'https://pbs.twimg.com/media/test' + (2*i+j) + '.png',
      })) };
      return { ok: true, kind: 'video', videos: [{ type: i % 3 === 1 ? 'gif' : 'video',
        url: 'https://video.twimg.com/ext_tw_video/' + (4234567890+i) + '/a.mp4' }] };
    },
    safeFetchRawBuffer: async url => {
      const photo = /media\/test(\d+)/.exec(url);
      if (photo) return { buffer: Buffer.concat([Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000','hex'), Buffer.alloc(1500, Number(photo[1]))]) };
      return { buffer: Buffer.concat([movie, Buffer.from([Number(url.split('/')[4])-4234567890])]) };
    },
    videoToGif: async file => {
      fs.writeFileSync(file + '.gif', Buffer.concat([Buffer.from('GIF89a'), fs.readFileSync(file).subarray(-1)]));
      return { ok: true, file: file + '.gif' };
    },
    createImageSender: () => ({ sendImageToQQ: async (_, buffer, opts) => {
      seen.push((opts.gallery ? 'photo' : 'gif') + buffer.at(-1));
      return { message_id: 100 + seen.length };
    } }),
    fetch: async (_, init) => {
      if (init.method === 'HEAD') return { ok: true, headers: { get: () => '9001' } };
      const segment = JSON.parse(init.body).message[0];
      if (segment.type === 'video') seen.push('video' + fs.readFileSync(segment.data.file).at(-1));
      return { ok: true, status: 200, json: async () => ({ status: 'ok', retcode: 0, data: { message_id: 100 + seen.length } }) };
    },
  } });
  for (let i = 0; i < 12; i++) {
    if (i % 3 === 0) expected.push('photo' + 2*i, 'photo' + (2*i+1));
    else expected.push((i % 3 === 1 ? 'gif' : 'video') + i);
  }
  await incomingText(h, urls.join(' '));
  for (const url of urls) h.startDyxVideoJob(key, url, 123);
  await until(idle, 1000);
  assert.deepEqual(seen, expected);
});
