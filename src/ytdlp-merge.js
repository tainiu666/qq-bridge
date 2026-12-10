// yt-dlp 分片合并与音轨兜底（2026-12-10 新增）
//
// 事故现场：state/bili/ 里每条 B 站视频都躺着两个分片——
//   b23_D9YcwEz.itsi55.f100026.mp4（纯视频 14.2MB）
//   b23_D9YcwEz.itsi55.f30280.m4a （纯音频  1.4MB）
// 发出去的是那个 .mp4，所以桥接发的视频一直没声音。
//
// 根因不是"没下音频"，而是"没合并"：
//   · ffprobe 已确认那两个 .mp4 里只有 1 条 video 流（av1 / hevc），没有任何 audio 流；
//   · ffmpeg 只装在 tools/ffmpeg/，**不在 PATH 上**（which -a ffmpeg 为空）；
//   · bili-video.js / ytdlp-video.js 调 yt-dlp 时没传 --ffmpeg-location，
//   · 于是 yt-dlp 打印 WARNING（又被 --no-warnings 吞掉）后原样留下两个分片，退出码仍是 0；
//   · 末尾的"找落盘文件"只认 .mp4/.mkv/... ，.m4a 不在白名单里，就挑走了最大的纯视频分片。
//
// 这个模块干三件事：解析 ffmpeg 目录 / 认清"最终文件 vs 分片" / 自己用 -c copy 合并并验音轨。
// 纯函数 + 单进程 spawn，测试可以注入 spawn 与假目录。

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const VIDEO_RE = /\.(mp4|mkv|webm|flv|m4v)$/i;
const AUDIO_EXT_RE = /\.(m4a|aac|opus|ogg|mp3)$/i;
// yt-dlp 多流下载的分片名：base.f<format_id>.<ext>（f100026 / f30280 / f140-drc 之类）
const PART_RE = /\.f[0-9][0-9A-Za-z_-]*\.[0-9A-Za-z]+$/;

/** ffmpeg 可执行文件名（按平台）。 */
export function ffmpegName(platform = process.platform) {
  return platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
}

/** ffprobe 可执行文件名（按平台）。 */
export function ffprobeName(platform = process.platform) {
  return platform === 'win32' ? 'ffprobe.exe' : 'ffprobe';
}

/**
 * 找到装着 ffmpeg 的目录（yt-dlp 的 --ffmpeg-location 接受目录，也接受可执行文件路径；
 * 这里统一回目录，因为它要顺带找同目录的 ffprobe）。
 * 顺序：显式传入 → FFMPEG_PATH → 仓库 tools/ffmpeg/ → PATH。
 * 都找不到返回空串，让调用方保持原行为（不传 --ffmpeg-location）。
 */
export function resolveFfmpegDir(explicit = '', { platform = process.platform, exists = fs.existsSync } = {}) {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const toDir = (value) => {
    const s = String(value || '').trim();
    if (!s) return '';
    let isDirectory = false;
    try { isDirectory = fs.statSync(s).isDirectory(); } catch {}
    const exe = isDirectory ? path.join(s, ffmpegName(platform))
      : (new RegExp('ffmpeg(\\.exe)?$', 'i').test(s) ? s : path.join(s, ffmpegName(platform)));
    try { return exists(exe) ? path.dirname(exe) : ''; } catch { return ''; }
  };
  for (const candidate of [explicit, process.env.FFMPEG_PATH, path.join(repoRoot, 'tools', 'ffmpeg', 'ffmpeg.exe')]) {
    const dir = toDir(candidate);
    if (dir) return dir;
  }
  const pathEntries = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const entry of pathEntries) {
    const dir = toDir(entry);
    if (dir) return dir;
  }
  return '';
}

/**
 * 认清一次下载产出了什么。
 * final     ：已合并好的成品（没有 .f<id> 段），优先取最大的；
 * videoPart ：纯视频分片；
 * audioPart ：纯音频分片（.m4a/.aac/...）。
 */
export function pickDownloadedParts(outDir, base, { readdir = fs.readdirSync, size = (p) => fs.statSync(p).size } = {}) {
  const empty = { all: [], final: '', finals: [], videoPart: '', audioPart: '' };
  const prefix = String(base || '') + '.';
  if (!base) return empty;
  let names = [];
  try { names = readdir(outDir).filter((name) => String(name).startsWith(prefix)); } catch { return empty; }
  const abs = (name) => path.join(outDir, name);
  const bytes = (name) => { try { return Number(size(abs(name))) || 0; } catch { return 0; } };
  const bySizeDesc = (list) => list.sort((a, b) => bytes(b) - bytes(a));
  const parts = names.filter((name) => PART_RE.test(name) && !/\.part$/i.test(name));
  const finals = bySizeDesc(names.filter((name) => !PART_RE.test(name) && VIDEO_RE.test(name) && !/\.part$/i.test(name)));
  const videoPart = bySizeDesc(parts.filter((name) => !AUDIO_EXT_RE.test(name)))[0] || '';
  const audioPart = bySizeDesc(parts.filter((name) => AUDIO_EXT_RE.test(name)))[0] || '';
  return { all: names, final: finals[0] || '', finals, videoPart, audioPart };
}

/** 这个文件里到底有没有音轨。true / false / null（ffprobe 不可用或探测失败 → 不知道）。 */
export function hasAudioStream(file, { ffmpegDir = '', platform = process.platform, run = spawnSync } = {}) {
  if (!ffmpegDir) return null;
  const probe = path.join(ffmpegDir, ffprobeName(platform));
  try { if (!fs.existsSync(probe)) return null; } catch { return null; }
  try {
    const r = run(probe, ['-v', 'error', '-select_streams', 'a',
      '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', String(file)],
    { encoding: 'utf8', timeout: 30000, windowsHide: true });
    if (!r || r.status !== 0) return null;
    return /audio/i.test(String(r.stdout || ''));
  } catch { return null; }
}

/**
 * 用 -c copy 把纯视频分片 + 纯音频分片拼成成品（不重编码，几秒完成）。
 * copy 失败（例如 opus 塞进 mp4）再退一次「视频直拷 + 音频转 AAC」。
 */
export function mergeParts(videoPart, audioPart, out, { ffmpegDir = '', platform = process.platform, run = spawnSync } = {}) {
  const ff = path.join(ffmpegDir || '', ffmpegName(platform));
  const base = ['-y', '-hide_banner', '-loglevel', 'error', '-i', String(videoPart)];
  if (audioPart) base.push('-i', String(audioPart));
  const plans = audioPart
    ? [['-map', '0:v:0', '-map', '1:a:0', '-c', 'copy', '-movflags', '+faststart', String(out)],
      ['-map', '0:v:0', '-map', '1:a:0', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', String(out)]]
    : [['-map', '0:v:0', '-c', 'copy', '-movflags', '+faststart', String(out)]];
  for (const tail of plans) {
    try { fs.unlinkSync(out); } catch {}
    const r = run(ff, [...base, ...tail], { encoding: 'utf8', timeout: 300000, windowsHide: true });
    let bytes = 0;
    try { bytes = fs.statSync(out).size; } catch { bytes = 0; }
    if (r && r.status === 0 && bytes > 8192) return { ok: true, file: out, bytes };
  }
  try { fs.unlinkSync(out); } catch {}
  return { ok: false };
}

/**
 * 下载后的统一收口：优先用 yt-dlp 自己合并好的成品；没有就自己合；再验一次音轨。
 * 返回 { file, bytes, merged, audio }：audio 为 false 表示"这个文件确实没音轨"，
 * 调用方不得把它当普通下载成功发送。
 */
export function finalizeDownload(outDir, base, {
  ffmpegDir = '', platform = process.platform, run = spawnSync, log = () => {},
} = {}) {
  const parts = pickDownloadedParts(outDir, base);
  const abs = (name) => path.join(outDir, name);
  const merged = abs(String(base) + '.audiofix-' + process.pid + '-' + Date.now() + '.mp4');
  // 【2026-12-10 修】parts 里存的是文件名，返回给调用方的必须是绝对路径：
  // 上游（bridge）会拿它去 ffprobe、发 QQ、算大小，相对名一律对不上。
  let file = parts.final ? abs(parts.final) : '';
  let didMerge = false;
  let audio = file ? hasAudioStream(file, { ffmpegDir, platform, run }) : null;

  if (parts.audioPart && file && audio === false) {
    const videoInput = parts.videoPart ? abs(parts.videoPart) : file;
    const r = mergeParts(videoInput, abs(parts.audioPart), merged, { ffmpegDir, platform, run });
    if (r.ok) {
      const old = file;
      file = merged;
      didMerge = true;
      audio = true;
      log('[video] 无声最终文件补合并完成（' + (r.bytes / 1048576).toFixed(2) + 'MB）：' + path.basename(videoInput) + ' + ' + parts.audioPart);
      try { fs.unlinkSync(old); } catch {}
      if (parts.videoPart && old !== abs(parts.videoPart)) try { fs.unlinkSync(abs(parts.videoPart)); } catch {}
      try { fs.unlinkSync(abs(parts.audioPart)); } catch {}
    } else {
      log('[video] 无声最终文件补合并失败：' + path.basename(file));
    }
  }

  if (!file && parts.videoPart) {
    if (parts.audioPart) {
      const r = mergeParts(abs(parts.videoPart), abs(parts.audioPart), merged, { ffmpegDir, platform, run });
      if (r.ok) {
        file = merged;
        didMerge = true;
        log('[video] 分片合并完成（' + (r.bytes / 1048576).toFixed(2) + 'MB）:' + parts.videoPart + ' + ' + parts.audioPart);
        for (const stale of [parts.videoPart, parts.audioPart]) {
          try { fs.unlinkSync(abs(stale)); } catch {}
        }
      } else {
        log('[video] 分片合并失败：' + parts.videoPart);
        return { file: '', bytes: 0, merged: false, audio: null, expectedAudio: true, mergeFailed: true };
      }
    } else {
      log('[video] 只下到纯视频分片（没有音轨分片）：' + parts.videoPart);
      file = abs(parts.videoPart);
    }
  }

  if (!file) return { file: '', bytes: 0, merged: false, audio: null };
  let bytes = 0;
  try { bytes = fs.statSync(file).size; } catch { bytes = 0; }
  if (audio === null) audio = hasAudioStream(file, { ffmpegDir, platform, run });
  if (audio === false) log('[video] ⚠ 这个文件没有音轨（ffprobe 确认）：' + path.basename(file));
  if (audio === true) {
    for (const stale of [parts.videoPart, parts.audioPart]) {
      if (stale && abs(stale) !== file) try { fs.unlinkSync(abs(stale)); } catch {}
    }
  }
  return { file, bytes, merged: didMerge, audio, expectedAudio: Boolean(parts.audioPart) };
}
