// QQ 媒体发送回归（离线、合成数据，不发真实 QQ、不跑真实 ffmpeg）：
//   ① 链接净化不再把紧贴的中文当查询参数编码（&s=20发GIF），正常分享参数/分集/百分号编码不受影响；
//   ② 显式「发GIF/转GIF」意图识别与否定/提问排除；
//   ③ 降档计划：首档=请求上限、后续三维都 ≤ 请求、最后一档=真最小档、4s/3s 不会被截掉；
//   ④ 转码失败分档：启动失败/输入坏 ≠ 超限；小 GIF 也算有效（按签名不按体积）；输出路径并发唯一；
//   ⑤ X 图集续发账本：只补没试过或明确失败的图，QQ 未确认单独统计；会话+消息ID 复合键、负数 id 合法；
//   ⑥ 源码不变量：意图贯穿下载/队列/补发，失败文案固定（不外泄 stderr/路径/URL），视频不交图片通道；
//   ⑦ 桥接 VM 夹具：新桥接依赖由本文件用 globals 注入，不改只读 support（缺依赖时跳过并说明）。
// 跑法：node scripts/test-qq-media-send.mjs
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { createAlbumDelivery } from '../src/album-delivery.js';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sanitizeVideoUrl, extractBiliUrls, makeVideoThumb, videoThumbArgs, THUMB_MIN_BYTES, encodeRawCjk } from '../src/bili-video.js';
import {
  detectGifIntent, normalizeGifOptions, videoToGif, classifyGifFailure, gifLadderPlan,
  gifFailureReason, gifFailureText, GIF_DEFAULTS
} from '../src/video-gif.js';
import { createVideoDeliveryTracker, videoSourceId, albumUrlHash, imageReceiptStatus } from '../src/video-delivery.js';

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

const X_LINK = 'https://x.com/Lisa55yg/status/2122356633929953700?a=mRhZ3Kd7xt6gYdujHSo&s=20';
const stepIs = (s, width, fps, seconds) => !!s && s.width === width && s.fps === fps && s.seconds === seconds;

// ── ① 净化：中文紧贴链接 ────────────────────────────────────────────────
eq('18:12 复现：&s=20发GIF 只留查询串', sanitizeVideoUrl(X_LINK + '发GIF'), X_LINK);
eq('紧贴「转成GIF」同样只留查询串', sanitizeVideoUrl(X_LINK + '转成GIF'), X_LINK);
eq('紧贴中文标点仍按标点截断', sanitizeVideoUrl(X_LINK + '，看这个'), X_LINK);
eq('紧贴「发GIF」与干净链接同一视频身份',
  videoSourceId(sanitizeVideoUrl(X_LINK + '发GIF')), videoSourceId(X_LINK));
eq('分享参数原样保留', sanitizeVideoUrl('https://www.bilibili.com/video/BV1wGsw6gE6Q/?share_source=copy_web&vd_source=25e155ff'),
  'https://www.bilibili.com/video/BV1wGsw6gE6Q/?share_source=copy_web&vd_source=25e155ff');
eq('分集参数保留', sanitizeVideoUrl('https://www.bilibili.com/video/BV1wGsw6gE6Q/?p=2'), 'https://www.bilibili.com/video/BV1wGsw6gE6Q/?p=2');
const encoded = 'https://x.com/u/status/2122356633929953700?q=%E5%8F%91GIF';
eq('百分号编码内容不被截断', sanitizeVideoUrl(encoded), encoded);
eq('X 查询串结尾 s=20 保留', sanitizeVideoUrl(X_LINK), X_LINK);
eq('非 URL 文本不产生链接', sanitizeVideoUrl('发GIF'), '');
const extracted = extractBiliUrls('看这个 https://b23.tv/TYmTSty@name 发GIF');
ok('文本抽取仍只出链接本身', extracted.length === 1 && extracted[0] === 'https://b23.tv/TYmTSty', JSON.stringify(extracted));

// ── ①-b 净化不能全切中文：只有明确指令才切，合法中文查询值照常编码 ───────
const CJK_Q = 'https://www.bilibili.com/video/BV1wGsw6gE6Q/?q=你好世界';
eq('合法中文查询值被百分号编码而不是切掉', sanitizeVideoUrl(CJK_Q), 'https://www.bilibili.com/video/BV1wGsw6gE6Q/?q=%E4%BD%A0%E5%A5%BD%E4%B8%96%E7%95%8C');
eq('已编码内容原样保留', encodeRawCjk('a=%E5%8F%91gif'), 'a=%E5%8F%91gif');
eq('未编码中文按 UTF-8 编码', encodeRawCjk('q=你好'), 'q=%E4%BD%A0%E5%A5%BD');
for (const suffix of ['发GIF', '转成GIF', '发视频', '图集', '都发', '发个动图']) {
  ok('明确指令后缀被切掉：' + suffix, sanitizeVideoUrl(X_LINK + suffix) === X_LINK, sanitizeVideoUrl(X_LINK + suffix));
}
ok('非指令中文不被当成脏尾巴切掉', sanitizeVideoUrl(X_LINK + '好看').includes('%E5%A5%BD%E7%9C%8B'), sanitizeVideoUrl(X_LINK + '好看'));
// ── ② 「发GIF/转GIF」意图 ───────────────────────────────────────────────
for (const yes of ['发GIF', '发gif', '转GIF', '转成GIF', '发个动图', '发我一张动图', '发我个GIF', '做成 GIF', 'GIF发一下', '&s=20发GIF', '这条转 GIF 发', '别发视频只发GIF', '不要视频只要GIF']) {
  ok('识别显式 GIF 意图：' + yes, detectGifIntent(yes));
}
for (const no of ['别发GIF', '不要转GIF', '不用GIF', '这视频有GIF吗', 'GIF是什么', '转GIF要多久', '能发GIF吗', '可以转成动图吗', '普通分享', '', '这个视频不错', '别给我发GIF', '不要给我转GIF', '不用帮我转GIF', '别把这条转成GIF', '别把视频转成GIF', '能不能转个GIF', '可以发个GIF吗？', '可以发GIF吗？谢谢', '能把这条转成GIF吗', '这条能转成GIF吗', '能不能帮我转个GIF', '别发个GIF']) {
  ok('不误判：' + (no || '（空串）'), !detectGifIntent(no));
}
ok('默认 GIF 参数没被改坏', GIF_DEFAULTS.width === 480 && GIF_DEFAULTS.fps === 12 && GIF_DEFAULTS.maxBytes === 6 * 1024 * 1024);
ok('默认带总时长预算', Number(GIF_DEFAULTS.totalTimeoutMs) >= 60000);

// ── ③ 降档计划：首档=请求、后续不超、末档=真最小 ───────────────────────
const planDefault = gifLadderPlan({});
eq('首档严格等于请求上限（480/12/8）', JSON.stringify(planDefault[0]), JSON.stringify({ width: 480, fps: 12, seconds: 8 }));
ok('所有档三维都不超过请求', planDefault.every((s) => s.width <= 480 && s.fps <= 12 && s.seconds <= 8), JSON.stringify(planDefault));
eq('末档是全局最小档（256/6/3）', JSON.stringify(planDefault.at(-1)), JSON.stringify({ width: 256, fps: 6, seconds: 3 }));
ok('计划里确实有 4s 档', planDefault.some((s) => s.seconds === 4), JSON.stringify(planDefault.map((s) => s.seconds)));
ok('计划里确实有 3s 档', planDefault.some((s) => s.seconds === 3));
ok('档数有限且能跑完（≤12）', planDefault.length <= 12 && planDefault.length >= 5, 'len=' + planDefault.length);
ok('计划单调：秒数不升、fps 不升、宽度不升',
  planDefault.every((s, i) => i === 0 || (s.seconds <= planDefault[i - 1].seconds && s.fps <= planDefault[i - 1].fps && s.width <= planDefault[i - 1].width)));
const planLow = gifLadderPlan({ width: 200, fps: 6, maxSeconds: 3 });
eq('width<256 时不反向升档（首档=请求）', JSON.stringify(planLow[0]), JSON.stringify({ width: 200, fps: 6, seconds: 3 }));
ok('width<256 时所有档都 ≤200', planLow.every((s) => s.width <= 200), JSON.stringify(planLow));
eq('width<256 时末档就是请求值', JSON.stringify(planLow.at(-1)), JSON.stringify({ width: 200, fps: 6, seconds: 3 }));
const planMid = gifLadderPlan({ width: 320, fps: 8, maxSeconds: 4 });
ok('中等请求：所有档 ≤320/8/4', planMid.every((s) => s.width <= 320 && s.fps <= 8 && s.seconds <= 4), JSON.stringify(planMid));
eq('中等请求：首档=请求', JSON.stringify(planMid[0]), JSON.stringify({ width: 320, fps: 8, seconds: 4 }));
eq('中等请求：末档=真最小档', JSON.stringify(planMid.at(-1)), JSON.stringify({ width: 256, fps: 6, seconds: 3 }));
const norm = normalizeGifOptions({ fps: 99, width: 481, maxSeconds: 100, startSec: -3 });
ok('参数越界只夹紧不炸', norm.fps === 30 && norm.width === 480 && norm.maxSeconds === 30 && norm.startSec === 0, JSON.stringify(norm));

// ── ④ 转码执行：小 GIF 有效、超限跑到底、并发路径唯一 ─────────────────
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-media-send-'));
const outDir = path.join(tmp, 'gif');
fs.mkdirSync(outDir, { recursive: true });
const inputFile = path.join(tmp, 'clip.mp4');
fs.writeFileSync(inputFile, Buffer.alloc(4096, 7));
const fakeProbe = async () => 12;
const fakeFfmpeg = path.join(tmp, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
fs.writeFileSync(fakeFfmpeg, 'binary-placeholder');
const TINY_GIF = Buffer.concat([Buffer.from('GIF89a', 'ascii'), Buffer.alloc(38)]);
const baseOpts = { dir: outDir, ffmpegPath: fakeFfmpeg, probe: fakeProbe };

try {
  const spawnFail = await videoToGif(inputFile, {
    ...baseOpts,
    run: async () => ({ ok: false, spawnFailed: true, stderr: '', error: 'spawn ffmpeg ENOENT' })
  });
  eq('ffmpeg 起不来 → stage=ffmpeg', spawnFail.stage, 'ffmpeg');
  eq('ffmpeg 起不来不逐档空转（只试 1 次）', spawnFail.attempts, 1);
  ok('ffmpeg 起不来的报错不再说成超限', !/超过/.test(String(spawnFail.error)) && /ffmpeg/.test(String(spawnFail.error)), spawnFail.error);
  eq('spawnFailed 归类为 ffmpeg', classifyGifFailure({ spawnFailed: true }), 'ffmpeg');
  eq('输入坏归类为 input', classifyGifFailure({ stderr: 'Invalid data found when processing input' }), 'input');

  const inputBad = await videoToGif(inputFile, {
    ...baseOpts,
    run: async () => ({ ok: false, stderr: 'Error opening input: No such file or directory', error: 'ffmpeg 退出码 1' })
  });
  eq('输入坏 → stage=input', inputBad.stage, 'input');
  eq('输入坏不逐档空转（只试 1 次）', inputBad.attempts, 1);
  ok('输入坏的报错不冒充超限', !/超过 \d+MB/.test(String(inputBad.error)), inputBad.error);

  // 小 GIF（44 字节）也是有效产物：不按体积判空
  const tiny = await videoToGif(inputFile, { ...baseOpts, run: async (ff, args) => { fs.writeFileSync(args.at(-1), TINY_GIF); return { ok: true }; } });
  ok('44 字节的合法 GIF 判成功', tiny.ok === true && tiny.bytes === 44, JSON.stringify({ ok: tiny.ok, bytes: tiny.bytes, stage: tiny.stage }));
  eq('小 GIF 只跑第一档', tiny.attempts, 1);
  eq('成功时宽度=请求值', tiny.width, 480);

  // 产物不是 GIF：不许当成成功，也不许报「超限」
  const notGif = await videoToGif(inputFile, { ...baseOpts, run: async (ff, args) => { fs.writeFileSync(args.at(-1), Buffer.from('this is not a gif')); return { ok: true }; } });
  eq('非 GIF 产物 → stage=bad-output', notGif.stage, 'bad-output');
  ok('非 GIF 产物不冒充超限', !/超过/.test(String(notGif.error)), notGif.error);

  const minimum = { ...baseOpts, width: 256, fps: 6, maxSeconds: 3, maxBytes: 65536 };
  const timedOut = { ok: false, stderr: '', error: 'ffmpeg 超时（90s）' };
  const single = await videoToGif(inputFile, { ...minimum, run: async () => timedOut });
  eq('R23 唯一档超时应报告 timeout', single.stage, 'timeout');
  for (const stage of ['timeout', 'bad-output']) {
    let attempts = 0;
    const result = await videoToGif(inputFile, {
      ...minimum, width: 320,
      run: async (_ff, args) => {
        if (++attempts === 1) {
          fs.writeFileSync(args.at(-1), Buffer.concat([TINY_GIF, Buffer.alloc(65536)]));
        } else if (stage === 'timeout') return timedOut;
        else fs.writeFileSync(args.at(-1), 'broken');
        return { ok: true };
      },
    });
    eq('R26 首档超限后尝试最小档 ' + stage, attempts, 2);
    const defect = stage === 'timeout' ? 'R23/R26' : 'R26';
    eq(defect + ' 首档超限、末档 ' + stage + ' 时保留末档原因', result.stage, stage);
  }

  const budgets = [];
  await videoToGif(inputFile, {
    ...minimum, timeoutMs: 90000, totalTimeoutMs: 10000,
    run: async (_ff, _args, timeoutMs) => { budgets.push(timeoutMs); return timedOut; },
  });
  ok('R27 每档超时不能超过总预算 10000ms', budgets.length === 1 && budgets[0] > 0 && budgets[0] <= 10000, JSON.stringify(budgets));

  // 真超限：必须真的跑到最小档才报「最小档仍超过」
  const seenSteps = [];
  const overSize = await videoToGif(inputFile, {
    ...baseOpts,
    maxBytes: 1024 * 1024,
    run: async (ff, args) => {
      const joined = args.join(' ');
      seenSteps.push({
        bounded: args.indexOf('-t') < args.indexOf('-i') && args.lastIndexOf('-t') > args.indexOf('-i')
          && args[args.indexOf('-t') + 1] === args[args.lastIndexOf('-t') + 1],
        fps: Number(/fps=(\d+)/.exec(joined)?.[1] || 0),
        width: Number(/scale=(\d+):/.exec(joined)?.[1] || 0),
        seconds: Number(args[args.indexOf('-t') + 1] || 0)
      });
      fs.writeFileSync(args.at(-1), Buffer.concat([Buffer.from('GIF89a', 'ascii'), Buffer.alloc(2 * 1024 * 1024, 1)]));
      return { ok: true };
    }
  });
  eq('真超限 → stage=too-large', overSize.stage, 'too-large');
  ok('每档只解码目标片段并限制输出时长', seenSteps.every(step => step.bounded));
  ok('超限报错写明最小档与体积', /最小档/.test(String(overSize.error)) && /超过 1MB/.test(String(overSize.error)), overSize.error);
  eq('超限跑完整个计划（10 档）', overSize.attempts, planDefault.length);
  ok('第一档就是请求上限', stepIs(seenSteps[0], 480, 12, 8), JSON.stringify(seenSteps[0]));
  ok('最后一档就是最小档', stepIs(seenSteps.at(-1), 256, 6, 3), JSON.stringify(seenSteps.at(-1)));
  ok('每一档都不超过请求', seenSteps.every((s) => s.width <= 480 && s.fps <= 12 && s.seconds <= 8), JSON.stringify(seenSteps));
  ok('真的跑到了 4s 和 3s', seenSteps.some((s) => s.seconds === 4) && seenSteps.some((s) => s.seconds === 3));

  // 短时低帧率：不许先试更高档
  const lowSeen = [];
  const lowRun = await videoToGif(inputFile, {
    ...baseOpts,
    width: 320, fps: 8, maxSeconds: 4, maxBytes: 1024 * 1024,
    run: async (ff, args) => {
      const joined = args.join(' ');
      lowSeen.push({ fps: Number(/fps=(\d+)/.exec(joined)?.[1] || 0), width: Number(/scale=(\d+):/.exec(joined)?.[1] || 0), seconds: Number(args[args.indexOf('-t') + 1] || 0) });
      fs.writeFileSync(args.at(-1), Buffer.concat([Buffer.from('GIF89a', 'ascii'), Buffer.alloc(2 * 1024 * 1024, 1)]));
      return { ok: true };
    }
  });
  ok('短时低帧率全程不升档', lowSeen.every((s) => s.width <= 320 && s.fps <= 8 && s.seconds <= 4), JSON.stringify(lowSeen));
  ok('短时低帧率首档=请求', stepIs(lowSeen[0], 320, 8, 4), JSON.stringify(lowSeen[0]));
  ok('短时低帧率末档=最小档', stepIs(lowSeen.at(-1), 256, 6, 3), JSON.stringify(lowSeen.at(-1)));
  eq('短时低帧率也是跑到最小档才报超限', lowRun.stage, 'too-large');

  // 同一 basename、同一毫秒并发：输出路径必须各自唯一
  const outs = [];
  const writer = async (ff, args) => { outs.push(args.at(-1)); fs.writeFileSync(args.at(-1), TINY_GIF); return { ok: true }; };
  const [c1, c2] = await Promise.all([
    videoToGif(inputFile, { ...baseOpts, run: writer }),
    videoToGif(inputFile, { ...baseOpts, run: writer })
  ]);
  ok('并发转换输出路径唯一', c1.ok && c2.ok && c1.file !== c2.file && outs[0] !== outs[1], JSON.stringify(outs));

  // 对外文案只给固定阶段说明，不含 stderr / 路径 / URL
  for (const stage of ['ffmpeg', 'input', 'bad-output', 'too-large', 'timeout']) {
    const text = gifFailureText(stage);
    ok('失败文案是固定句式：' + stage, text.startsWith('转 GIF 失败：') && text.length < 40, text);
    ok('失败文案不含路径/URL/stderr：' + stage, !/[\\/]|https?:|Invalid data|ENOENT/i.test(text), text);
  }
  eq('未知阶段有兜底文案', gifFailureReason('weird'), '转码没成（原因不明）');

  // ── ⑤ 图集账本 ────────────────────────────────────────────────────────
  const ledgerFile = path.join(tmp, 'delivery.json');
  const write = (file, rows) => fs.writeFileSync(file, JSON.stringify(rows));
  const scope = 'group:456';
  const album = '2122356633929953700';
  const photos = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6'].map((n) => 'https://pbs.twimg.com/media/' + n + '?format=jpg&name=small');
  const hashes = photos.map(albumUrlHash);
  ok('X 图片不同尺寸参数是同一指纹',
    albumUrlHash('https://pbs.twimg.com/media/p1?format=jpg&name=orig') === albumUrlHash('https://pbs.twimg.com/media/p1?format=jpg&name=large'));
  ok('不同图指纹不同', hashes[0] !== hashes[1]);
  ok('非 X 站点查询参数参与指纹（不丢业务参数）',
    albumUrlHash('https://example.com/a.jpg?page=1') !== albumUrlHash('https://example.com/a.jpg?page=2'));
  ok('非 X 站点路径相同、无参时指纹相同',
    albumUrlHash('https://example.com/a.jpg') === albumUrlHash('https://example.com/a.jpg'));

  // 超过原逐图记录上限后，已发送/未知回执记录仍需保留，避免错误重发。
  const crowded = createVideoDeliveryTracker();
  crowded.albumBegin(scope, album, { total: photos.length });
  crowded.albumMark(scope, album, hashes[0], 'sent');
  crowded.albumMark(scope, album, hashes[1], 'unconfirmed');
  crowded.albumMark(scope, album, hashes[2], 'failed');
  crowded.albumNote(scope, album, '99');
  eq('淘汰前本群说明可定位原图集', crowded.albumByNote(scope, '99'), album);
  for (let i = 0; i < 52; i++) {
    const hash = 'sent-' + i;
    crowded.albumBegin(scope, album, { total: 5 });
    crowded.albumMark(scope, album, hash, 'sent');
  }
  const linked = crowded.albumByNote(scope, '99');
  const retry = linked ? hashes.filter(hash => crowded.albumWanted(scope, linked, hash)) : [];
  eq('R07 逐图状态超过旧 48 项上限后，已发与未确认图片仍不得重新进入候选',
    retry.filter(hash => hashes.slice(0, 2).includes(hash)).length, 0);
  eq('明确失败的当前回合仍可补发', retry.includes(hashes[2]), true);

  const diskCrowded = path.join(tmp, 'delivery-crowded.json');
  const oldAt = Date.now() - 25 * 60 * 60 * 1000;
  const diskRows = { albums: [{ k: scope + '|' + album, at: oldAt, total: 2,
    items: [{ h: hashes[0], status: 'sent' }, { h: hashes[1], status: 'unconfirmed' }] }],
    albumNotes: [{ id: '100', k: scope + '|' + album, at: oldAt }], records: [], sources: [], events: [] };
  for (let i = 0; i < 24; i += 1) diskRows.albums.push({ k: 'group:999|' + i, at: Date.now(), total: 1, items: [] });
  fs.writeFileSync(diskCrowded, JSON.stringify(diskRows));
  const reloadedCrowded = createVideoDeliveryTracker({ file: diskCrowded, write });
  eq('R07 淘汰的说明消息在账本重载后也不能映射到旧图集', reloadedCrowded.albumByNote(scope, '100'), '');

  const t1 = createVideoDeliveryTracker({ file: ledgerFile, write });
  t1.albumBegin(scope, album, { total: photos.length });
  t1.albumMark(scope, album, hashes[0], 'sent');
  t1.albumMark(scope, album, hashes[1], 'unconfirmed');
  t1.albumMark(scope, album, hashes[2], 'failed');
  t1.albumMark(scope, album, hashes[3], 'tried');
  ok('已发的不再重发', t1.albumWanted(scope, album, hashes[0]) === false);
  ok('回执未确认的不当失败重发', t1.albumWanted(scope, album, hashes[1]) === false);
  ok('明确失败的要补', t1.albumWanted(scope, album, hashes[2]) === true);
  ok('进程中断的（tried）不重发', t1.albumWanted(scope, album, hashes[3]) === false);
  ok('没试过的要发', t1.albumWanted(scope, album, hashes[4]) === true);
  const sum = t1.albumSummary(scope, album, hashes);
  ok('统计：已发 1 / 未确认 1 / 失败 1 / 仍在待发 3',
    sum.sent === 1 && sum.unconfirmed === 1 && sum.failed === 1 && sum.tried === 1 && sum.remaining === 3, JSON.stringify(sum));

  // 会话 + 消息 ID 复合键；QQ 的 message_id 允许负数
  const albumB = '1999999999999999999';
  t1.albumBegin('group:999', albumB, { total: 2 });
  t1.albumNote(scope, album, '-51234');
  t1.albumNote('group:999', albumB, '-51234');
  eq('负数 message_id 能对上（本群）', t1.albumByNote(scope, '-51234'), album);
  eq('负数 message_id 能对上（另一个群）', t1.albumByNote('group:999', '-51234'), albumB);
  ok('两个群同号不互相覆盖', t1.albumByNote(scope, '-51234') !== t1.albumByNote('group:999', '-51234'));
  eq('别人的消息 id 对不上图集', t1.albumByNote(scope, '-99999'), '');
  t1.albumNote(scope, album, '-51234');
  eq('重复登记同一对是幂等的', t1.albumByNote(scope, '-51234'), album);
  // 同一会话里同一条消息改挂到另一组图：旧映射要被覆盖，不能留两条自相矛盾。
  const albumC = '1888888888888888888';
  t1.albumBegin(scope, albumC, { total: 1 });
  t1.albumNote(scope, albumC, '-51234');
  eq('同会话内同号改挂新图集后指向最新', t1.albumByNote(scope, '-51234'), albumC);
  t1.albumNote(scope, album, '-51234');

  const t2 = createVideoDeliveryTracker({ file: ledgerFile, write });
  eq('账本落盘后重启仍记得已发', t2.albumWanted(scope, album, hashes[0]), false);
  eq('负数 id 的说明关联也能恢复', t2.albumByNote(scope, '-51234'), album);
  eq('重启后另一个群的关联没被抹掉', t2.albumByNote('group:999', '-51234'), albumB);

  const later = createVideoDeliveryTracker({ file: ledgerFile, write, now: () => Date.now() + 25 * 60 * 60 * 1000 });
  const expired = later.albumSummary(scope, album, hashes);
  ok('超过 24 小时账本自动过期（全部回到可发）', expired.attempted === 0 && expired.remaining === photos.length, JSON.stringify(expired));
  eq('过期后说明消息也不再对上', later.albumByNote(scope, '-51234'), '');

  // ── ⑤-b 普通图片/网图/GIF 的回执语义（三路共用 imageReceiptStatus）────
  const rcNull = imageReceiptStatus(null);
  eq('没回执（null）→ 未确认', rcNull.sendStatus, 'unconfirmed');
  ok('未确认不许当成功', rcNull.confirmed === false);
  ok('未确认要提示先核对', /核对/.test(rcNull.note), rcNull.note);
  eq('空对象（无 message_id）→ 未确认', imageReceiptStatus({}).sendStatus, 'unconfirmed');
  eq('message_id 为 0 也算确认（合法值）', imageReceiptStatus({ message_id: 0 }).sendStatus, 'sent');
  eq('负数 message_id 也算确认', imageReceiptStatus({ message_id: -12345 }).sendStatus, 'sent');
  eq('正常回执 → 已发送', imageReceiptStatus({ message_id: 999 }).sendStatus, 'sent');
  eq('整数字符串原样保留', imageReceiptStatus({ message_id: '-9007199254740993' }).messageId, '-9007199254740993');
  for (const messageId of ['', 'x', false, 1.5, Infinity]) {
    eq('无效 QQ 回执 → 未确认 ' + String(messageId), imageReceiptStatus({ message_id: messageId }).sendStatus, 'unconfirmed');
  }
  // ── ⑥ 视频封面：1 秒取样 → 首帧回退；MJPEG 只吃 full-range ────────────
  const tArgs = videoThumbArgs({ videoPath: 'a.mp4', out: 'b.jpg' });
  eq('封面默认在 1 秒取样', tArgs[tArgs.indexOf('-ss') + 1], '1');
  eq('封面只取一帧', tArgs[tArgs.indexOf('-frames:v') + 1], '1');
  ok('封面用 full-range JPEG 像素格式', /^yuvj/.test(String(tArgs[tArgs.indexOf('-pix_fmt') + 1] || '')), String(tArgs[tArgs.indexOf('-pix_fmt') + 1]));
  eq('首帧参数是 seek 0', videoThumbArgs({ videoPath: 'a.mp4', out: 'b.jpg', seekSec: 0 })[tArgs.indexOf('-ss') + 1], '0');
  ok('封面宽度可配', /scale=720:/.test(videoThumbArgs({ videoPath: 'a.mp4', out: 'b.jpg', width: 720 }).join(' ')));
  const thumbOut = path.join(tmp, 'clip.thumb.jpg');
  const thumbSrc = path.join(tmp, 'clip.mp4');
  const goodJpeg = Buffer.alloc(THUMB_MIN_BYTES + 500, 0x41);
  const seekOf = (args) => args[args.indexOf('-ss') + 1];

  const tc1 = [];
  const th1 = await makeVideoThumb(thumbSrc, { out: thumbOut, ffmpegPath: 'ff', spawn: (ff, args) => { tc1.push(args); fs.writeFileSync(thumbOut, goodJpeg); return { status: 0, stderr: '' }; } });
  ok('正常视频（≥1 秒）一次取样就出封面', th1 === thumbOut && tc1.length === 1 && seekOf(tc1[0]) === '1', 'calls=' + tc1.length);

  const tc2 = [];
  const th2 = await makeVideoThumb(thumbSrc, { out: thumbOut, ffmpegPath: 'ff', spawn: (ff, args) => {
    tc2.push(args);
    // 不足 1 秒：seek 1 秒时 ffmpeg 退出码 0 但没有帧（不写文件）
    if (seekOf(args) !== '0') return { status: 0, stderr: '' };
    fs.writeFileSync(thumbOut, goodJpeg);
    return { status: 0, stderr: '' };
  } });
  ok('不足 1 秒取不到帧时回退首帧', th2 === thumbOut && tc2.length === 2 && seekOf(tc2[1]) === '0', 'calls=' + JSON.stringify(tc2.map(seekOf)));

  const tc3 = [];
  const th3 = await makeVideoThumb(thumbSrc, { out: thumbOut, ffmpegPath: 'ff', spawn: (ff, args) => {
    tc3.push(args);
    if (seekOf(args) !== '0') return { status: 1, stderr: 'Non full-range YUV is not supported by this codec' };
    fs.writeFileSync(thumbOut, goodJpeg);
    return { status: 0, stderr: '' };
  } });
  ok('MJPEG 非 full-range 报错时回退首帧成功', th3 === thumbOut && tc3.length === 2 && seekOf(tc3[1]) === '0');

  const tc4 = [];
  const th4 = await makeVideoThumb(thumbSrc, { out: thumbOut, ffmpegPath: 'ff', spawn: () => { tc4.push(1); return { status: 1, stderr: 'boom' }; } });
  ok('两档都失败返回空串', th4 === '' && tc4.length === 2);
  ok('失败时不留下半成品封面文件', !fs.existsSync(thumbOut));
  const th5 = await makeVideoThumb(thumbSrc, { out: thumbOut, ffmpegPath: 'ff', spawn: () => { fs.writeFileSync(thumbOut, Buffer.alloc(200, 1)); return { status: 0, stderr: '' }; } });
  ok('封面过小（<2KB）不算成功', th5 === '' && !fs.existsSync(thumbOut));
  // ── ⑦ 源码不变量 ──────────────────────────────────────────────────────
  const bridge = fs.readFileSync(path.join(ROOT, 'src/bridge.js'), 'utf8');
  const gallery = fs.readFileSync(path.join(ROOT, 'src/console/gallery.js'), 'utf8');
  const fileSend = fs.readFileSync(path.join(ROOT, 'src/media/file-send-route.js'), 'utf8');
  const videoSender = fs.readFileSync(path.join(ROOT, 'src/video-send/sender.js'), 'utf8');
  const outbox = fs.readFileSync(path.join(ROOT, 'src/media/video-outbox.js'), 'utf8');
  const workers = fs.readFileSync(path.join(ROOT, 'src/media/video-workers.js'), 'utf8');
  const incoming = fs.readFileSync(path.join(ROOT, 'src/group-incoming.js'), 'utf8');
  const mcp = fs.readFileSync(path.join(ROOT, 'src/mcp-snowluma-safe.js'), 'utf8');
  const gifSrc = fs.readFileSync(path.join(ROOT, 'src/video-gif.js'), 'utf8');
  const deliverySrc = fs.readFileSync(path.join(ROOT, 'src/video-delivery.js'), 'utf8');

  ok('显式 GIF 有独立发送出口', /async function sendGifToQQ\(/.test(videoSender));
  ok('sendVideoToQQ 接受 asGif', /async function sendVideoToQQ\(key, filePath, \{ urls = \[\], own, asGif = false/.test(videoSender));
  ok('GIF 转换失败不回退成视频', /转 GIF 失败（明确要求 GIF，不改发视频）/.test(videoSender));
  ok('失败对外只给固定阶段文案', /gifFailureText\(gif\.stage\)/.test(videoSender));
  ok('不再把原始 gif.error 拼进对外文本', !/转 GIF 失败：' \+ String\(gif\.error/.test(videoSender));
  ok('多平台队列也带 GIF 意图', /downloads\.start\(key, 'dyx', url, senderId, opts\.asGif === true\)/.test(bridge));
  ok('意图随落盘待发恢复', /asGif: it\.asGif === true/.test(outbox));
  ok('下载完成把意图挂在待发项上', /r\.asGif = asGif/.test(workers));
  ok('补发时按意图发 GIF', /asGif = item\.asGif === true/.test(outbox));
  ok('回执未确认不换格式补发', /回执未确认，保持原格式不补发/.test(outbox));
  ok('图集续发挂在入站路径且用本条文字（commandText）', /claimXAlbumContinueV2\(key, commandText/.test(incoming));
  ok('封面交给可测的 makeVideoThumb', /await makeVideoThumb\(videoPath, \{/.test(bridge));
  {
    const scope = 'group:456';
    const albumId = '1234567890123';
    const ledger = createVideoDeliveryTracker();
    const photos = Array.from({ length: 6 }, (_, i) => ({ url: 'https://pbs.twimg.com/media/fixture' + i }));
    const hash = albumUrlHash(photos[0].url);
    const pending = Promise.withResolvers();
    const notes = [];
    let sends = 0;
    const prefetched = [];
    let fetchPhoto = async url => { prefetched.push(url); return { buffer: Buffer.alloc(1024) }; };
    const albums = createAlbumDelivery({
      videoDelivery: ledger, canonicalV2Key: key => key, getConfig: () => ({}),
      recordMediaSafe() {}, log() {}, xPhotoOrigUrl: url => url, acceptImageBuffer: () => true,
      fetchPhoto: url => fetchPhoto(url),
      sendImageToQQ: async () => {
        sends++;
        if (sends === 1) return pending.promise;
        if (sends === 2) throw new Error('QQ 发送图片 超时');
        if (sends === 3) throw new Error('明确拒绝');
        return { message_id: sends };
      },
      sendToQQ: async (_, message) => { notes.push(message); return { messageIds: [-100] }; },
      downloads: { videoSenderCheck: () => ({ allowed: true }), videoSenderCommit() {} },
      statusIdFromLink: () => albumId,
      getXMediaViaFx: async () => ({ photos }), onContinued() {},
    });
    const first = albums.sendXPhotosV2(scope, [...photos, { url: photos[0].url + '?name=large' }], { albumId });
    await new Promise(resolve => setImmediate(resolve));
    eq('提交点已认领图片', ledger.albumStatus(scope, albumId, hash), 'tried');
    eq('首张等待回执时只预取下一张', prefetched.join(','), photos.slice(0, 2).map(p => p.url).join(','));
    eq('预取不提前提交', sends, 1);
    const alias = ledger.albumImageHash(scope, albumId, photos[0].url + '.jpg?name=orig');
    eq('图集地址扩展名与查询参数对应同一张图片', alias, albumUrlHash(photos[0].url + '?format=jpg'));
    const concurrent = await albums.sendAlbumImage(scope, albumId, alias, Buffer.alloc(1024));
    ok('并发发送同一张图等待核对', concurrent.duplicate && concurrent.status === 'unconfirmed' && sends === 1);
    pending.resolve({ message_id: 0 });
    const initial = await first;
    eq('默认上限仍是 4 张', sends, 4);
    eq('不同尺寸同图只计一次', initial.total, 6);
    eq('图片发送结果未知单独计数', initial.unconfirmed, 1);
    eq('明确失败和未尝试的图片可补发', initial.remaining, 3);
    await albums.sendXAlbumNoteV2(scope, albumId, initial);
    eq('说明消息登记负数 messageId', ledger.albumByNote(scope, -100), albumId);
    ok('说明文案带续发指引', notes[0].includes('要全部发就引用这条说「都发」'));
    eq('跨群引用不认领', albums.claimXAlbumContinueV2('group:789', '都发', 99, -100), null);
    eq('@别人不认领', albums.claimXAlbumContinueV2(scope, '都发', 99, -100, { mentionsOther: true })?.skipped, true);
    const request = albums.claimXAlbumContinueV2(scope, '都发', 99, -100);
    ok('引用说明认领成功', request?.albumId === albumId);
    eq('紧贴链接的并发续发不回落普通分享', albums.claimXAlbumContinueV2(scope, 'https://x.com/user/status/' + albumId + '都发', 99, null)?.skipped, true);
    await albums.runXAlbumContinuationV2(scope, request);
    eq('续发仅补未尝试及明确失败的 3 张', sends, 7);
    const attached = albums.claimXAlbumContinueV2(scope, 'https://x.com/user/status/' + albumId + '都发', 99, null);
    eq('链接紧贴都发也能认领同一组图', attached?.albumId, albumId);
    await albums.runXAlbumContinuationV2(scope, attached);
    eq('未确认图未重发', ledger.albumStatus(scope, albumId, albumUrlHash(photos[1].url)), 'unconfirmed');
    ok('续发说明仍提示历史未确认', notes[1].includes('1 张回执未确认'));
    const late = Promise.withResolvers();
    fetchPhoto = () => late.promise;
    const other = 'group:789';
    const delayed = albums.sendXPhotosV2(other, photos.slice(0, 1), { albumId });
    await albums.sendAlbumImage(other, albumId, hash, Buffer.alloc(1024));
    late.resolve(null);
    const result = await delayed;
    eq('迟到的下载失败不覆盖其他入口已确认的发送', ledger.albumStatus(other, albumId, hash), 'sent');
    const legacy = createHash('sha256').update('pbs.twimg.com/media/fixture1.jpg').digest('hex').slice(0, 16);
    ledger.albumMark(other, albumId, legacy, 'unconfirmed');
    const migrated = ledger.albumImageHash(other, albumId, photos[1].url + '?format=jpg');
    eq('旧扩展名指纹的未确认状态仍能阻止重发', ledger.albumStatus(other, albumId, migrated), 'unconfirmed');
    eq('旧指纹与新指纹只计一张', ledger.albumSummary(other, albumId).attempted, 2);
    eq('迟到的下载失败不计入可重发数', result.remaining, 0);
  }
  ok('MCP 图集跳过已发并提示核对', /albumSkipped/.test(gallery) && /回执未确认，先核对群消息/.test(mcp));
  // 【2026-12-07 复核】gallery 的 ok 必须把「只有图片回执未确认」算成有结果，
  // 否则 MCP 会走整段失败文案，用户以为没发出去，再发一遍就是双份。
  const okExpr = /ok: (gSent \+ videoSkipped \+ videoUnconfirmed \+ albumSkipped \+ albumUnconfirmed > 0)/.exec(gallery);
  const okWhenOnlyUnconfirmed = okExpr
    ? new Function('gSent', 'videoSkipped', 'videoUnconfirmed', 'albumSkipped', 'albumUnconfirmed', 'return ' + okExpr[1])(0, 0, 0, 0, 2)
    : null;
  eq('全是未确认时 gallery 仍算有结果（保留「先核对」提示）', okWhenOnlyUnconfirmed, true);
  ok('响应里带着 albumUnconfirmed 供 MCP 提示', /albumUnconfirmed, albumId: gAlbumId/.test(gallery));
  ok('视频不交图片通道（按文件头认）', /looksLikeVideoBuffer\(headBytes\)/.test(fileSend) && /如果它其实是视频，请用视频通道/.test(fileSend));
  ok('图集按格式分发（视频走视频通道）', /looksLikeVideoBuffer\(buffer\)/.test(gallery));
  ok('MCP 暴露 fps/startSec', /fps: z\.number\(\)\.int\(\)\.min\(1\)\.max\(30\)/.test(mcp) && /startSec: z\.number\(\)\.min\(0\)/.test(mcp));
  ok('MCP 把 fps/startSec 传给桥接', /fps,[\s\S]{0,24}startSec,/.test(mcp));
  // 【2026-12-07 修】qq_send_local_image 必须自己接住「200 + ok:false」：
  // agentApi 默认会 throw，不接就让 sendStatus=unconfirmed 的分支永远到不了，
  // 用户看到「发送失败」而图其实已经在群里 —— 再发一次就是双份。
  const sendLocalBlock = (() => {
    const at = mcp.indexOf("'qq_send_local_image'");
    return at >= 0 ? mcp.slice(at, at + 2800) : '';
  })();
  ok('图片发送工具接了 200+ok:false 业务状态', /keepBusinessStatus: true/.test(sendLocalBlock));
  ok('未确认走「先核对」文案、不当失败', /sendStatus === 'unconfirmed'/.test(sendLocalBlock) && /先核对群消息/.test(sendLocalBlock));
  ok('其他 ok:false 仍按真实错误上报', /data\.ok === false && !unconfirmed/.test(sendLocalBlock) && /isError: true/.test(sendLocalBlock));
  ok('失败分档常量存在', /classifyGifFailure/.test(gifSrc) && /stage: 'too-large'/.test(gifSrc) && /GIF_STAGE_REASON/.test(gifSrc));
  ok('GIF 有效性按签名判断', /GIF_SIGNATURES/.test(gifSrc) && /isGifFile/.test(gifSrc) && !/MIN_GIF_BYTES/.test(gifSrc));
  ok('降档计划是显式函数', /export function gifLadderPlan\(/.test(gifSrc));
  ok('输出路径带随机后缀（并发唯一）', /Math\.random\(\)/.test(gifSrc));
  ok('图集指纹只对 twimg 去查询串', /TWIMG_HOST_RE/.test(deliverySrc));
  ok('图集说明按会话+ID 复合键去重', /albumNotes\.filter\(\(x\) => !\(x\.id === id && x\.k\.startsWith\(scopePrefix\)\)\)/.test(deliverySrc));
  ok('本地图与网图都按回执判未确认（ok 不再是常量 true）', (fileSend.match(/ok: rc\.confirmed/g) || []).length >= 2);
  ok('GIF 原样也查回执', /result\.sendStatus === 'sent' \|\| result\.sendStatus === 'fallback'/.test(fileSend));
  const input = fs.readFileSync(path.join(ROOT, 'src/media/onebot-input.js'), 'utf8');
  ok('AVIF/HEIF 品牌不当视频', bridge.includes('= createOneBotInput(') &&
    /FTYP_IMAGE_BRANDS/.test(input) && /'avif'/.test(input) && /'heic'/.test(input));
  ok('AVIF 报错说清楚先转 PNG', /QQ 图片通道只收 PNG\/JPEG\/GIF\/WebP/.test(fileSend));
  ok('报错写实际工具名（qq_send_local_image）', /qq_send_local_image 传视频路径/.test(fileSend) && !/qq_send_video/.test(fileSend));
  ok('MCP 回执未确认不报成功', /不算发送成功/.test(mcp));
  ok('MCP 的 seconds 允许小数', /seconds: z\.number\(\)\.min\(1\)\.max\(30\)/.test(mcp));
  ok('autoXAlbumImages=false 的自动发图闸还在（两处）', (workers.match(/autoXAlbumImages === false/g) || []).length >= 2);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

// ── ⑦ 桥接 VM 夹具：新依赖由本文件注入，不改只读 support ──────────────
{
  const { bridgeHarness } = await import('./audit-bridge-harness.mjs');
  const { BILI_LIMITS } = await import('../src/bili-video.js');
  const KEY = 'group:456';
  const URL_X = 'https://x.com/fixture/status/1234567890';
  const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]), Buffer.alloc(64 * 1024)]);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // 用真实并发、落盘和续跑验证 GIF 格式，避免用参数个数推断队列行为。
  {
    const started = [];
    let release;
    const first = new Promise(resolve => { release = resolve; });
    const h = await bridgeHarness({
      config: { sendDelayMs: 0 },
      globals: {
        downloadBiliVideo: async (url, opts) => {
          started.push([url, opts.requireAudio]);
          if (started.length === 1) await first;
          return { ok: false, stage: 'probe', error: 'fixture' };
        },
        downloadWithYtDlp: async () => ({ ok: false, stage: 'probe', error: 'fixture' }),
        fetchVideoViaEgo: async () => ({ ok: false, error: 'fixture' }),
        cleanupBiliCache: () => {},
      },
    });
    try {
      h.setMode('reserved2');
      const a = 'https://bili2233.cn/first';
      const b = 'https://bili2233.cn/second?p=2';
      const c = 'https://bili2233.cn/third?p=3';
      h.startBiliVideoJob(KEY, a, 123);
      h.startBiliVideoJob(KEY, b, 123, { asGif: true });
      const d = 'https://bili2233.cn/fourth', e = 'https://bili2233.cn/fifth';
      h.startBiliVideoJob(KEY, d, 123);
      h.startBiliVideoJob(KEY, e, 123);
      h.startBiliVideoJob(KEY, c, 123, { asGif: true });
      const pending = JSON.parse(fs.readFileSync(path.join(h.temp, 'state', 'pending-video.json'), 'utf8'));
      ok('意图随并发队列传递', started.length === 4 && pending.active.some(row => row.url === b && row.asGif === true)
        && pending.links.some(row => row.url === c && row.asGif === true));
      release();
      for (let i = 0; i < 80 && started.length < 5; i++) await sleep(25);
      ok('意图随排队续跑传递', JSON.stringify(started) === JSON.stringify([[a, true], [b, false], [d, true], [e, true], [c, false]]), JSON.stringify(started));
      await sleep(30);
    } finally { release(); await h.close(); }
  }
  const makeHarness = (gifOk) => bridgeHarness({
    config: { sendDelayMs: 0 },
    // 只读 support 里的 VM 不认 bridge 新增的 import，这里显式注入专用夹具。
    globals: {
      console: { log() {}, error() {} },
      detectGifIntent,
      albumUrlHash,
      gifFailureText,
      BILI_LIMITS,
      xStatusId: () => '1234567890',
      ytdlpPlatform: () => '',
      getXVideoViaFx: async () => ({ ok: false, error: 'stub' }),
      fetchVideoViaEgo: async () => ({ ok: false, error: 'stub' }),
      fetchVideoViaDyx: async () => ({ ok: false, error: 'stub' }),
      getXMediaViaFx: async () => ({
        ok: true, kind: 'video', id: '1234567890', photos: [], title: 'fixture',
        videos: [{ url: 'https://video.twimg.com/x.mp4', width: 720, height: 1280, duration: 4, type: 'video', variants: [] }],
        author: 'fixture', source: 'fixture'
      }),
      safeFetchRawBuffer: async () => ({ buffer: MP4 }),
      videoToGif: async () => (gifOk
        ? { ok: true, stage: 'ok', file: MP4_PATH, bytes: 1000, width: 320, fps: 8, seconds: 4, attempts: 1 }
        : { ok: false, stage: 'ffmpeg', error: 'ffmpeg 启动失败（C:/secret/ffmpeg.exe）', attempts: 1 })
    }
  });
  const MP4_PATH = path.join(os.tmpdir(), 'qq-media-send-fixture.mp4');
  fs.writeFileSync(MP4_PATH, Buffer.concat([Buffer.from('GIF89a', 'ascii'), Buffer.alloc(64)]));
  try {
    // 显式「发GIF」+ 转码失败：不发 MP4，说明用固定文案、不带内部路径
    {
      const h = await makeHarness(false);
      try {
        h.setMode('reserved2');
        fs.mkdirSync(path.join(h.temp, 'state', 'bili'), { recursive: true });
        h.startDyxVideoJob(KEY, URL_X, 999, { asGif: true });
        for (let i = 0; i < 80 && !h.calls.sent.some((m) => typeof m.text === 'string' && /转 GIF 失败/.test(m.text)); i++) await sleep(50);
        const segs = h.calls.sent.filter((m) => Array.isArray(m.text)).length;
        const httpVideo = h.calls.http.filter((c) => JSON.stringify(c.body || {}).includes('"video"')).length;
        const texts = h.calls.sent.filter((m) => typeof m.text === 'string').map((m) => m.text);
        ok('夹具：显式 GIF 失败不发 MP4', segs === 0 && httpVideo === 0, 'segs=' + segs + ' http=' + httpVideo);
        ok('夹具：失败说明用固定文案', texts.some((t) => /转 GIF 失败：本机没有可用的 ffmpeg/.test(t)), JSON.stringify(texts).slice(0, 240));
        ok('夹具：失败说明不含内部路径', !texts.some((t) => /C:\/|\.exe|secret/i.test(t)), JSON.stringify(texts).slice(0, 240));
      } finally { await h.close(); }
    }
    // 普通分享：仍走视频段
    {
      const h = await makeHarness(false);
      try {
        h.setMode('reserved2');
        fs.mkdirSync(path.join(h.temp, 'state', 'bili'), { recursive: true });
        h.startDyxVideoJob(KEY, URL_X, 999, { asGif: false });
        for (let i = 0; i < 80 && !h.calls.http.some((c) => JSON.stringify(c.body || {}).includes('"video"')); i++) await sleep(50);
        const httpVideo = h.calls.http.filter((c) => JSON.stringify(c.body || {}).includes('"video"'));
        ok('夹具：普通分享默认仍走视频段', httpVideo.length >= 1, 'http=' + h.calls.http.length);
      } finally { await h.close(); }
    }
    // ── 图集续发：真实群消息结构（引用+@自己 / 链接+都发 / @别人）───────
    const photoUrls = Array.from({ length: 6 }, (_, i) => 'https://pbs.twimg.com/media/fx' + i + '?format=jpg&name=orig');
    const photoHashes = photoUrls.map(albumUrlHash);
    const fixturePng = (() => {
      const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const ihdr = Buffer.alloc(25);
      ihdr.writeUInt32BE(13, 0); ihdr.write('IHDR', 4, 'ascii');
      ihdr.writeUInt32BE(8, 8); ihdr.writeUInt32BE(8, 12);
      ihdr[16] = 8; ihdr[17] = 2;
      return Buffer.concat([sig, ihdr, Buffer.alloc(3000, 0x33)]);
    })();
    const albumFixture = ({ albumId, sent, total, noteId }) => ({
      records: [], sources: [], events: [],
      albums: [{ k: 'group:456|' + albumId, at: Date.now(), total,
        items: photoHashes.slice(0, sent).map((h) => ({ h, status: 'sent', at: Date.now() })) }],
      albumNotes: noteId ? [{ id: String(noteId), k: 'group:456|' + albumId, at: Date.now() }] : []
    });
    const ALBUM = '1234567890';
    const makeAlbumHarness = async (fixture, opts = {}) => {
      const h = await bridgeHarness({
        config: opts.config || {},
        files: { 'state/video-delivery.json': fixture },
        globals: { detectGifIntent, albumUrlHash, gifFailureText, makeVideoThumb, videoThumbArgs, BILI_LIMITS,
          ytdlpPlatform: () => '',
          getXVideoViaFx: async () => ({ ok: false, error: 'stub' }),
          fetchVideoViaEgo: async () => ({ ok: false, error: 'stub' }),
          fetchVideoViaDyx: async () => ({ ok: false, error: 'stub' }),
          getXMediaViaFx: async () => ({ ok: true, kind: 'photos', id: ALBUM, photos: photoUrls.map((u) => ({ url: u })), author: 'fixture' }),
          safeFetchRawBuffer: async () => ({ buffer: fixturePng })
        }
      });
      let seq = 5000;
      const stats = { images: 0 };
      h.bot.sendGroupMessage = async (id, text) => {
        if (Array.isArray(text) && text.some((s) => s?.type === 'image')) {
          stats.images += 1;
          // 只让图片发送失败（模拟回执超时/断链），文字说明仍要正常发出，便于断言。
          if (opts.failSend) throw opts.failSend();
        }
        h.calls.sent.push({ kind: 'group', id, text });
        return { message_id: ++seq };
      };
      h.bot.sendPrivateMessage = h.bot.sendGroupMessage;
      return { h, stats };
    };
    const waitImages = async (stats, n, ms = 5000) => {
      const until = Date.now() + ms;
      while (Date.now() < until) {
        if (stats.images >= n) return stats.images;
        await sleep(60);
      }
      return stats.images;
    };
    const inboundWith = (extra) => ({ post_type: 'message', message_type: 'group', self_id: 10002, group_id: 456, user_id: 999, message_id: 7001, ...extra });
    // 群里只有 @ 她 / 引用她 的消息才会进处理链路（既有行为），所以「链接+都发」也带 @ 她自己，
    // 这仍然是「链接路径」：指令判定靠剥掉链接后的文字。
    const textOf = (c) => (Array.isArray(c.text)
      ? c.text.filter((s) => s?.type === 'text').map((s) => s.data?.text || '').join('')
      : String(c.text ?? ''));

    {
      // 引用自家说明 + @机器人 + 「都发」→ 只补剩下的 2 张
      const { h, stats } = await makeAlbumHarness(albumFixture({ albumId: ALBUM, sent: 4, total: 6, noteId: '-51234' }));
      try {
        h.setMode('reserved2');
        await h.handleIncoming('group', '456', inboundWith({ message: [
          { type: 'reply', data: { id: '-51234' } },
          { type: 'at', data: { qq: '10002' } },
          { type: 'text', data: { text: ' 都发' } }
        ] }), h.cfg);
        const got = await waitImages(stats, 2);
        eq('夹具：引用自家说明+@自己 的「都发」只补剩下的 2 张', got, 2);
        ok('夹具：补发后给一句进度/结果说明', h.calls.sent.some((c) => /图集|发过|未确认/.test(textOf(c))), JSON.stringify(h.calls.sent.map((c) => textOf(c).slice(0, 40))).slice(0, 400));
      } finally { await h.close(); }
    }

    {
      // 「链接 + 都发」：先把链接从文本剥掉，再认指令
      const { h, stats } = await makeAlbumHarness(albumFixture({ albumId: ALBUM, sent: 4, total: 6, noteId: '' }));
      try {
        h.setMode('reserved2');
        await h.handleIncoming('group', '456', inboundWith({ message: [
          { type: 'at', data: { qq: '10002' } },
          { type: 'text', data: { text: 'https://x.com/fixture/status/' + ALBUM + ' 都发' } }
        ] }), h.cfg);
        const got = await waitImages(stats, 2);
        eq('夹具：链接+「都发」剥链接后只补剩下的 2 张', got, 2);
      } finally { await h.close(); }
    }

    {
      // @ 了别人：哪怕引用自家说明、句子里有「都发」，也不算给她的指令
      const { h, stats } = await makeAlbumHarness(albumFixture({ albumId: ALBUM, sent: 4, total: 6, noteId: '-51235' }));
      try {
        h.setMode('reserved2');
        await h.handleIncoming('group', '456', inboundWith({ message: [
          { type: 'reply', data: { id: '-51235' } },
          { type: 'at', data: { qq: '99999' } },
          { type: 'text', data: { text: ' 都发' } }
        ] }), h.cfg);
        await sleep(900);
        eq('夹具：@别人 的「都发」不触发续发', stats.images, 0);
      } finally { await h.close(); }
    }

    {
      // xAlbumNote=false：说明消息关掉，但续发照旧；只是没有可引用的锚点
      const { h, stats } = await makeAlbumHarness(
        albumFixture({ albumId: ALBUM, sent: 4, total: 6, noteId: '-70001' }),
        { config: { socialV2: { biliVideo: { xAlbumNote: false } } } }
      );
      try {
        h.setMode('reserved2');
        await h.handleIncoming('group', '456', inboundWith({ message: [
          { type: 'reply', data: { id: '-70001' } },
          { type: 'at', data: { qq: '10002' } },
          { type: 'text', data: { text: ' 都发' } }
        ] }), h.cfg);
        const got = await waitImages(stats, 2);
        eq('夹具：xAlbumNote=false 时续发仍补剩余的 2 张', got, 2);
        ok('夹具：xAlbumNote=false 时不再发说明消息', !h.calls.sent.some((c) => /这条 X 是图集/.test(textOf(c))), JSON.stringify(h.calls.sent.map((c) => textOf(c).slice(0, 40))).slice(0, 300));
      } finally { await h.close(); }
    }
    {
      // QQ 回执未知（中文超时）：算未确认、不重发，再喊一次也不重发
      const { h, stats } = await makeAlbumHarness(
        albumFixture({ albumId: ALBUM, sent: 4, total: 6, noteId: '-60001' }),
        { failSend: () => new Error('QQ 发送图片 超时') }
      );
      try {
        h.setMode('reserved2');
        await h.handleIncoming('group', '456', inboundWith({ message: [
          { type: 'reply', data: { id: '-60001' } },
          { type: 'at', data: { qq: '10002' } },
          { type: 'text', data: { text: ' 都发' } }
        ] }), h.cfg);
        const tried = await waitImages(stats, 2);
        eq('夹具：超时也照样尝试剩下的 2 张', tried, 2);
        const led = JSON.parse(fs.readFileSync(path.join(h.temp, 'state', 'video-delivery.json'), 'utf8'));
        const row = (led.albums || []).find((a) => a.k === 'group:456|' + ALBUM) || { items: [] };
        const statusOf = (hash) => (row.items.find((it) => it.h === hash) || {}).status;
        eq('夹具：超时的两张记成未确认（不是失败）', statusOf(photoHashes[4]), 'unconfirmed');
        eq('夹具：超时的两张没有留成可重发状态', statusOf(photoHashes[5]), 'unconfirmed');
        await h.handleIncoming('group', '456', inboundWith({ user_id: 1001, message_id: 7002, message: [
          { type: 'reply', data: { id: '-60001' } },
          { type: 'at', data: { qq: '10002' } },
          { type: 'text', data: { text: ' 都发' } }
        ] }), h.cfg);
        await sleep(1200);
        eq('夹具：已记未确认的不会再发一次', stats.images, 2);
        ok('夹具：会提示先核对群消息', h.calls.sent.some((c) => /未确认|核对|发过/.test(textOf(c))), JSON.stringify(h.calls.sent.map((c) => textOf(c).slice(0, 60))).slice(0, 500));
      } finally { await h.close(); }
    }
  } finally { try { fs.unlinkSync(MP4_PATH); } catch {} }
}

console.log('通过 ' + pass + ' 项');
if (fails.length) {
  console.log('失败 ' + fails.length + ' 项：');
  for (const f of fails) console.log('  ✗ ' + f);
  process.exit(1);
}
console.log('全部通过 ✅');
