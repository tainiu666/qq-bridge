// 视频链接回传链路：净化/抽取/关键不变量回归。
// 跑法：node scripts/test-video-link-chain.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sanitizeVideoUrl, extractBiliUrls, extractBiliUrlsFromSegments } from '../src/bili-video.js';
import { ytdlpPlatform } from '../src/ytdlp-video.js';
import { douyinPostKind } from '../src/douyin.js';
import { createVideoDeliveryTracker, videoSourceId } from '../src/video-delivery.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

let pass = 0;
const fails = [];
function ok(name, cond, extra) {
  if (cond) { pass++; return; }
  fails.push(name + (extra ? ' → ' + extra : ''));
}
function eq(name, got, want) { ok(name, got === want, 'got=' + JSON.stringify(got) + ' want=' + JSON.stringify(want)); }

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

// ── ③ 源码不变量：防止以后又把修好的坑改回去 ────────────────────────────────
const bridge = fs.readFileSync(path.join(ROOT, 'src/bridge.js'), 'utf8');
ok('旧的先记账后干活函数已移除', !/function biliSenderAllowed/.test(bridge));
ok('配额改成两段式', /function videoSenderCheck/.test(bridge) && /function videoSenderCommit/.test(bridge));
ok('B站任务在配额检查后才 commit',
  /const gate = videoSenderCheck\(key, senderId, 'bili'\)[\s\S]{0,400}?videoSenderCommit\(key, senderId, 'bili'\)/.test(bridge));
ok('多平台任务在配额检查后才 commit',
  /const gate = videoSenderCheck\(key, senderId, 'dyx'\)[\s\S]{0,400}?videoSenderCommit\(key, senderId, 'dyx'\)/.test(bridge));
ok('bili 与 dyx 配额分桶', /key\) \+ '\|' \+ String\(lane/.test(bridge));
ok('待发队列落盘', /function savePendingVideoV2/.test(bridge) && /function loadPendingVideoV2/.test(bridge));
ok('入队即落盘', /biliPending\.set\(key, list\);\s*savePendingVideoV2\(\)/.test(bridge));
ok('入站补发钩子已挂到入站路径', /tryFlushPendingOnInboundV2\(key\)/.test(bridge));
ok('唤醒时加载落盘队列', /function noteBiliWakeV2\(key\) \{[\s\S]{0,200}?ensurePendingVideoLoaded\(\)/.test(bridge));
ok('过期丢弃会上报', /待发视频过期丢弃/.test(bridge) && /先不发了/.test(bridge));
ok('并发命中改排队', /function videoLinkPush/.test(bridge) && /function drainVideoLinkQueue/.test(bridge));
ok('两条链路都在 finally 里续跑队列',
  /biliBusy\.delete\(key\);[\s\S]{0,200}?drainVideoLinkQueue\(key, 'bili'\)/.test(bridge) &&
  /dyxBusy\.delete\(key\);[\s\S]{0,200}?drainVideoLinkQueue\(key, 'dyx'\)/.test(bridge));
ok('下载失败清除分会话的去重占位', /biliRecent\.delete\(vid\)/.test(bridge) && /dyxRecent\.delete\(jobId\)/.test(bridge));
ok('失败进 60 秒冷却', /VIDEO_FAIL_COOLDOWN_MS/.test(bridge) && /videoFailCooldown\.set/.test(bridge));
ok('醒着窗口可配且默认 15 分钟', /awakeWindowMin/.test(bridge) && /BILI_AWAKE_WINDOW_MS = 15 \* 60 \* 1000/.test(bridge));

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
ok('yt-dlp 调用排在第三方站之前', bridge.indexOf('downloadWithYtDlp(url') > -1 && bridge.indexOf('downloadWithYtDlp(url') < bridge.indexOf('fetchVideoViaDyx(url'));
ok('抖音分支识别图文并取图', bridge.includes('douyinPostKind(finalUrl)') && bridge.includes('downloadDouyinImages'));
ok('抖音真视频走 finalUrl', bridge.includes('downloadDouyinVideo(finalUrl'));
ok('cookie 别名含 x.txt', bridge.includes("['x.com', ['x.txt']]"));

// ── ⑤ 发送状态与恢复 ───────────────────────────────────────────────────────
const regular = 'https://www.bilibili.com/video/BV1wGsw6gE6Q';
const trackId = videoSourceId(regular);
eq('B站分享参数不改变视频身份', videoSourceId(regular + '?p=1&share_source=copy'), trackId);
ok('分集仍各有身份', videoSourceId(regular + '?p=2') !== trackId);
eq('X 已知同一推文和第一段视频链接归并', videoSourceId('https://twitter.com/user/status/1234?s=20'), videoSourceId('https://x.com/user/status/1234/video/1'));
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
} finally {
  fs.unlinkSync(path.join(tmp, 'delivery.json'));
  fs.rmdirSync(tmp);
}

console.log('通过 ' + pass + ' 项');
if (fails.length) {
  console.log('失败 ' + fails.length + ' 项：');
  for (const f of fails) console.log('  ✗ ' + f);
  process.exit(1);
}
console.log('全部通过 ✅');
