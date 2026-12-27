// B站分享 → 自动回传视频。
//
// 为什么需要：2026-11-12 主人要求「我发她 B 站链接或 QQ 小程序分享，她自己去 B 站把视频
// 下载下来发出来」。核实过三端都支持：
//   · SnowLuma 原生支持 video 段（MAX_VIDEO_SIZE=1536MB，走 highway 上传主视频 + 自动缩略图，
//     group businessType=21 / private=11，超限还会自动降级成 file 段）；
//   · yt-dlp 2026.10.21 已装，B 站支持完善；
//   · 缺的只是「识别链接」—— bridge 里原来是 0 处。
//
// 主人 2026-11-12 定的规矩：私聊群聊都自动、群里不用问直接发、按 VIDEO_LIMITS 控制时长和体积。
import { VIDEO_LIMITS } from './video-limits.js';
import fs from 'node:fs';
import { resolveBiliPartUrl } from './bili-links.js';
import { BILI_RE, videoLinkPart, videoSegmentTexts } from './share-card.js';
import path from 'node:path';
import { finalizeDownloadAsync, probeAudioAsync } from './media/finish-video.js';
import { spawn } from 'node:child_process';
import { runMediaProcess } from './ffmpeg-async.js';
import { downloadViaDyx, siteDownloadUrl } from './dyx-video.js';
import { safeFetchRawToFile } from './safe-fetch.js';
import { safeFetchRangedToFile } from './range-fetch.js';
import { downloadRayburstFile, shouldUseRayburst } from './rayburst-download.js';
import { buildYtDlpDownloadArgs, resolveFfmpegDir, YTDLP_FORMAT_1080P } from './ytdlp-merge.js';
import { buildYtDlpSectionArgs, resolveVideoClipRange } from './video-clip.js';
import { biliPartNumber } from './video-delivery.js';

export const BILI_LIMITS = Object.freeze({
  ...VIDEO_LIMITS,
  timeoutMs: 300000,            // 下载硬超时 5 分钟
  keepDays: 1                   // 落盘文件保留 1 天（2026-11-12 主人要求：缓存一律只留一天）
});

const BILI_HOSTS = Object.freeze(['bilibili.com', 'b23.tv', 'bili2233.cn']);

/** 多平台链路认的域（和 bridge.js 里的 DYX_PLATFORM_RE 保持一致）。 */
export const VIDEO_HOST_SUFFIXES = Object.freeze([
  ...BILI_HOSTS, 'douyin.com', 'iesdouyin.com', 'xiaohongshu.com', 'xhslink.com',
  'kuaishou.com', 'weibo.com', 'weibo.cn', 't.cn', 'tiktok.com', 'instagram.com',
  'x.com', 'twitter.com', 'reddit.com'
]);

// 【2026-11-17 修·P1】链接被「@提及 / 右括号 / 中文标点」污染。
// 实测日志里出现过 https://x.com/...&s=20@欧鲸鲸 和 https://weibo.com/...newtitle]：
// QQ 的 @ 文本、卡片尾括号会直接粘在链接后面被一起丢给解析站点，站点当然抓不到。
const URL_CUT_RE = /[\s@"'<>\[\]()（）【】「」，。、；：！？]/;
const URL_TAIL_RE = /[.,;:!?'"”’]+$/;
// 【2026-12-07 修·P1】中文紧贴链接：线上出现 `https://x.com/...?a=..&s=20发GIF`，
// 旧规则只切中文标点，`发GIF` 被 URL 解析器当成查询值百分号编码成一坨 %E5%8F%91GIF，
// 于是干净链接变脏、而「发GIF」这个格式指令也跟着丢了。
//
// 【2026-12-07 复核修正】不能「见中文就切」：很多链接的查询值本身就是合法中文
// （例如 ?q=你好世界、微博标题），整段切掉等于把参数吃掉。改成两步：
//   ① 只切**明确指令**的粘连后缀（发GIF / 转成GIF / 发视频 / 图集 / 都发 …）；
//   ② 剩下的未编码中文按百分号编码保留在 URL 里，链接依然合法。
// 已编码的 %E5%8F%91 一律原样保留。
const RAW_CJK_RE = /[\u0080-\uffff]/;

/** 把 URL 里的未编码非 ASCII 字面量百分号编码；已编码的 %XX 原样保留。 */
export function encodeRawCjk(url) {
  return String(url ?? '').toWellFormed().replace(/[^\x00-\x7f]+/gu, encodeURIComponent);
}

/**
 * 把一段疑似链接净化成可用的 URL。
 * 截断到第一个分隔符 → 去尾部标点 → 解析校验 → 域白名单。
 * 返回空串表示「这压根不是能用的视频链接」。
 */
export function sanitizeVideoUrl(raw, opts = {}) {
  let s = String(raw ?? '').trim();
  if (!s) return '';
  if (s.startsWith('//')) s = 'https:' + s;
  else if (!/^https?:/i.test(s)) s = 'https://' + s;
  // ② 再按空白/引号/中文标点截断（这几种确实不能出现在 URL 里）。
  // TikTok 的 /@用户名/ 是作品地址的一部分，后面粘上的 QQ 提及仍需截掉。
  const prefix = /^https?:\/\/(?:[\w-]+\.)*tiktok\.com\/@[\w.-]+\/(?:video|photo)\/\d+/i.exec(s)?.[0].length || 0;
  const cut = s.slice(prefix).search(URL_CUT_RE);
  if (cut >= 0) s = s.slice(0, prefix + cut);
  s = videoLinkPart(s.replace(URL_TAIL_RE, ''));
  if (!s) return '';
  // ③ 剩余未编码中文（合法查询值/路径）百分号编码，别让它们污染解析或整段丢失。
  if (RAW_CJK_RE.test(s)) s = encodeRawCjk(s);
  let u;
  try { u = new URL(s); } catch { return ''; }
  if (!/^https?:$/i.test(u.protocol)) return '';
  const host = String(u.hostname || '').toLowerCase();
  if (!host) return '';
  const allow = Array.isArray(opts.hosts) && opts.hosts.length ? opts.hosts : VIDEO_HOST_SUFFIXES;
  const ok = allow.some((h) => host === h || host.endsWith('.' + h));
  if (!ok) return '';
  u.hash = '';
  return u.toString();
}

/** 从纯文本里提取 B 站链接（已净化、去重、补全 https）。 */
export function extractBiliUrls(text) {
  const s = String(text ?? '');
  if (!s) return [];
  const out = [];
  for (const m of s.matchAll(BILI_RE)) {
    const raw = m[0].trim();
    const u = sanitizeVideoUrl(raw, { hosts: BILI_HOSTS });
    if (!u) {
      if (raw) console.warn('[video] B 站链接被丢弃（净化失败）：' + String(raw).slice(0, 90));
      continue;
    }
    if (u !== raw) console.warn('[video] URL 已净化 raw=' + String(raw).slice(0, 90) + ' clean=' + u.slice(0, 90));
    if (!out.includes(u)) out.push(u);
  }
  return out;
}

/**
 * 从已解码的 QQ 分享地址中提取链接，保留分 P 和短链参数。
 */
export function extractBiliUrlsFromSegments(segments) {
  return extractBiliUrls(videoSegmentTexts(segments).join('\n'));
}

/** 从链接里取 BV/av 号（缓存键）。取不到就用链接本身哈希。 */
export function biliVideoId(url) {
  const m = /\/(BV[0-9A-Za-z]{8,12}|av\d+)/i.exec(String(url ?? ''));
  if (m) return m[1];
  const b23 = /(?:b23\.tv|bili2233\.cn)\/([0-9A-Za-z_-]+)/i.exec(String(url ?? ''));
  if (b23) return 'b23_' + b23[1];
  return '';
}

/** yt-dlp 的 stderr 里混着 Python 弃用等 WARNING，旧的「取最后两行」会把真实 ERROR 顶掉
 *  （2026-11-24 实测：群里看到的失败原因变成 "Deprecated Feature: Support for Python version 3.10…"）。
 *  这里先剔掉警告行，再优先挑带 ERROR: 的行。 */
export function pickBiliError(stderr, fallback = '下载失败') {
  const lines = String(stderr || '')
    .replace(/\r/g, '')
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean)
    .filter((s) => !/^(Deprecated Feature|WARNING|\[warning\])/i.test(s))
    .filter((s) => !/has been deprecated|Please update to Python/i.test(s));
  if (!lines.length) return String(fallback).slice(0, 220);
  const errs = lines.filter((s) => /ERROR:/i.test(s));
  const pick = (errs.length ? errs : lines).slice(-2).join(' / ');
  return (pick || String(fallback)).slice(0, 220);
}

/** B 站 2026-11 起会把部分视频直链下发到 PCDN 边缘域（*.edge.mountaintoys.cn:4483）。
 *  这类域只在运营商内网 DNS 里有记录，公网/代理链路一律 TLS 握手失败
 *  （实测 EOF occurred in violation of protocol, _ssl.c:1007，yt-dlp 白跑 10 次重试 0 字节）。
 *  命中就直接换第三方下载代理，省掉那几分钟。 */
/** 这个 format 的直链是否落在不可达的 PCDN 边缘域。 */
function isPcdnFormat(f) {
  for (const u of [f?.url, f?.fragment_base_url]) {
    if (!u) continue;
    try { if (/(^|\.)mountaintoys\.cn$/i.test(new URL(u).hostname)) return true; } catch {}
  }
  return false;
}

/** 从元数据里挑出非 PCDN 的直连格式（video/audio/combined 原对象，供直连分片下载复用）。 */
export function biliDirectFormats(meta, { preferQqAvc = false, maxHeight = 1080 } = {}) {
  const formats = Array.isArray(meta?.formats) ? meta.formats : [];
  const idOf = (f) => String(f?.format_id || f?.id || '');
  const usable = (f) => !!f && idOf(f) && !isPcdnFormat(f);
  const hasV = (f) => !!f.vcodec && f.vcodec !== 'none';
  const hasA = (f) => !!f.acodec && f.acodec !== 'none';
  const inHeight = (f) => !(Number(f.height || 0) > 0) || Number(f.height) <= maxHeight;
  const best = (list, key) => list.slice().sort((a, b) => (Number(b[key] || 0) - Number(a[key] || 0)) || (Number(b.height || 0) - Number(a.height || 0)))[0];
  let videos = formats.filter((f) => usable(f) && hasV(f) && !hasA(f) && Number(f.height || 0) > 0 && inHeight(f));
  if (preferQqAvc) {
    const avc = videos.filter((f) => /^(avc1|h264)/i.test(String(f.vcodec || '')));
    if (avc.length) videos = avc;
  }
  const video = best(videos, 'tbr');
  const audio = best(formats.filter((f) => usable(f) && !hasV(f) && hasA(f)), 'tbr');
  const combined = best(formats.filter((f) => usable(f) && hasV(f) && hasA(f) && inHeight(f)), 'height');
  const format = video && audio ? idOf(video) + '+' + idOf(audio) : combined ? idOf(combined) : '';
  return { video: video || null, audio: audio || null, combined: combined || null, format };
}

/** 从元数据里挑出非 PCDN 的直连格式组合（video+audio 或合并档）；没有可用直连档返回空串。 */
export function biliPcdnFreeFormat(meta, opts = {}) {
  return biliDirectFormats(meta, opts).format;
}

function biliFormatExt(f, fallback) {
  const ext = String(f?.ext || '').toLowerCase();
  return /^(mp4|m4a|webm|mkv|flv)$/.test(ext) ? ext : fallback;
}

function biliFormatFileName(base, f, fallbackExt) {
  const id = String(f?.format_id || f?.id || 'x').replace(/[^0-9A-Za-z_-]/g, '_') || 'x';
  return base + '.f' + id + '.' + biliFormatExt(f, fallbackExt);
}

async function biliHeadSize(url, referer) {
  try {
    const r = await fetch(url, { method: 'HEAD', redirect: 'follow', headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36', referer }, signal: AbortSignal.timeout(8000) });
    const len = Number(r.headers.get('content-length') || 0);
    return r.ok && Number.isFinite(len) && len > 0 ? len : 0;
  } catch { return 0; }
}
export function deadPcdnHost(meta) {
  const hosts = [];
  const push = (u) => {
    const s = String(u || '');
    if (!s) return;
    try { hosts.push(new URL(s).hostname); } catch {}
  };
  for (const f of Array.isArray(meta?.formats) ? meta.formats : []) {
    push(f?.url);
    push(f?.fragment_base_url);
  }
  push(meta?.url);
  const hit = hosts.find((h) => /(^|\.)mountaintoys\.cn$/i.test(h));
  return hit || '';
}

// yt-dlp 的 formats 从低到高排列。只为 QQ 自动回传替换同档视频流，音轨仍取 ba。
export function qqBiliFormat(meta, limit) {
  const formats = Array.isArray(meta?.formats) ? meta.formats : [];
  const best = formats.findLast(f => f?.acodec === 'none' && f.height > 0 && f.height <= 1080);
  if (!/^(av01|av1|hev1|hvc1|hevc)/i.test(best?.vcodec) || !(best.width > 0 && best.fps > 0)) return YTDLP_FORMAT_1080P;
  const bytes = f => Number(f?.filesize || f?.filesize_approx || f?.tbr * meta.duration * 125);
  const audio = bytes(formats.findLast(f => f?.vcodec === 'none'));
  if (!(audio > 0 && bytes(best) > 0)) return YTDLP_FORMAT_1080P;
  const avc = formats.findLast(f => f?.acodec === 'none' && /^avc1/.test(f.vcodec)
    && /^[0-9]+(?:-[0-9]+)?$/.test(f.format_id)
    && f.width === best.width && f.height === best.height && f.fps === best.fps
    && f.quality === best.quality && f.dynamic_range === best.dynamic_range
    && bytes(f) > 0 && bytes(f) <= 2 * bytes(best) && bytes(f) + audio <= limit * 0.95);
  return avc ? `${avc.format_id}[vcodec^=avc1][height<=1080]+ba/${YTDLP_FORMAT_1080P}` : YTDLP_FORMAT_1080P;
}

function run(cmd, args, { timeoutMs = BILI_LIMITS.timeoutMs } = {}) {
  return new Promise((resolve) => {
    let child;
    try { child = spawn(cmd, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }); }
    catch (error) { resolve({ ok: false, out: '', err: '启动失败：' + (error?.message ?? error) }); return; }
    let out = '', err = '', settled = false;
    const finish = (v) => { if (settled) return; settled = true; clearTimeout(timer); resolve(v); };
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      finish({ ok: false, out, err: '超时（' + Math.round(timeoutMs / 1000) + 's）' });
    }, timeoutMs);
    child.stdout?.on('data', (c) => { out += c; if (out.length > 200000) out = out.slice(-200000); });
    child.stderr?.on('data', (c) => { err += c; if (err.length > 200000) err = err.slice(-200000); });
    child.on('error', (e) => finish({ ok: false, out, err: String(e?.message ?? e) }));
    child.on('close', (code) => finish({ ok: code === 0, out, err, code }));
  });
}

/**
 * 用 yt-dlp 下载 B 站视频。
 * 返回 { ok, file, title, durationSec, bytes, error }。
 * 先「只探元数据」再决定要不要真下：超时长上限的连字节都不浪费。
 */
export async function downloadBiliVideo(url, {
  dir,
  python,
  referer = 'https://www.bilibili.com/',
  ffmpegPath = '',
  requireAudio = true,
  preferQqAvc = false,
  log,
  runYtDlp = run,
  runSync,
  probeAudio = probeAudioAsync,
  finalize = finalizeDownloadAsync,
  downloadFallback = downloadViaDyx,
  section: requestedSection = null,
  maxBytes = BILI_LIMITS.maxBytes,
  cookieFile = '',
} = {}) {
  const say = typeof log === 'function' ? log : (m) => console.warn(m);
  const outDir = String(dir || '').trim();
  const py = String(python || '').trim();
  if (!outDir) return { ok: false, error: '缺少下载目录' };
  if (!py) return { ok: false, error: '缺少 python 路径' };
  if (!fs.existsSync(py)) return { ok: false, error: 'python 不存在：' + py };
  // 【2026-11-12】不能用 tools/yt-dlp.exe —— 那个 PyInstaller 单文件版在本机起不来
  // （"Could not create temporary directory!"，解包失败），自检里报「yt-dlp 版本 2026.10.21」
  // 走的其实是 `python -m yt_dlp`（和唱歌链路同一个 GSV venv）。这里保持一致。
  try { url = await resolveBiliPartUrl(url); }
  catch { return { ok: false, stage: 'probe', error: '无法核对短链指定的 B 站分 P，请提供带 p 参数的 BV 播放页链接' }; }
  const bin = py;
  const prefix = ['-m', 'yt_dlp'];
  // 【2026-12-10 修·无声视频】ffmpeg 只装在 tools/ffmpeg/，不在 PATH 上。不传
  // --ffmpeg-location，yt-dlp 就没法把 B 站 dash 的纯视频流（f100026）与纯音频流（f30280）
  // 合并，只留下两个分片、退出码还是 0，最后发出去的是那个没音轨的 .mp4。
  const ffmpegDir = resolveFfmpegDir(ffmpegPath);
  if (!ffmpegDir) say('[bili] 找不到 ffmpeg，dash 音视频无法合并（下载将失败并尝试站点回退）');
  fs.mkdirSync(outDir, { recursive: true });
  const byteLimit = Math.max(1, Math.min(VIDEO_LIMITS.maxBytes, Number(maxBytes) || BILI_LIMITS.maxBytes));
  let cookieTemp = '';
  const sourceCookie = String(cookieFile || '').trim();
  if (sourceCookie && fs.existsSync(sourceCookie)) {
    try {
      cookieTemp = path.join(outDir, '.bili-cookie-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8) + '.txt');
      fs.copyFileSync(sourceCookie, cookieTemp);
    } catch { cookieTemp = ''; }
  }
  const cookieArgs = cookieTemp ? ['--cookies', cookieTemp] : [];
  try {

  // ① 探元数据（--dump-single-json 不下载正文）
  const probe = await runYtDlp(bin, [...prefix,
    '--no-playlist', '--no-warnings', '--skip-download',
    '--dump-single-json',
    ...cookieArgs,
    '--referer', referer,
    '--user-agent', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
    url
  ], { timeoutMs: 60000 });
  if (!probe.ok) {
    return { ok: false, stage: 'probe', error: pickBiliError(probe.err, '探元数据失败') };
  }
  let meta = null;
  try {
    const line = probe.out.split('\n').reverse().find((l) => l.trim().startsWith('{'));
    meta = line ? JSON.parse(line) : null;
  } catch { meta = null; }
  if (!meta) return { ok: false, stage: 'probe', error: '拿不到视频元数据（可能是番剧/付费/地区限制）' };
  // 所有档位都落在 PCDN 时可能是本次 API 下发了边缘域；重探一次换 CDN，仍不行才回落站点代理。
  for (let attempt = 0; attempt < 2 && deadPcdnHost(meta) && !biliPcdnFreeFormat(meta, { preferQqAvc }); attempt++) {
    say('[bili] 所有档位都在 PCDN 边缘域，重新探一次元数据换 CDN');
    const again = await runYtDlp(bin, [...prefix,
      '--no-playlist', '--no-warnings', '--skip-download', '--dump-single-json',
      ...cookieArgs, '--referer', referer,
      '--user-agent', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
      url
    ], { timeoutMs: 60000 });
    if (!again.ok) break;
    try {
      const line = again.out.split('\n').reverse().find((l) => l.trim().startsWith('{'));
      const nextMeta = line ? JSON.parse(line) : null;
      if (nextMeta) meta = nextMeta;
    } catch {}
  }

  const requestedPart = biliPartNumber(url);
  const extractedPart = Number(/_p(\d+)$/.exec(String(meta.id || ''))?.[1]) || null;
  if (requestedPart && extractedPart !== requestedPart) {
    return { ok: false, stage: 'probe', error: '下载器未能确认链接指定的 B 站分 P' };
  }
  let sourceUrl = String(meta.webpage_url || meta.original_url || url);
  const part = requestedPart ?? extractedPart ?? biliPartNumber(sourceUrl);
  if (part !== null && (part > 1 || biliPartNumber(sourceUrl) !== null)) {
    try {
      const canonical = new URL(sourceUrl);
      canonical.searchParams.set('p', String(part));
      sourceUrl = canonical.href;
    } catch { sourceUrl = url; }
  }
  const exactPart = part > 1;

  const durationValue = Number(meta.duration) || 0;
  const durationSec = Math.round(durationValue);
  const title = String(meta.title || '').slice(0, 120);
  // UP 主：给她做补充说明用（主人 2026-11-12 要求「说明标题、up主、时长」）
  const uploader = String(meta.uploader || meta.channel || meta.creator || '').trim().slice(0, 40);
  const section = requestedSection
    ? resolveVideoClipRange({ ...requestedSection, durationSec: durationValue })
    : null;
  if (section && !section.ok) return { ok: false, stage: 'clip', title, durationSec, error: section.error };
  if (!section && durationValue > BILI_LIMITS.maxDurationSec) {
    return { ok: false, stage: 'limit', title, durationSec, error: '视频 ' + Math.floor(durationSec / 60) + ' 分 ' + (durationSec % 60) + ' 秒，超过 ' + (BILI_LIMITS.maxDurationSec / 60) + ' 分钟上限' };
  }
  const approxBytes = Number(meta.filesize || meta.filesize_approx || 0);
  const estimatedBytes = section && durationValue > 0 ? approxBytes * section.seconds / durationValue : approxBytes;
  if (estimatedBytes > byteLimit) {
    return { ok: false, stage: 'limit', title, durationSec, bytes: estimatedBytes, error: '预估片段 ' + (estimatedBytes / 1048576).toFixed(0) + 'MB，超过 ' + (byteLimit / 1048576).toFixed(0) + 'MB 上限' };
  }

  const downloadFallbackWithAudio = async (srcUrl) => {
    // A section request must never fall back to the whole source video.
    if (requestedSection) return { ok: false, error: 'yt-dlp 截取下载失败，未回退为整条视频' };
    if (exactPart) return { ok: false, error: '备用下载不能核对指定的 B 站分 P' };
    const fb = await downloadFallback(siteDownloadUrl(srcUrl, 'video'), {
      dir: outDir,
      maxBytes: byteLimit,
      downloadMs: BILI_LIMITS.timeoutMs
    });
    if (!fb?.ok || !fb.file || !fs.existsSync(fb.file)) return { ok: false, error: fb?.error || '未知' };
    const audio = await probeAudio(fb.file, { ffmpegDir, platform: process.platform, run: runSync });
    if (requireAudio && audio !== true) {
      say(audio === false
        ? '[bili] 站点下载代理返回无声视频，已丢弃'
        : '[bili] 站点下载代理音轨无法确认，已丢弃');
      try { fs.unlinkSync(fb.file); } catch {}
      return { ok: false, error: audio === false ? '站点回退视频没有音轨' : '站点回退视频音轨无法确认' };
    }
    let bytes = 0;
    try { bytes = fs.statSync(fb.file).size; } catch {}
    if (!bytes || bytes > byteLimit) {
      say('[bili] 站点下载代理视频体积无效或超过上限，已丢弃');
      try { fs.unlinkSync(fb.file); } catch {}
      return { ok: false, error: '站点回退视频超过大小上限' };
    }
    return { ok: true, file: fb.file, bytes };
  };

  // ② 真下载：mp4 合并，1080p 封顶（再高对 QQ 没意义，还慢）
  const id = biliVideoId(url) || 'v' + Date.now();
  // 【2026-11-12 修·并发撞名】原来文件名只有 BV 号，同一个视频被两个会话同时要时，
  // 两个 yt-dlp 会往同一个目标写，后到的那个报 "ERROR: Unable to rename file"
  // （实测 09:47：我手动测的同一条链接和桥接自动下载撞在一起）。
  // 加一个短随机后缀，每次下载各自独立，谁也不踩谁。
  const uniq = Math.random().toString(36).slice(2, 8);
  const tpl = path.join(outDir, id.replace(/[^0-9A-Za-z_]/g, '_') + '.' + uniq + '.%(ext)s');
  const cleanupDownloadParts = (keep = '') => {
    const base = path.basename(tpl).replace('.%(ext)s', '');
    for (const name of fs.readdirSync(outDir)) {
      if (name.startsWith(base + '.') && path.join(outDir, name) !== keep) {
        try { fs.unlinkSync(path.join(outDir, name)); } catch {}
      }
    }
  };

  // ②b 直连分片并发：大视频不走 yt-dlp 单连接，video 4 片 Range + audio 同时下，再交给 finalize 合并。
  let directVia = '';
  const directBase = path.basename(tpl).replace('.%(ext)s', '');
  if (!requestedSection && !exactPart && requireAudio) {
    const sel = biliDirectFormats(meta, { preferQqAvc });
    const vUrl = sel.video && /^https?:\/\//i.test(String(sel.video.url || '')) ? String(sel.video.url) : '';
    const aUrl = sel.audio && /^https?:\/\//i.test(String(sel.audio.url || '')) ? String(sel.audio.url) : '';
    if (vUrl && aUrl) {
      try {
        const [vBytes, aBytes] = await Promise.all([biliHeadSize(vUrl, referer), biliHeadSize(aUrl, referer)]);
        if (vBytes > 0 && aBytes > 0 && vBytes + aBytes <= byteLimit) {
          const ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36';
          const vFile = path.join(outDir, biliFormatFileName(directBase, sel.video, 'mp4'));
          const aFile = path.join(outDir, biliFormatFileName(directBase, sel.audio, 'm4a'));
          const rbVideo = shouldUseRayburst(vBytes);
          const rbAudio = shouldUseRayburst(aBytes);
          say('[bili] 直连下载：视频 ' + (vBytes / 1048576).toFixed(1) + 'MB' + (rbVideo ? ' → Rayburst' : ' × 4') + ' + 音频 ' + (aBytes / 1048576).toFixed(1) + 'MB' + (rbAudio ? ' → Rayburst' : ''));
          const fetchVideo = async () => {
            if (rbVideo) {
              try {
                await downloadRayburstFile(vUrl, vFile, { totalBytes: vBytes, referer, userAgent: ua, timeoutMs: BILI_LIMITS.timeoutMs });
                say('[bili] Rayburst 视频下载完成 ' + (vBytes / 1048576).toFixed(1) + 'MB');
                return;
              } catch (error) {
                say('[bili] Rayburst 视频未成，回落分片并发：' + String(error?.message || error).slice(0, 100));
                for (const file of [vFile, vFile + '.aria2']) { try { fs.unlinkSync(file); } catch {} }
              }
            }
            await safeFetchRangedToFile(vUrl, vFile, vBytes, { referer, userAgent: ua, timeoutMs: BILI_LIMITS.timeoutMs, chunks: 4 });
          };
          const fetchAudio = async () => {
            if (rbAudio) {
              try {
                await downloadRayburstFile(aUrl, aFile, { totalBytes: aBytes, referer, userAgent: ua, timeoutMs: BILI_LIMITS.timeoutMs });
                say('[bili] Rayburst 音频下载完成 ' + (aBytes / 1048576).toFixed(1) + 'MB');
                return;
              } catch (error) {
                say('[bili] Rayburst 音频未成，回落单连接：' + String(error?.message || error).slice(0, 100));
                for (const file of [aFile, aFile + '.aria2']) { try { fs.unlinkSync(file); } catch {} }
              }
            }
            await safeFetchRawToFile(aUrl, aFile, aBytes, { referer, userAgent: ua, timeoutMs: BILI_LIMITS.timeoutMs });
          };
          await Promise.all([fetchVideo(), fetchAudio()]);
          directVia = 'direct-parallel';
          say('[bili] 直连下载完成 ' + ((vBytes + aBytes) / 1048576).toFixed(1) + 'MB');
        }
      } catch (error) {
        cleanupDownloadParts();
        say('[bili] 直连分片未成，回落 yt-dlp：' + String(error?.message || error).slice(0, 100));
      }
    }
  }

  // 【2026-11-24 修·PCDN 直链】B 站把直链下发到 *.edge.mountaintoys.cn:4483 时，
  // 本机（FlClash TUN + fake-ip）与任何代理出口都握不上手，yt-dlp 只会白跑 10 次重试。
  // 先看元数据里的 CDN 域，命中就直接走站点下载代理；否则照常 yt-dlp，失败也回落代理。
  const pcdn = deadPcdnHost(meta);
  const pcdnFreeFormat = pcdn && !exactPart
    ? biliPcdnFreeFormat(meta, { preferQqAvc: preferQqAvc && !section && requireAudio })
    : '';
  let dl = { ok: false, out: '', err: '' };
  let ytErr = '';
  if (!directVia && pcdn && !exactPart && !pcdnFreeFormat) {
    ytErr = '直链落在 PCDN 边缘域 ' + pcdn + '（本机不可达）';
    say('[bili] ' + ytErr + '，跳过 yt-dlp 改用站点下载代理');
  } else if (!directVia) {
    const format = pcdnFreeFormat || (preferQqAvc && !section && requireAudio ? qqBiliFormat(meta, byteLimit) : YTDLP_FORMAT_1080P);
    if (pcdnFreeFormat) say('[bili] 检测到 PCDN，改用非 PCDN 直连档位：' + pcdnFreeFormat);
    else if (format !== YTDLP_FORMAT_1080P) say('[bili] 同档优先下载 H.264，避免 QQ 上传前转码');
    dl = await runYtDlp(bin, buildYtDlpDownloadArgs({
      prefix,
      commonArgs: [
        '--no-playlist', '--no-warnings', '--no-progress',
        ...cookieArgs,
        '--referer', referer,
        '--user-agent', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
      ],
      format,
      extraArgs: section ? buildYtDlpSectionArgs(section) : [],
      ffmpegDir,
      output: tpl,
      url,
    }), { timeoutMs: BILI_LIMITS.timeoutMs });
    if (!dl.ok) {
      ytErr = pickBiliError(dl.err, '下载失败');
      say(requestedSection
        ? '[bili] yt-dlp 片段下载失败（' + ytErr + '），不会回退成整条视频'
        : '[bili] yt-dlp 下载失败（' + ytErr + '），改用站点下载代理');
    }
  }

  if (!dl.ok && !directVia) {
    cleanupDownloadParts();
    if (requestedSection) {
      return { ok: false, stage: 'clip', title, durationSec, error: ytErr || 'yt-dlp 片段下载失败，未回退为整条视频' };
    }
    const srcUrl = sourceUrl;
    const fb = await downloadFallbackWithAudio(srcUrl);
    if (fb.ok) {
      say('[bili] 站点下载代理成功 ' + (fb.bytes / 1048576).toFixed(2) + 'MB（via=dyx）');
      return { ok: true, file: fb.file, title, uploader, durationSec, bytes: fb.bytes, via: 'dyx', sourceUrl: srcUrl };
    }
    const fbErr = String(fb.error || '未知').slice(0, 120);
    say('[bili] 站点下载代理也失败：' + fbErr);
    return { ok: false, stage: 'download', title, durationSec, error: (ytErr + '｜兜底失败：' + fbErr).slice(0, 220) };
  }
  // 找落盘文件（模板里的 %(ext)s 会变成 .mp4 / .mkv）。
  // 【2026-12-10 修】不能只挑最大的 .mp4 —— yt-dlp 没合并时留下的是「纯视频分片」，
  // 真正的声音在旁边的 .f30280.m4a 里。统一交给 finalizeDownload：优先用合并好的成品，
  // 没有就自己 -c copy 合并，最后再用 ffprobe 验一次音轨。
  const base = path.basename(tpl).replace('.%(ext)s', '');
  const fin = await finalize(outDir, base, { ffmpegDir, requireAudio, log: say, platform: process.platform, run: runSync });
  if (!fin.file) {
    cleanupDownloadParts();
    if (requestedSection) {
      return { ok: false, stage: 'clip', title, durationSec, error: 'yt-dlp 片段下载未生成可用成品，未回退为整条视频' };
    }
    const srcUrl = sourceUrl;
    const fb = await downloadFallbackWithAudio(srcUrl);
    if (fb.ok) {
      say('[bili] yt-dlp 成品无法合并，站点下载代理成功 ' + (fb.bytes / 1048576).toFixed(2) + 'MB（via=dyx）');
      return { ok: true, file: fb.file, title, uploader, durationSec, bytes: fb.bytes, via: 'dyx', sourceUrl: srcUrl };
    }
    return { ok: false, stage: 'audio', title, durationSec, error: '下载命令成功但音视频无法合并｜站点回退失败：' + String(fb.error || '未知').slice(0, 120) };
  }
  if (requireAudio && fin.audio !== true) {
    const audioError = fin.expectedAudio
      ? '音视频合并失败或无法确认成品音轨'
      : (fin.audio === false ? '下载成品没有音轨' : '无法确认下载成品音轨');
    say('[bili] ' + audioError + '，丢弃无声 yt-dlp 成品并尝试站点下载代理');
    if (requestedSection) {
      cleanupDownloadParts();
      return { ok: false, stage: 'audio', title, uploader, durationSec, error: audioError + '，未回退为整条视频' };
    }
    const srcUrl = sourceUrl;
    const fb = await downloadFallbackWithAudio(srcUrl);
    if (fb.ok) {
      say('[bili] 站点下载代理成功 ' + (fb.bytes / 1048576).toFixed(2) + 'MB（via=dyx，替代无声视频）');
      cleanupDownloadParts(fin.file);
      return { ok: true, file: fb.file, title, uploader, durationSec, bytes: fb.bytes, via: 'dyx', sourceUrl: srcUrl };
    }
    const fbErr = String(fb.error || '未知').slice(0, 120);
    return { ok: false, stage: 'audio', title, uploader, durationSec, error: audioError + '｜站点回退失败：' + fbErr };
  }
  const file = fin.file;
  const bytes = fin.bytes;
  if (bytes > byteLimit) {
    try { fs.unlinkSync(file); } catch {}
    cleanupDownloadParts();
    return { ok: false, stage: 'limit', title, durationSec, bytes, error: '实际 ' + (bytes / 1048576).toFixed(0) + 'MB，超过 ' + (byteLimit / 1048576).toFixed(0) + 'MB 上限，已删' };
  }
  cleanupDownloadParts(file);
  return { ok: true, file, title, uploader, durationSec: section ? Math.round(section.seconds) : durationSec,
        sourceDurationSec: durationValue, clipStartSec: section?.startSec, clipSeconds: section?.seconds, bytes, sourceUrl };
  } finally {
    if (cookieTemp) { try { fs.unlinkSync(cookieTemp); } catch {} }
  }
}

/** 封面统一放视频目录下的 covers/ 子目录，和视频分开存放。 */
export const BILI_COVERS_DIRNAME = 'covers';
export function biliCoversDir(dir) {
  const d = String(dir || '').trim();
  return d ? path.join(d, BILI_COVERS_DIRNAME) : '';
}

/** 清理 N 天前的落盘视频与封面（每会话定期调，不阻塞）。 */
export function cleanupBiliCache(dir, keepDays = BILI_LIMITS.keepDays) {
  const d = String(dir || '').trim();
  if (!d || !fs.existsSync(d)) return 0;
  const cutoff = Date.now() - keepDays * 24 * 60 * 60 * 1000;
  let removed = 0;
  const sweep = (folder) => {
    let names;
    try { names = fs.readdirSync(folder); } catch { return; }
    for (const f of names) {
      const p = path.join(folder, f);
      try {
        const st = fs.statSync(p);
        if (st.isFile() && st.mtimeMs < cutoff) { fs.unlinkSync(p); removed++; }
      } catch {}
    }
  };
  sweep(d);
  sweep(biliCoversDir(d));
  return removed;
}

// ── 视频封面（2026-12-07 修）──────────────────────────────────────────────
// 17:07 线上事故：一条不足 1 秒的媒体，封面永远出不来。两个原因叠在一起：
//   ① 取样固定 seek 到 1 秒 —— 视频只有 0.x 秒时这一帧根本不存在，ffmpeg 退 0 但不产文件；
//   ② MJPEG 编码器只接受 full-range YUV，非 full-range 输入直接报
//      'Non full-range YUV is not supported by this codec'，于是连正常视频都可能没封面。
// 现在：正常仍按 1 秒取样；1 秒取不到（或失败）退回首帧；编码统一用 full-range 的 JPEG 像素格式。
export const THUMB_MIN_BYTES = 2000;

/** 封面 ffmpeg 参数（纯函数，便于离线单测）。 */
export function videoThumbArgs({ videoPath, out, seekSec = 1, width = 360, quality = 4 }) {
  return ['-v', 'error', '-y', '-ss', String(seekSec), '-i', String(videoPath),
    '-frames:v', '1', '-vf', 'scale=' + (Number(width) || 360) + ':-1', '-q:v', String(Number(quality) || 4),
    '-pix_fmt', 'yuvj420p', String(out)];
}

/**
 * 生成视频封面；成功返回图片路径，失败返回空串。
 * 取样顺序：1 秒 → 首帧（只在这两步，不额外乱试）。
 * @param {string} videoPath 本地视频
 * @param {object} [opts] out（必填）/ ffmpegPath / width / quality / timeoutMs / runProcess / spawn（旧测试注入）/ log
 */
export async function makeVideoThumb(videoPath, opts = {}) {
  const out = String(opts.out || '').trim();
  const src = String(videoPath || '').trim();
  if (!out || !src) return '';
  const ffmpeg = String(opts.ffmpegPath || process.env.FFMPEG_PATH || 'ffmpeg');
  const run = opts.runProcess ?? runMediaProcess;
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const width = Number(opts.width) || 360;
  const timeoutMs = Number(opts.timeoutMs) || 60000;
  for (const seekSec of [1, 0]) {
    // 先删旧封面：同名视频换内容后，残留的旧 .thumb.jpg 会被当成本次成功产物。
    try { fs.unlinkSync(out); } catch {}
    const args = videoThumbArgs({ videoPath: src, out, seekSec, width });
    let r = null;
    try {
      r = typeof opts.spawn === 'function'
        ? await opts.spawn(ffmpeg, args, { encoding: 'utf8', timeout: timeoutMs })
        : await run(ffmpeg, args, { timeoutMs, stage: 'video-thumbnail' });
    }
    catch (error) { r = { status: -1, stderr: String(error?.message ?? error) }; }
    let size = 0;
    try { size = fs.statSync(out).size; } catch {}
    if (r && r.status === 0 && size > THUMB_MIN_BYTES) return out;
    log('[bili] 封面取样失败（seek=' + seekSec + 's，' + size + 'B）：' + String(r?.stderr || r?.error?.message || '').trim().slice(0, 120));
    try { fs.unlinkSync(out); } catch {}
  }
  return '';
}

