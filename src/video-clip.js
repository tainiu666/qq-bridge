import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { videoCommandText } from './share-card.js';

export const VIDEO_CLIP_LIMITS = Object.freeze({
  maxSeconds: 120,
  maxStartSec: 43200,
  maxBytes: 200 * 1024 * 1024,
});

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLIP_TIME_PRECISION = 1000;

function normalizeClipTime(seconds) {
  return Math.round(Number(seconds) * CLIP_TIME_PRECISION) / CLIP_TIME_PRECISION;
}

/** Resolve an exact or middle clip range against optional source duration metadata. */
export function resolveVideoClipRange({ startSec, seconds = 10, position = '', durationSec = 0 } = {}) {
  const length = Number(seconds);
  if (!Number.isFinite(length) || length < 1 || length > VIDEO_CLIP_LIMITS.maxSeconds) {
    return { ok: false, error: `截取时长须为 1 至 ${VIDEO_CLIP_LIMITS.maxSeconds} 秒` };
  }
  if (position && position !== 'middle') return { ok: false, error: 'position 只支持 middle' };
  if (position === 'middle' && startSec !== undefined) return { ok: false, error: 'middle 与 startSec 只能指定一个' };

  const duration = Number(durationSec);
  let start = position === 'middle'
    ? (Number.isFinite(duration) && duration > 0 ? Math.max(0, (duration - length) / 2) : NaN)
    : Number(startSec ?? 0);
  if (position === 'middle' && !Number.isFinite(start)) {
    return { ok: false, error: '无法取得视频时长，不能定位中间片段' };
  }
  if (!Number.isFinite(start) || start < 0 || start > VIDEO_CLIP_LIMITS.maxStartSec) {
    return { ok: false, error: '截取起点无效或超出 12 小时范围' };
  }
  if (Number.isFinite(duration) && duration > 0) {
    if (start >= duration) return { ok: false, error: '截取起点已超过视频时长' };
    const normalizedStart = normalizeClipTime(start);
    const actualSeconds = normalizeClipTime(Math.min(length, duration - start));
    if (actualSeconds < 1) return { ok: false, error: '视频剩余时长不足 1 秒，无法截取' };
    return { ok: true, startSec: normalizedStart, seconds: actualSeconds, durationSec: duration };
  }
  return { ok: true, startSec: normalizeClipTime(start), seconds: normalizeClipTime(length), durationSec: 0 };
}

export function buildVideoClipArgs(input, output, { startSec, seconds } = {}) {
  return [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-ss', String(startSec), '-i', String(input), '-t', String(seconds),
    '-map', '0:v:0', '-map', '0:a:0?',
    '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '128k', '-ac', '2',
    '-movflags', '+faststart', String(output),
  ];
}

function ytdlpTimestamp(seconds) {
  const milliseconds = Math.round(Number(seconds) * 1000);
  const hours = Math.floor(milliseconds / 3600000);
  const minutes = Math.floor((milliseconds % 3600000) / 60000);
  const remainder = ((milliseconds % 60000) / 1000).toFixed(3).padStart(6, '0');
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${remainder}`;
}

export function buildYtDlpSectionArgs({ startSec, seconds } = {}) {
  const start = normalizeClipTime(startSec);
  const length = normalizeClipTime(seconds);
  if (!Number.isFinite(start) || start < 0 || start > VIDEO_CLIP_LIMITS.maxStartSec
    || !Number.isFinite(length) || length < 1 || length > VIDEO_CLIP_LIMITS.maxSeconds) {
    throw new RangeError('yt-dlp 视频截取范围无效');
  }
  return ['--download-sections', `*${ytdlpTimestamp(start)}-${ytdlpTimestamp(start + length)}`, '--force-keyframes-at-cuts'];
}

/** Stable identity for one requested clip while retaining the source lock separately. */
export function videoClipVariantId(sourceId, { startSec = 0, seconds = 10, position = '' } = {}) {
  const source = String(sourceId || '').trim();
  const start = normalizeClipTime(startSec);
  const length = normalizeClipTime(seconds);
  if (!source || !Number.isFinite(start) || start < 0 || !Number.isFinite(length) || length < 1) return '';
  const range = position === 'middle' ? `middle:${length}` : `start:${start}:${length}`;
  return 'clip:' + crypto.createHash('sha256').update(source + '|' + range).digest('hex');
}

/** Keep tool responses and CLI diagnostics concise without exposing filesystem paths. */
export function safeVideoClipError(error) {
  const message = String(error?.message ?? error ?? '').trim();
  if (!message) return '视频裁剪失败';
  if (/^(?:截取时长须为 1 至 \d+ 秒|截取起点无效或超出 12 小时范围|起点无效|position 只支持 middle|middle 与 startSec 只能指定一个|无法取得视频时长，不能定位中间片段|截取起点已超过视频时长|视频剩余时长不足 1 秒，无法截取|视频文件不存在或不可读|视频路径不是普通文件|path 只允许工作区或桥接 state 内的文件|视频文件为空或不是普通文件|没有配置可用的 ffmpeg|截取片段仍超过 QQ 视频发送的 200MB 上限|yt-dlp 截取下载失败，未回退为整条视频|下载器返回片段长度与请求不符，拒绝发送|裁剪成品时长与请求不符，拒绝发送|截取片段没有音轨|无法确认截取片段音轨|截取成品为空或超过 200MB 发送上限|视频裁剪或编码失败|视频文件不存在)$/.test(message)) {
    return message;
  }
  if (/^ffmpeg 执行超时$/.test(message)) return message;
  if (/^ffmpeg 启动失败：/.test(message)) return 'ffmpeg 启动失败，请检查桥接的 ffmpeg 配置';
  return '视频裁剪处理失败，请查看桥接日志';
}

export function videoClipDownloadError(stage, error) {
  const safe = safeVideoClipError(error);
  if (safe !== '视频裁剪处理失败，请查看桥接日志') return safe;
  if (stage === 'probe') return '无法读取视频链接，可能需要登录、受地区限制或已删除';
  if (stage === 'limit') return '视频片段超过允许的时长或文件大小上限';
  if (stage === 'audio') return '下载片段没有可确认的音轨，已拒绝发送';
  if (stage === 'download' || stage === 'clip') return 'yt-dlp 片段下载失败，未回退为整条视频';
  return '视频裁剪处理失败，请查看桥接日志';
}

/** Resolve a user-supplied source inside an allowed root, following symlinks before acceptance. */
export function resolveAllowedVideoPath(source, roots, { realpath = fs.realpathSync, stat = fs.statSync } = {}) {
  const raw = String(source ?? '').trim();
  if (!raw) return { ok: false, error: '缺少本地视频路径' };
  let actual;
  try { actual = realpath(path.resolve(raw)); }
  catch { return { ok: false, error: '视频文件不存在或不可读' }; }
  let info;
  try { info = stat(actual); }
  catch { return { ok: false, error: '视频文件不存在或不可读' }; }
  if (!info.isFile()) return { ok: false, error: '视频路径不是普通文件' };
  const inside = roots.some((root) => {
    let resolvedRoot;
    try { resolvedRoot = realpath(path.resolve(root)); }
    catch { return false; }
    const relative = path.relative(resolvedRoot, actual);
    return relative === '' || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative));
  });
  return inside ? { ok: true, path: actual } : { ok: false, error: 'path 只允许工作区或桥接 state 内的文件' };
}

function runFfmpeg(command, args, { timeoutMs = 300000 } = {}) {
  return new Promise((resolve) => {
    let child;
    try { child = spawn(command, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }); }
    catch (error) { resolve({ status: -1, error }); return; }
    let stderr = '';
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      finish({ status: -1, error: new Error('ffmpeg 执行超时') });
    }, timeoutMs);
    child.stderr?.on('data', (chunk) => {
      stderr += chunk;
      if (stderr.length > 4000) stderr = stderr.slice(-4000);
    });
    child.on('error', (error) => finish({ status: -1, error, stderr }));
    child.on('close', (status) => finish({ status: status ?? -1, stderr }));
  });
}

/** Cut a local source accurately and encode a QQ-compatible MP4 with its audio track. */
export async function clipVideo(input, {
  output,
  startSec = 0,
  seconds = 10,
  ffmpegPath = '',
  run = runFfmpeg,
} = {}) {
  const source = String(input || '');
  const target = String(output || '');
  if (!source || !target) return { ok: false, error: '缺少视频输入或输出路径' };
  try {
    const stat = fs.statSync(source);
    if (!stat.isFile() || stat.size < 512) return { ok: false, error: '视频文件为空或不是普通文件' };
  } catch { return { ok: false, error: '视频文件不存在或不可读' }; }
  const range = resolveVideoClipRange({ startSec, seconds });
  if (!range.ok) return range;
  const ffmpeg = String(ffmpegPath || '').trim();
  if (!ffmpeg) return { ok: false, error: '没有配置可用的 ffmpeg' };
  let result;
  try {
    result = await run(ffmpeg, buildVideoClipArgs(source, target, range), {
      encoding: 'utf8', timeout: 300000, windowsHide: true,
    });
  } catch (error) {
    try { fs.unlinkSync(target); } catch {}
    return { ok: false, error: 'ffmpeg 启动失败：' + String(error?.message ?? error).slice(0, 120) };
  }
  let bytes = 0;
  try { bytes = fs.statSync(target).size; } catch {}
  if (!result || result.status !== 0 || bytes < 8192) {
    try { fs.unlinkSync(target); } catch {}
    return { ok: false, error: '视频裁剪或编码失败' };
  }
  if (bytes > VIDEO_CLIP_LIMITS.maxBytes) {
    try { fs.unlinkSync(target); } catch {}
    return { ok: false, error: '截取片段仍超过 QQ 视频发送的 200MB 上限' };
  }
  return { ok: true, file: target, bytes, startSec: range.startSec, seconds: range.seconds };
}

export function detectVideoClipIntent(text) {
  const value = videoCommandText(text);
  const amount = '(?:\\d+(?:\\.\\d+)?|[零一二两三四五六七八九十百]+)';
  const secondReference = `(?:第\\s*)?${amount}\\s*(?:秒|s)`;
  const clockReference = '\\d{1,2}:\\d{2}(?:\\.\\d+)?';
  const explicitClip = /(?:帮我|帮忙|麻烦|请|给我|发我|要|能不能|可以).{0,10}(?:截取|截出|截一下|截一段|剪辑|剪一下|剪一段|裁剪|裁切|裁一下|裁一段)|(?:把|将).{0,8}(?:视频|片段|这段).{0,8}(?:截|剪|裁)|(?:截取|剪辑|裁剪|裁切)(?:一下|一段|视频|这段|这个视频)|(?:截|剪|裁)(?:一下|一段)(?:这个|这条)?(?:视频|这段|片段)|\b(?:clip|cut)\s*(?:the\s*)?video\b/i;
  const openingOrMiddle = new RegExp(`(?:前|开头|头|中间|正中间)\\s*${amount}\\s*秒`, 'i');
  const directRange = new RegExp(`^\\s*(?:(?:请|帮我|给我|发我|发|看|要|截取?|剪取?|裁剪?|取|视频的?)\\s*)*(?:前|开头|头|中间|正中间)\\s*${amount}\\s*秒(?:钟)?(?:\\s*(?:吧|呗|一下|就行|可以))?\\s*[。！!？?]*$`, 'i');
  // 「看」不能单独算裁剪动作。否则「第十秒看到笑死我了」会被当成截取要求，
  // 进而锁住整条视频并阻止正常回传。保留「我想看」这个完整的明确请求。
  const requestAction = '(?:发给我|发我|发一下|发出来|给我|帮我|截取|截一下|剪取|剪一下|裁一下|取一段|我想看)';
  const requestedRange = new RegExp(`${requestAction}.{0,12}${openingOrMiddle.source}|${openingOrMiddle.source}.{0,12}${requestAction}`, 'i');
  const timeRange = new RegExp(`(?:从\\s*)?(?:${clockReference}\\s*(?:到|至|[-~～])\\s*${clockReference}|(?:第\\s*)?${amount}\\s*(?:秒|s)\\s*(?:到|至|[-~～])\\s*(?:第\\s*)?${amount}\\s*(?:秒|s)?|(?:第\\s*)?${amount}\\s*(?:到|至|[-~～])\\s*(?:第\\s*)?${amount}\\s*(?:秒|s))`, 'i');
  const directTimeRange = new RegExp(`^(?:视频\\s*)?${timeRange.source}(?:\\s*(?:这段|那段|这一段|那一段|吧))?\\s*[。！!？?]*$`, 'i');
  const timedSegment = new RegExp(`(?:${secondReference}|${clockReference}).{0,12}${requestAction}|${requestAction}.{0,12}(?:${secondReference}|${clockReference})`, 'i');
  const plainOpening = new RegExp(`^(?:(?:前|开头|头|中间|正中间)\\s*${amount}\\s*秒)(?:\\s*(?:这段|那段|这一段|那一段|吧|一下))?$`, 'i');
  if (/(?:不要|别|不需要|不用|无需).{0,5}(?:截|剪|裁)/i.test(value)) return false;
  return explicitClip.test(value)
    || directRange.test(value)
    || requestedRange.test(value)
    || plainOpening.test(value)
    || /(?:中间|正中间).{0,4}(?:截取|截一下|剪一下|裁一下)|(?:截取|截一下|剪一下|裁一下).{0,4}(?:中间|正中间)/i.test(value)
    || directTimeRange.test(value)
    || timedSegment.test(value);
}
