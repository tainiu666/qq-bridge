// 视频链接回传链路：净化/抽取/关键不变量回归。
// 跑法：node scripts/test-video-link-chain.mjs
import fs from 'node:fs';
import { mock } from 'node:test';
import { createVideoDownloadScheduler } from '../src/video-download-scheduler.js';
import { resolveBiliPartUrl } from '../src/bili-links.js';
import { parseShareCard } from '../src/share-card.js';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { sanitizeVideoUrl, extractBiliUrls, extractBiliUrlsFromSegments } from '../src/bili-video.js';
import { ytdlpPlatform } from '../src/ytdlp-video.js';
import { awemeUnavailableReason, douyinPostKind } from '../src/douyin.js';
import { createVideoDeliveryTracker, videoSourceId, biliPartNumber } from '../src/video-delivery.js';
import { videoClipVariantId } from '../src/video-clip.js';
import { getXMediaViaFx, getXVideoViaFx } from '../src/x-video-fx.js';
import { dispatchVideoLinkBatch, extractMultiPlatformVideoUrls, reportVideoJobFailure, restoreActiveVideoLinks } from '../src/video-link-batch.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

let pass = 0;
const fails = [];
function ok(name, cond, extra) {
  if (cond) {
    pass++;
    if (/^R[0-9]{2}[ /]/.test(name)) console.log('PASS ' + name);
    return;
  }
  fails.push(name + (extra ? ' → ' + extra : ''));
}
function eq(name, got, want) { ok(name, got === want, 'got=' + JSON.stringify(got) + ' want=' + JSON.stringify(want)); }

function loadForOfflineRequests(relative, io) {
  const source = fs.readFileSync(path.join(ROOT, relative), 'utf8')
    .replace(/^import .*;.*$/gm, '').replace(/^export /gm, '');
  const context = vm.createContext({ Buffer, URL, process, ...io });
  vm.runInContext(source, context, { filename: relative });
  return context;
}

{
  const cids = [];
  const media = loadForOfflineRequests('src/media-fetch.js', {
    biliPartNumber,
    resolveBiliPartUrl: value => resolveBiliPartUrl(value, async () => Response.redirect('https://www.bilibili.com/video/BV1wGsw6gE6Q?p=1')),
    validateFetchUrl: async (value) => ({ url: new URL(value) }),
    safeFetch: async (value) => {
      const url = new URL(value);
      if (url.pathname.endsWith('/view')) {
        return JSON.stringify({ code: 0, data: { bvid: 'BV1wGsw6gE6Q', cid: 1, pages: [{ page: 1, cid: 1 }, { page: 2, cid: 2 }] } });
      }
      cids.push(url.searchParams.get('cid'));
      return JSON.stringify({ code: 0, data: { durl: [{ url: 'https://video.example.test/media.mp4' }] } });
    },
    safeFetchRawBuffer: async () => Buffer.alloc(2048),
  });
  const result = await media.downloadVideo('https://www.bilibili.com/video/BV1wGsw6gE6Q?p=2');
  ok('B 站抽帧和 GIF 入口按 p=2 向播放接口请求第 2 P', result.ok && cids.join(',') === '2');

  for (const host of ['b23.tv', 'bili2233.cn']) {
    const page = await media.downloadVideo('https://' + host + '/demo?p=2');
    ok(host + ' 跳转到 p=1 时仍请求原链接的第 2 P', page.ok && cids.at(-1) === '2');
  }
  eq('两个短链均进入分 P 直连', cids.join(','), '2,2,2');
  const wrongHost = await resolveBiliPartUrl('https://bili2233.cn/demo?p=2',
    async () => Response.redirect('https://notbilibili.com/video/BV1wGsw6gE6Q')).catch(() => null);
  eq('短链跳转到其他站点时停止', wrongHost, null);
  const noPart = 'https://bili2233.cn/demo';
  eq('普通卡片不额外请求短链', await resolveBiliPartUrl(noPart, () => { throw Error('不应发起请求'); }), noPart);
  let transfers = 0;
  const aweme = (id) => ({ aweme_id: id, video: { play_addr: {
    uri: id, url_list: [`https://media.douyinvod.com/${id}.mp4`],
  } } });
  const wrong = '900000000000000002';
  const requested = '900000000000000001';
  let awemes = [aweme(wrong)];
  const douyin = loadForOfflineRequests('src/douyin.js', {
    getVideoDirect: async () => ({ ok: true, src: 'https://media.douyinvod.com/recommendation.mp4', awemeId: wrong }),
    browseWithCookies: async () => ({ ok: true, apis: [{ body: JSON.stringify(awemes) }] }),
    safeFetchRawBuffer: async (url) => { transfers++; const buffer = Buffer.alloc(2048); buffer.write('ftyp', 4); return { buffer, url }; },
  });
  const url = 'https://www.douyin.com/video/' + requested;
  const missing = await douyin.downloadDouyinVideo(url, { browser: 'fixture', ego: true });
  ok('抖音目标作品缺失时不会下载推荐视频', !missing.ok && transfers === 0);
  const detailApi = id => `https://www.douyin.com/aweme/v1/web/aweme/detail/?aweme_id=${id}`;
  const unavailable = bodies => awemeUnavailableReason(bodies.map(([id, value]) => ({ url: detailApi(id), body: JSON.stringify(value) })), requested);
  ok('抖音拒绝原因只读取目标作品详情接口', unavailable([
    [wrong, { filter_detail: { filtered: true, filter_reason: 'status_self_see', detail_msg: '无关推荐视频不可见' } }],
    [requested, { filter_detail: { filtered: true, filter_reason: 'status_self_see', detail_msg: '因作品权限或已被删除，无法观看，去看看其他作品吧' } }],
  ]).includes('权限限制或已被删除'));
  ok('抖音拒绝原因不以站点原文回显未净化控制字符', unavailable([
    [requested, { filter_detail: { detail_msg: '权限拒绝\u0000\u0007' } }],
  ]).includes('\u0000') === false);
  eq('普通抖音播放地址缺失仍保留原错误说明', unavailable([[requested, {}]]), '');
  awemes = [aweme(wrong), aweme(requested)];
  const matched = await douyin.downloadDouyinVideo(url, { browser: 'fixture', ego: true });
  ok('仍能通过详情接口获取 ID 匹配的抖音视频', matched.ok && matched.sourceUrl === url && transfers === 1);
}

{
  const original = globalThis.fetch;
  const root = 'https://x.com/user/status/1234567890';
  try {
    globalThis.fetch = async () => Response.json({ tweet: { media: { videos: [
      { url: 'https://video.twimg.com/ext_tw_video/11/720x720/a.mp4' },
      { url: 'https://video.twimg.com/ext_tw_video/12/1080x1080/b.mp4' },
    ] } } });
    eq('X 视频位次不受分辨率影响：第 1 段', (await getXVideoViaFx(root + '/video/1')).url?.split('/').at(-1), 'a.mp4');
    eq('X 视频位次不受分辨率影响：第 2 段', (await getXVideoViaFx(root + '/video/2')).url?.split('/').at(-1), 'b.mp4');
    const variantsOnly = ['a', 'b'].map(name => ({
      type: 'video', variants: [{ url: 'https://video.twimg.com/ext_tw_video/12/720x720/' + name + '.mp4' }],
    }));
    globalThis.fetch = async () => Response.json({ tweet: { media: { all: variantsOnly, videos: variantsOnly } } });
    for (const [i, item] of variantsOnly.entries()) {
      const picked = await getXVideoViaFx(root + '/video/' + (i + 1));
      eq('R14 X 只有 variants、没有主 URL 时保留媒体位次 ' + (i + 1), picked.url, item.variants[0].url);
    }
    const photo = { type: 'photo', url: 'https://pbs.twimg.com/media/p.jpg' };
    const movie = { type: 'video', url: 'https://video.twimg.com/ext_tw_video/12/1080x1080/b.mp4' };
    globalThis.fetch = async () => Response.json({ tweet: { media: { all: [photo, movie], photos: [photo], videos: [movie] } } });
    eq('X 第一位是照片时不能拿第二位的视频代替', (await getXVideoViaFx(root + '/video/1')).kind, 'none');
    eq('X 先图后视频时 /video/2 能取到唯一视频', (await getXVideoViaFx(root + '/video/2')).url, movie.url);
    globalThis.fetch = async (url) => String(url).includes('fxtwitter')
      ? new Response(null, { status: 503 })
      : Response.json({ code: 0, data: {} });
    eq('X 两路探测未成功时保留未知状态供自动回退', (await getXMediaViaFx(root)).kind, 'unavailable');
    globalThis.fetch = async (url) => String(url).includes('fxtwitter')
      ? new Response(null, { status: 503 })
      : Response.json({ code: 0, data: { '【视频1】': [{ url: 'https://video.twimg.com/tweet_video/source.mp4' }] } });
    eq('getxbot 的 X 原生动图继续标记 GIF', (await getXVideoViaFx(root)).video?.type, 'gif');
  } finally { globalThis.fetch = original; }
}

// ── ① 链接净化：QQ 的 @提及 / 卡片尾括号 / 中文标点都不许进 URL ──────────────
eq('B站短链带 @提及', sanitizeVideoUrl('https://b23.tv/gBQ3b5p@欧鲸鲸'), 'https://b23.tv/gBQ3b5p');
eq('X 链接带 @提及', sanitizeVideoUrl('https://x.com/Lisa55yg/status/2122356633929953700?a=mRhZ3Kd7xt6gYdujHSo&s=20@欧鲸鲸'),
  'https://x.com/Lisa55yg/status/2122356633929953700?a=mRhZ3Kd7xt6gYdujHSo&s=20');
eq('微博链接带右括号', sanitizeVideoUrl('https://weibo.com/7516679696/5366266200327086?sourceType=qq&featurecode=newtitle]'),
  'https://weibo.com/7516679696/5366266200327086?sourceType=qq&featurecode=newtitle');
eq('中文逗号截断', sanitizeVideoUrl('https://b23.tv/abc，看这个'), 'https://b23.tv/abc');
eq('无协议补全', sanitizeVideoUrl('b23.tv/abc'), 'https://b23.tv/abc');
eq('协议相对', sanitizeVideoUrl('//b23.tv/abc'), 'https://b23.tv/abc');
eq('完整播放页不动', sanitizeVideoUrl('https://www.bilibili.com/video/BV1wGsw6gE6Q/?share_source=copy_web&vd_source=25e155ff'),
  'https://www.bilibili.com/video/BV1wGsw6gE6Q/?share_source=copy_web&vd_source=25e155ff');
eq('非白名单域丢弃', sanitizeVideoUrl('https://example.com/v/1'), '');
eq('伪协议丢弃', sanitizeVideoUrl('javascript:alert(1)'), '');
eq('空串丢弃', sanitizeVideoUrl(''), '');
eq('B站专用白名单不放过多平台', sanitizeVideoUrl('https://www.douyin.com/video/123', { hosts: ['bilibili.com', 'b23.tv'] }), '');

// ── ② 抽取：文本与 QQ 结构化段都走同一条净化 ────────────────────────────────
const t1 = extractBiliUrls('看看这个 https://b23.tv/TYmTSty@欧鲸鲸 有意思');
ok('文本抽取净化', t1.length === 1 && t1[0] === 'https://b23.tv/TYmTSty', JSON.stringify(t1));
const segs = [{ type: 'json', data: { data: '{"jumpUrl":"https://b23.tv/xyz123@欧鲸鲸","app":"bilibili"}' } }];
const t2 = extractBiliUrlsFromSegments(segs);
ok('小程序段抽取净化', t2.length === 1 && t2[0] === 'https://b23.tv/xyz123', JSON.stringify(t2));
eq('去重', extractBiliUrls('https://b23.tv/same https://b23.tv/same').length, 1);
eq('非 B 站链接不误抽', extractBiliUrls('https://x.com/a/status/1').length, 0);
{
  const short = 'https://bili2233.cn/Ab3CdEf?p=2';
  const long = 'https://www.bilibili.com/video/BV1wGsw6gE6Q?p=2';
  const card = { app: 'com.tencent.miniapp_01', prompt: '[QQ小程序]演示', meta: { detail_1: {
    icon: 'https://open.gtimg.cn/open/app_icon/test.png', preview: 'https://i.example.test/preview.jpg',
    url: 'm.q.qq.com/a/s/demo', qqdocurl: short, desc: '转GIF https://x.com/demo/status/123',
  } } };
  for (const [type, payload] of [['json', JSON.stringify(card).replaceAll('/', '\\/')], ['ark', card]]) {
    const data = { data: payload };
    eq(type + ' 卡片选 qqdocurl', parseShareCard(data)?.url, short);
    eq(type + ' 卡片只提取目标地址', extractBiliUrlsFromSegments([{ type, data }]).join(), short);
    eq(type + ' 卡片标题不能触发其他平台', extractMultiPlatformVideoUrls(card.meta.detail_1.desc, [{ type, data }], sanitizeVideoUrl).length, 0);
  }
  eq('不把小程序图标交给模型', parseShareCard({ title: '分享', icon: 'https://img.test/icon.jpg' })?.url, '');
  eq('卡片 JSON 尾部无转义符', extractBiliUrlsFromSegments([{ type: 'json', data: { data: JSON.stringify({ jumpUrl: long }) } }]).join(), long);
  eq('旧短链保留分 P', extractBiliUrls('b23.tv/Test123?p=2').join(), 'https://b23.tv/Test123?p=2');
  eq('新短链识别为 B 站', ytdlpPlatform(short), 'bilibili');
  eq('短链识别指定分 P', biliPartNumber(short), 2);
  eq('短链分 P 单独去重', videoSourceId(short) !== videoSourceId(short.replace('p=2', 'p=3')), true);
  eq('伪域不匹配', extractBiliUrls('https://nobili2233.cn/abc https://bili2233.cn.example.org/x').length, 0);
  eq('伪域不进 B 站下载器', ytdlpPlatform('https://bili2233.cn.example.org/x'), '');
  eq('视频链接带 emoji 不会使整批抽取报错', extractBiliUrls(long + '&name=🐟 ' + short).length, 2);
  eq('抖音 JSON 卡片不带多余转义符', extractMultiPlatformVideoUrls('', [{ type: 'json', data: {
    data: JSON.stringify({ jumpUrl: 'https://v.douyin.com/example/' }),
  } }], sanitizeVideoUrl).join(), 'https://v.douyin.com/example/');
}
const manyBili = Array.from({ length: 6 }, (_, i) => `https://www.bilibili.com/video/BV1wGsw6gE${i}Q`).join(' ');
eq('单条消息中的 B 站链接提取不会在 3 条截断', extractBiliUrls(manyBili).length, 6);
const manyDyx = Array.from({ length: 6 }, (_, i) => `https://www.douyin.com/video/${9000000000000000000n + BigInt(i)}`).join(' ');
const dyxUrls = extractMultiPlatformVideoUrls(manyDyx, [], sanitizeVideoUrl);
eq('多平台抽取允许单条消息中的六个抖音链接进入批处理', dyxUrls.length, 6);
const segmentUrls = extractMultiPlatformVideoUrls('', [
  { type: 'json', data: { share: 'https://v.douyin.com/qe4kuKK7IVs/' } },
], sanitizeVideoUrl);
eq('抖音 QQ 卡片里的短链接也进入同一抽取器', segmentUrls[0], 'https://v.douyin.com/qe4kuKK7IVs/');
const startedBatch = [];
eq('消息链接批处理逐条启动全部不同链接', dispatchVideoLinkBatch(['a', 'b', 'a', 'c'], (url) => startedBatch.push(url)), 3);
eq('消息链接批处理顺序保留且去重', startedBatch.join(','), 'a,b,c');
const activeNow = 100000;
const restoredActive = restoreActiveVideoLinks([
  { key: 'group:1', lane: 'dyx', url: 'https://v.douyin.com/abc/', senderId: '7', at: activeNow - 1000, ids: ['douyin:123'], asGif: true },
  { key: 'group:1', lane: 'dyx', url: 'https://v.douyin.com/abc/', senderId: '7', at: activeNow - 1000, ids: ['douyin:123'] },
  { key: 'group:1', lane: 'dyx', url: 'https://v.douyin.com/sent/', at: activeNow - 1000, ids: ['douyin:sent'] },
  { key: 'group:1', lane: 'bili', url: 'https://b23.tv/old/', at: activeNow - 5000, ids: ['url:old'] },
  { key: 'group:1', lane: 'other', url: 'https://b23.tv/wrong/', at: activeNow - 1000 },
], { now: activeNow, ttlMs: 3000, protectedSources: new Set(['group:1|douyin:sent']) });
eq('重启只恢复 TTL 内、未被发送账本保护的活动抖音任务', restoredActive.length, 1);
ok('恢复保留原始链接、发送者与 GIF 意图', restoredActive[0]?.url === 'https://v.douyin.com/abc/'
  && restoredActive[0]?.senderId === '7' && restoredActive[0]?.asGif === true);
eq('QQ 回执未知的活动任务不会再次恢复执行', restoreActiveVideoLinks([
  { key: 'group:1', lane: 'dyx', url: 'https://v.douyin.com/uncertain/', at: activeNow - 1000, status: 'unconfirmed' },
], { now: activeNow, ttlMs: 3000 }).length, 0);

{
  const sent = [];
  const handedOff = [];
  await reportVideoJobFailure({
    error: new Error('目标作品没有播放地址'),
    url: 'https://v.douyin.com/qe4kuKK7IVs/',
    platform: '抖音',
    isDouyin: true,
    sendToQQ: async (message) => sent.push(message),
    handoff: async (...args) => handedOff.push(args),
  });
  ok('抖音处理异常会向群聊说明失败原因', sent.length === 1 && sent[0].includes('目标作品没有播放地址') && sent[0].includes('qe4kuKK7IVs'));
  eq('抖音异常不误走媒体交接', handedOff.length, 0);
  sent.length = 0;
  await reportVideoJobFailure({
    error: new Error('抖音详情页没有目标作品的播放地址（抓到 59 个接口）：该作品因权限限制或已被删除，抖音不提供播放地址'),
    url: 'https://www.douyin.com/video/7695290215321405035',
    platform: '抖音',
    isDouyin: true,
    sendToQQ: async (message) => sent.push(message),
    handoff: async (...args) => handedOff.push(args),
  });
  ok('群聊抖音失败回执保留明确的权限拒绝原因', sent.length === 1 && sent[0].includes('该作品因权限限制或已被删除，抖音不提供播放地址'));
  await reportVideoJobFailure({
    error: new Error('X 媒体暂不可用'),
    url: 'https://x.com/user/status/123',
    platform: 'X',
    isDouyin: false,
    sendToQQ: async () => {},
    handoff: async (...args) => handedOff.push(args),
  });
  eq('其他平台错误通过媒体交接留给会话处理', handedOff[0]?.join('|'), 'https://x.com/user/status/123|X|X 媒体暂不可用');
}

// ── ③ 源码不变量：防止以后又把修好的坑改回去 ────────────────────────────────
const bridge = fs.readFileSync(path.join(ROOT, 'src/bridge.js'), 'utf8');
const fileSend = fs.readFileSync(path.join(ROOT, 'src/media/file-send-route.js'), 'utf8');
const outbox = fs.readFileSync(path.join(ROOT, 'src/media/video-outbox.js'), 'utf8');
const workers = fs.readFileSync(path.join(ROOT, 'src/media/video-workers.js'), 'utf8');
ok('旧的先记账后干活函数已移除', !/function biliSenderAllowed/.test(bridge));
// 用模拟时钟走真实的认领、排队、失败回滚和限频定时器。
{
  const key = 'group:101';
  const tracker = createVideoDeliveryTracker();
  const first = Promise.withResolvers();
  const started = [];
  const persisted = [];
  const worker = async ({ item, fail }) => {
    started.push(item);
    if (started.length <= 2) {
      await first.promise;
      fail();
    }
  };
  const scheduler = createVideoDownloadScheduler({
    videoDelivery: tracker, workers: { bili: worker, dyx: worker },
    getLimits: () => ({ senderMaxPer10min: 1, senderWindowMin: 1 }),
    autoMediaAllowed: () => true, hasClipIntent: () => false,
    gifDeliveryPolicy: () => ({ format: 'gif' }), videoPlatformName: () => 'X',
    savePendingVideoV2: () => persisted.push(scheduler.snapshot()),
    ttlMs: 1800000, notifyVideoGate() {}, log() {},
  });
  const bili = 'https://www.bilibili.com/video/BV1wGsw6gE6Q?p=';
  const x = 'https://x.com/user/status/123456789/video/';
  const tick = () => new Promise(resolve => setImmediate(resolve));
  mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  try {
    eq('查询额度不占用次数', scheduler.videoSenderCheck(key, 42, 'bili').used, 0);
    ok('B站任务启动', scheduler.start(key, 'bili', bili + 1, 42));
    ok('同一发送者的多平台配额独立', scheduler.start(key, 'dyx', x + 1, 42));
    eq('两个通道均保存了在途任务', persisted.at(-1).active.length, 2);
    scheduler.start(key, 'bili', bili + 2, 42);
    scheduler.start(key, 'dyx', x + 2, 42, true);
    const queued = tracker.lookup(key, [videoSourceId(x + 2)]);
    eq('并发任务排队', persisted.at(-1).links.length, 2);
    eq('排队不占用额外额度', scheduler.videoSenderCheck(key, 42, 'dyx').used, 1);
    first.resolve();
    await tick();
    eq('失败后两通道退还额度并续跑', started.length, 4);
    ok('续跑复用原认领并保留 GIF', queued && started.some(item => item.delivery === queued && item.asGif));
    eq('完成后清除在途记录', persisted.at(-1).active.length, 0);
    mock.timers.tick(59999);
    eq('下载失败后 60 秒内冷却', scheduler.start(key, 'bili', bili + 1, 43), false);
    mock.timers.tick(1);
    ok('冷却到期可重新下载', scheduler.start(key, 'bili', bili + 1, 43));
    await tick();
    scheduler.start(key, 'dyx', x + 3, 42);
    await tick();
    scheduler.start(key, 'dyx', x + 4, 42);
    mock.timers.tick(25);
    eq('限频时保留排队链接', scheduler.snapshot().links.length, 1);
    mock.timers.tick(60000);
    await tick();
    eq('额度恢复后定时续跑', started.at(-1)?.url, x + 4);
    eq('续跑完成清空等待队列', scheduler.snapshot().links.length, 0);
  } finally {
    mock.timers.reset();
  }
}
ok('待发队列落盘', /function savePendingVideoV2/.test(outbox) && /function loadPendingVideoV2/.test(outbox));
ok('B站下载完成标记发送前必须确认音轨（GIF 除外）', /r\.requireAudio = !asGif/.test(workers) && /requireAudio: !asGif/.test(workers));
ok('旧版 B 站待发队列根据来源指纹或文件名补上音轨校验（GIF 除外）', /ids\.some\(\(id\) => String\(id\)\.startsWith\('bili:'\)\)[\s\S]{0,320}requireAudio: biliSource \? !it\.asGif : it\.requireAudio === true/.test(outbox));
ok('本地 B 站缓存文件发视频段前也确认音轨', /const isBiliCache = \/\^\(\?:b23_\|bili_\)\/i\.test\(path\.basename\(abs\)\) \|\| \/\^BV/.test(fileSend)
  && /sendVideoToQQ\(key, abs, \{ urls: sourceUrl \? \[sourceUrl\] : \[\], requireAudio: isBiliCache \}\)/.test(fileSend));
ok('入队即落盘', /biliPending\.set\(key, list\);\s*savePendingVideoV2\(\)/.test(outbox));
ok('冷启动与重连不依赖群内新消息', /restoreVoiceOutboxWhenReady\(\);\s*resumeVideoWorkV2\(\)/.test(bridge));
ok('潜水下载后立即进入发送流程', ['bili','dyx'].every(lane => workers.includes("await sendReadyVideo(key, '" + lane + "', r, delivery)")));
ok('过期队列会丢弃且留下日志', /待发视频过期丢弃/.test(outbox));
ok('两个下载入口接入同一调度器', ['bili', 'dyx'].every(lane => bridge.includes("downloads.start(key, '" + lane + "'")));
ok('成品交接与下载快照共用 v3 文件', outbox.includes('downloads.detach(key, lane, delivery)')
  && outbox.includes('downloads.snapshot()') && outbox.includes('version: 3, items, links, active'));
ok('重启恢复只重新排队活动下载，QQ 已发送或未确认记录会阻止恢复',
  /restoreActiveVideoLinks\(data\?\.active/.test(outbox)
  && /\['sending', 'sent', 'fallback', 'unconfirmed'\]\.includes\(row\?\.status\)/.test(outbox)
  && /!\['queued', 'processing'\]\.includes\(item\.status\)/.test(fs.readFileSync(path.join(ROOT, 'src/video-link-batch.js'), 'utf8'))
  && /已恢复重启中断的视频下载任务/.test(outbox));
const mediaDelivery = fs.readFileSync(path.join(ROOT, 'src/media-delivery.js'), 'utf8');
ok('QQ 提交前标记成品正在发送', /pending\.status = 'sending';\s*savePending\(\{ immediate: true \}\)/.test(mediaDelivery)
  && /savePending: savePendingVideoV2/.test(bridge));
{
  let clock = 1_700_000_000_000;
  const ledger = createVideoDeliveryTracker({ now: () => clock });
  const ids = ['bili:fixture:1'];
  const { record } = ledger.claim('group:1', ids, 'sending');
  clock += 30000;
  ledger.finish(record, { status: 'unconfirmed', format: 'video' });
  clock += 10 * 60000 - 1;
  eq('从回执未确认时起，10 分钟内仍阻止换 GIF 重试', ledger.lookup('group:1', ids, null, { format: 'gif' })?.status, 'unconfirmed');
  clock++;
  ok('10 分钟后允许用户重新提交相同视频', !!ledger.claim('group:1', ids, 'processing').record);
  const queuedIds = ['queued-video:retention-fixture', 'bili:fixture:2'];
  const queued = ledger.claim('group:1', queuedIds, 'sending').record;
  ledger.finish(queued, { status: 'unconfirmed', format: 'video' });
  clock += 10 * 60000;
  eq('过期的恢复凭据不再阻止用户主动重发', ledger.lookup('group:1', queuedIds), undefined);
  ok('恢复凭据过期后仍可正常领取', !!ledger.claim('group:1', queuedIds, 'processing').record);
}
ok('B站及多平台入站入口批量启动提取的全部链接',
  /dispatchVideoLinkBatch\(urls, \(url\) => startBiliVideoJob/.test(bridge)
  && /dispatchVideoLinkBatch\(urls, \(url\) => startDyxVideoJob/.test(bridge));
ok('下载处理抛异常时用户可见失败反馈，抖音拒绝不会只留日志',
  /B站视频处理时出了问题/.test(workers)
  && /抖音视频处理时出了问题/.test(fs.readFileSync(path.join(ROOT, 'src/video-link-batch.js'), 'utf8'))
  && /reportVideoJobFailure\(\{[\s\S]{0,500}?isDouyin: isDouyinUrl\(url\)/.test(workers)
  && /handoff: \(failedUrl, failedPlatform, reason\) => handoffMediaToAgentV2\(key, failedUrl, failedPlatform, reason\)/.test(workers));
ok('抖音明确下载失败也沿用 QQ 可见反馈路径', /if \(!got\.ok\) \{[\s\S]{0,700}?reportVideoJobFailure\(\{[\s\S]{0,300}?isDouyin: isDouyinUrl\(url\)/.test(workers));
ok('抖音直取异常保留可读原因', workers.includes('抖音接口出错，未取得指定作品'));
eq('抖音全部直链失败返回错误而非未定义变量异常', /uniq\.length/.test(fs.readFileSync(path.join(ROOT, 'src/douyin.js'), 'utf8')), false);
ok('不再依赖聊天唤醒窗口', !/biliIsAwake|biliAwakeUntil|awakeWindowMin/.test(bridge + workers + outbox));

const dyx = fs.readFileSync(path.join(ROOT, 'src/dyx-video.js'), 'utf8');
ok('输入框改轮询等待', /function waitInputReady/.test(dyx));
ok('识别 Cloudflare 挑战页', /challenge-form/.test(dyx) && /stage: 'challenge'/.test(dyx));
ok('解析带退避重试', /function parseMetaRetry/.test(dyx) && /stage === 'challenge' \|\| last\.stage === 'timeout'/.test(dyx));
ok('解析超时缩短到 45s', /parseMs: 45000/.test(dyx));

// ── 输出 ────────────────────────────────────────────────────────────────
// ── ④ 2026-11-19 非B站优化：yt-dlp 优先 + 抖音图文识别 ──
eq('yt-dlp 认微博', ytdlpPlatform('https://weibo.com/7516679696/1'), 'weibo');
eq('yt-dlp 认X', ytdlpPlatform('https://x.com/a/status/1'), 'x');
eq('yt-dlp 认TikTok', ytdlpPlatform('https://www.tiktok.com/@a/video/1'), 'tiktok');
eq('yt-dlp 认Reddit', ytdlpPlatform('https://www.reddit.com/r/a/comments/x'), 'reddit');
eq('yt-dlp 不认快手（无原生提取器）', ytdlpPlatform('https://v.kuaishou.com/x'), '');
eq('yt-dlp 不认小红书', ytdlpPlatform('https://www.xiaohongshu.com/x'), '');
eq('抖音图文判定 note', douyinPostKind('https://www.douyin.com/note/1'), 'note');
eq('抖音图文判定 slides', douyinPostKind('https://www.douyin.com/slides/1'), 'slides');
eq('抖音视频判定 video', douyinPostKind('https://www.douyin.com/video/1'), 'video');
const multiPlatform = workers.slice(workers.indexOf('async function runDyxDownload('));
const directDownload = multiPlatform.indexOf('downloadWithYtDlp(url');
ok('yt-dlp 调用排在第三方站之前', directDownload >= 0 && directDownload < multiPlatform.indexOf('fetchVideoViaDyx(url'));
ok('抖音分支识别图文并取图', multiPlatform.includes('douyinPostKind(finalUrl)') && multiPlatform.includes('downloadDouyinImages(finalUrl'));
ok('抖音真视频走 finalUrl', multiPlatform.includes('downloadDouyinVideo(finalUrl'));
ok('cookie 别名含 x.txt', bridge.includes("['x.com', ['x.txt']]"));

// ── ⑤ 发送状态与恢复 ───────────────────────────────────────────────────────
const regular = 'https://www.bilibili.com/video/BV1wGsw6gE6Q';
const trackId = videoSourceId(regular);
eq('B站分享参数不改变视频身份', videoSourceId(regular + '?p=1&share_source=copy'), trackId);
eq('真实 BV 号完整识别', videoSourceId(regular), 'bili:BV1wGsw6gE6Q:1');
eq('非标准长度的 BV 字符串回落完整 URL 指纹，避免前缀碰撞', videoSourceId('https://www.bilibili.com/video/BV1wGsw6gE6Q-extra') !== trackId, true);
ok('分集仍各有身份', videoSourceId(regular + '?p=2') !== trackId);
ok('X 帖子首页不能假定和第一位媒体是同一视频', videoSourceId('https://twitter.com/user/status/1234?s=20') !== videoSourceId('https://x.com/user/status/1234/video/1'));
ok('不同视频位次有各自身份', videoSourceId('https://x.com/user/status/1234/video/1') !== videoSourceId('https://x.com/user/status/1234/video/2'));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-video-delivery-'));
try {
  const opts = { file: path.join(tmp, 'delivery.json'), write: (file, rows) => fs.writeFileSync(file, JSON.stringify(rows)) };
  const tracker = createVideoDeliveryTracker(opts);
  const queued = tracker.claim('group:1', [trackId], 'queued').record;
  eq('同会话第二次领取会看到排队', tracker.claim('group:1', [trackId], 'sending').existing?.status, 'queued');
  const other = tracker.claim('group:2', [trackId], 'sending').record;
  ok('另一个会话可以独立发送', !!other);
  tracker.finish(other, { status: 'failed' });
  ok('明确失败可重新领取', !!tracker.claim('group:2', [trackId], 'sending').record);
  tracker.claim('group:1', [trackId, 'file:123'], 'sending', queued);
  tracker.remember('group:1', 'file:gif', [trackId]);
  const recovered = createVideoDeliveryTracker(opts);
  eq('中断重启后仍保护未确认的发送', recovered.lookup('group:1', ['file:123'])?.status, 'unconfirmed');
  eq('另存 GIF 可在重启后关联原视频', recovered.sourceIds('group:1', 'file:gif')[0], trackId);
  tracker.finish(queued, { status: 'fallback', format: 'gif', messageId: 98 });
  eq('已发替代预览的结果可恢复', createVideoDeliveryTracker(opts).lookup('group:1', [trackId])?.status, 'fallback');

  const clipOpts = { ...opts, file: path.join(tmp, 'delivery-clips.json') };
  const clipTracker = createVideoDeliveryTracker(clipOpts);
  const variantA = videoClipVariantId(trackId, { startSec: 0, seconds: 10 });
  const variantB = videoClipVariantId(trackId, { startSec: 10, seconds: 10 });
  const clipA = clipTracker.claimVariant('group:1', [variantA], [trackId], 'processing').record;
  const clipAFileId = 'file:' + 'a'.repeat(64);
  clipTracker.remember('group:1', clipAFileId, [variantA]);
  clipTracker.finish(clipA, { status: 'sent', format: 'video', messageId: 99 });
  const clipB = clipTracker.claimVariant('group:1', [variantB], [trackId], 'processing');
  ok('同来源不同片段有独立身份', !!clipB.record && !clipB.existing);
  eq('已记账的片段文件可与片段变体关联', clipTracker.sourceIds('group:1', clipAFileId)[0], variantA);
  clipTracker.finish(clipB.record, { status: 'sent', format: 'video', messageId: 100 });
  eq('同一片段发送后仍按变体身份去重', clipTracker.claimVariant('group:1', [variantA], [trackId], 'processing').existing?.status, 'sent');
  const clipC = clipTracker.claimVariant('group:1', [videoClipVariantId(trackId, { startSec: 20, seconds: 10 })], [trackId], 'processing').record;
  eq('后续不同片段不因前一片段的来源锁被误判重复', clipTracker.claim('group:1', [clipC.variantId], 'sending', clipC).record?.status, 'sending');
  clipTracker.finish(clipC, { status: 'sent', format: 'video', messageId: 101 });
  eq('已发过片段后自动整条来源视频仍受保护', clipTracker.claim('group:1', [trackId], 'sending').existing?.status, 'sent');
  const activeSource = 'bili:BVactive1234:1';
  const activeVariant = videoClipVariantId(activeSource, { startSec: 30, seconds: 5 });
  const activeClip = clipTracker.claimVariant('group:1', [activeVariant], [activeSource], 'processing').record;
  eq('活动裁剪的来源锁也能阻止并发普通视频抢发', clipTracker.claim('group:1', [activeSource], 'sending').existing?.status, 'processing');
  clipTracker.finish(activeClip, { status: 'failed' });

  const intentSource = 'bili:BVclipintent1234:1';
  clipTracker.claim('group:1', [intentSource], 'queued');
  const intent = clipTracker.claimClipIntent('group:1', intentSource);
  ok('裁剪意图先撤销尚未发送的整条视频队列占位', !!intent.record && intent.superseded === 1);
  eq('裁剪意图没有沿用待发整条视频身份', clipTracker.claimVariant('group:1', [
    videoClipVariantId(intentSource, { startSec: 0, seconds: 10 }),
  ], [intentSource], 'processing').record?.variantId?.startsWith('clip:'), true);
  const intentReserved = clipTracker;
  ok('正在裁剪期间其他自动路径不能重新占用整条来源', intentReserved.claim('group:1', [intentSource], 'processing').existing?.variantId?.startsWith('clip:'));

  const uncertainSource = 'bili:BVuncertain1234:1';
  const uncertainVariant = videoClipVariantId(uncertainSource, { startSec: 5, seconds: 10 });
  const interruptedClip = clipTracker.claimVariant('group:1', [uncertainVariant], [uncertainSource], 'sending').record;
  const recoveredClips = createVideoDeliveryTracker(clipOpts);
  eq('重启后裁剪发送中的来源锁恢复为未确认', recoveredClips.lookup('group:1', [uncertainSource])?.status, 'unconfirmed');
  eq('回执未确认时不同时间段也必须先核对', recoveredClips.claimVariant('group:1', [
    videoClipVariantId(uncertainSource, { startSec: 20, seconds: 5 }),
  ], [uncertainSource], 'processing').existing?.status, 'unconfirmed');
  eq('回执未确认来源可直接命中本地文件发送预检', recoveredClips.pendingFor('group:1', [uncertainSource])?.status, 'unconfirmed');
  void interruptedClip;
} finally {
  fs.unlinkSync(path.join(tmp, 'delivery.json'));
  fs.unlinkSync(path.join(tmp, 'delivery-clips.json'));
  fs.rmdirSync(tmp);
}

const handoffPrompt = fs.readFileSync(path.join(ROOT, 'src/group-wake-prompt.js'), 'utf8');
const safeTools = fs.readFileSync(path.join(ROOT, 'src/mcp-snowluma-safe.js'), 'utf8');
ok('未确认自动回传先核对会话，单独保存不触发发送', handoffPrompt.includes('避免再次手动发送') && handoffPrompt.includes('回执未确认先核对本会话消息') && handoffPrompt.includes('qq_save_media_url 只保存'));
ok('X tweet_video MP4 被明确标为动图素材并转 GIF', /video\.twimg\.com\/tweet_video\/\*\.mp4 是动图素材/.test(handoffPrompt)
  && /tweet_video\/\*\.mp4 属于动图素材，应先用 qq_video_to_gif 转为 GIF/.test(safeTools));

console.log('通过 ' + pass + ' 项');
if (fails.length) {
  console.log('失败 ' + fails.length + ' 项：');
  for (const f of fails) console.log('  ✗ ' + f);
  process.exit(1);
}
console.log('全部通过 ✅');
