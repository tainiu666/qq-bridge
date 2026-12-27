import { VIDEO_LIMITS } from './video-limits.js';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { resolveFfmpegDir } from './ytdlp-merge.js';

/** Prepare video metadata, thumbnails and PC-compatible encoding before QQ upload. */
export function createQqVideoPreparation({
  getFfmpegPath,
  runProcess,
  makeThumbnail,
  probeAudio,
  fsImpl = fs,
  pathImpl = path,
  now = Date.now,
  log = () => {},
} = {}) {
  function ffmpegPath() {
    return String(getFfmpegPath?.() || 'ffmpeg');
  }

  function ffprobePath(ffmpeg = ffmpegPath()) {
    return ffmpeg.replace(/ffmpeg(\.exe)?$/i, 'ffprobe$1');
  }

  // 裸命令（如 'ffmpeg'）按 PATH 查找，不能拿当前目录做 existsSync；显式/绝对路径缺失则视为不可用。
  function commandAvailable(command) {
    const value = String(command || '').trim();
    if (!value) return false;
    const hasPath = pathImpl.isAbsolute?.(value) || /[\\/]/.test(value);
    if (hasPath) {
      try { return fsImpl.existsSync(value); } catch { return false; }
    }
    const dirs = String(process.env.PATH || process.env.Path || '').split(pathImpl.delimiter).filter(Boolean);
    const names = process.platform === 'win32' && !/\.[^\\/]+$/.test(value) ? [value, value + '.exe'] : [value];
    return dirs.some(dir => names.some(name => {
      try { return fsImpl.existsSync(pathImpl.join(dir, name)); } catch { return false; }
    }));
  }

  function probeVideoAudio(videoPath, ffmpeg = ffmpegPath()) {
    return probeAudio(videoPath, { ffmpegDir: resolveFfmpegDir(ffmpeg), run: runProcess });
  }

  // 裁剪范围和成品校验都需要小数秒。QQ 视频气泡的 duration 单独取整。
  async function probeClipMeta(videoPath) {
    try {
      const ffprobe = ffprobePath();
      if (!commandAvailable(ffprobe)) return { duration: 0 };
      const result = await runProcess(ffprobe, [
        '-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', videoPath,
      ], { timeoutMs: 30_000, stage: 'video-clip-duration-probe' });
      const duration = Number(String(result.stdout || '').trim());
      if (result.status === 0 && Number.isFinite(duration) && duration > 0) return { duration };
    } catch {}
    return { duration: 0 };
  }

  // 一份文件只探测一次。保留所有音轨，画面与原来的 v:0 一样取第一条视频流。
  async function inspectUpload(videoPath, ffmpeg) {
    const ffprobe = ffprobePath(ffmpeg);
    if (ffprobe === ffmpeg || !commandAvailable(ffprobe)) return null;
    try {
      const result = await runProcess(ffprobe, [
        '-v', 'error', '-show_entries', 'stream=codec_type,codec_name,width,height:format=duration',
        '-of', 'json', videoPath,
      ], { timeoutMs: 30_000, stage: 'video-upload-probe' });
      if (result.status !== 0) return null;
      const { streams, format } = JSON.parse(result.stdout);
      if (!Array.isArray(streams)) return null;
      const video = streams.find(stream => stream?.codec_type === 'video');
      if (!video) return null;
      const rounded = value => Number.isFinite(Number(value)) && value > 0 ? Math.round(value) : 0;
      return {
        audio: streams.some(stream => stream?.codec_type === 'audio'),
        codec: String(video.codec_name ?? '').trim().toLowerCase(),
        metadata: {
          width: rounded(video.width), height: rounded(video.height), duration: rounded(format?.duration),
        },
      };
    } catch { return null; }
  }

  async function ensureQqVideoCodec(videoPath, inspectedCodec) {
    try {
      const ffmpeg = ffmpegPath();
      const ffprobe = ffprobePath(ffmpeg);
      if (!commandAvailable(ffprobe) || !commandAvailable(ffmpeg)) return videoPath;

      let codec = inspectedCodec;
      if (codec == null) {
        const probe = await runProcess(ffprobe, ['-v', 'error', '-select_streams', 'v:0',
          '-show_entries', 'stream=codec_name', '-of', 'default=nw=1:nk=1', videoPath],
        { timeoutMs: 30_000, stage: 'video-codec-probe' });
        if (probe.status !== 0) return videoPath;
        codec = String(probe.stdout || '').trim().toLowerCase();
      }
      if (!codec || codec === 'h264' || codec === 'mpeg4') return videoPath;

      const size = fsImpl.statSync(videoPath).size;
      if (size > VIDEO_LIMITS.maxBytes) {
        log('[视频] ' + (size / 1048576).toFixed(0) + 'MB 太大，跳过 ' + codec + '→h264（PC 端可能只出封面）');
        return videoPath;
      }

      const output = pathImpl.join(pathImpl.dirname(videoPath), 'qq-' + randomUUID() + '.mp4');
      log('[视频] 源编码 ' + codec + '，PC QQ 不认，先转 H.264');
      const startedAt = now();
      const maxOutputBytes = VIDEO_LIMITS.maxBytes;
      // 转码可能比源文件大很多：超过 QQ 上限就提高 CRF 重试，仍超限则保留原片，绝不提交超限产物。
      const crfs = [23, 28, 32];
      for (const crf of crfs) {
        const transcoded = await runProcess(ffmpeg, ['-y', '-hide_banner', '-loglevel', 'error', '-i', videoPath,
          '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2',
          '-c:v', 'libx264', '-preset', 'veryfast', '-crf', String(crf),
          '-pix_fmt', 'yuv420p', '-profile:v', 'high', '-level', '4.1',
          '-c:a', 'aac', '-b:a', '128k', '-ac', '2',
          '-movflags', '+faststart', output],
        { timeoutMs: 300_000, stage: 'video-transcode' });

        if (transcoded.status !== 0 || !fsImpl.existsSync(output) || fsImpl.statSync(output).size < 8192) {
          const detail = transcoded.stderr || transcoded.error?.message || `exit ${transcoded.status}`;
          log('[视频] 转码失败，原样发：' + String(detail).trim().slice(0, 140));
          try { fsImpl.unlinkSync(output); } catch {}
          return videoPath;
        }

        const outputBytes = fsImpl.statSync(output).size;
        if (outputBytes <= maxOutputBytes) {
          log('[视频] 转码完成 ' + codec + '→h264，' + (outputBytes / 1048576).toFixed(2)
            + 'MB，耗时 ' + ((now() - startedAt) / 1000).toFixed(1) + 's（CRF ' + crf + '）');
          return output;
        }

        try { fsImpl.unlinkSync(output); } catch {}
        const last = crf === crfs[crfs.length - 1];
        log('[视频] 转码产物 ' + (outputBytes / 1048576).toFixed(1) + 'MB 超过 200MB 上限（CRF ' + crf + '），'
          + (last ? '放弃转码，保留原片' : '提高压缩再试'));
        if (last) return videoPath;
      }
      return videoPath;
    } catch (error) {
      log('[视频] 编码检查异常：' + (error?.message ?? error));
      return videoPath;
    }
  }

  async function probeVideoMeta(videoPath) {
    const metadata = { duration: 0, width: 0, height: 0 };
    try {
      const ffprobe = ffprobePath();
      if (!commandAvailable(ffprobe)) return metadata;

      const result = await runProcess(ffprobe, ['-v', 'error', '-select_streams', 'v:0',
        '-show_entries', 'stream=width,height:format=duration', '-of', 'default=nw=1', videoPath],
      { timeoutMs: 30_000, stage: 'video-metadata-probe' });
      if (result.status !== 0) return metadata;

      const output = String(result.stdout || '').replace(/\r/g, '');
      const value = key => {
        const match = output.match(new RegExp('^' + key + '=(\\d+(?:\\.\\d+)?)$', 'm'));
        return match ? Number(match[1]) : 0;
      };
      metadata.width = Math.round(value('width'));
      metadata.height = Math.round(value('height'));
      metadata.duration = Math.round(value('duration')) || 0;
    } catch {}
    return metadata;
  }

  async function prepareVideoForQq(videoPath, { requireAudio = false } = {}) {
    const ffmpeg = ffmpegPath();
    // 合并探测不可用时走原来的分项检查，必需音轨仍要得到明确确认。
    const source = await inspectUpload(videoPath, ffmpeg);
    const sourceAudio = source?.audio ?? await probeVideoAudio(videoPath, ffmpeg);
    if (requireAudio && sourceAudio !== true) {
      const error = sourceAudio === false ? 'B 站视频没有音轨' : '无法确认 B 站视频音轨';
      log('[video] 发送前拦截：' + error + '：' + pathImpl.basename(videoPath));
      return { ok: false, filePath: videoPath, error };
    }

    const preparedPath = await ensureQqVideoCodec(videoPath, source?.codec);
    const transcoded = preparedPath !== videoPath;
    const cleanup = () => {
      if (transcoded) {
        try { fsImpl.unlinkSync(preparedPath); } catch {}
      }
    };
    const output = transcoded ? await inspectUpload(preparedPath, ffmpeg) : source;
    const outputAudio = transcoded ? (output?.audio ?? await probeVideoAudio(preparedPath, ffmpeg)) : sourceAudio;
    if (requireAudio && outputAudio !== true) {
      log('[video] 发送前拦截：H.264 转码产物没有可确认的音轨：' + pathImpl.basename(preparedPath));
      cleanup();
      return { ok: false, filePath: videoPath, error: 'H.264 转码后音轨缺失或无法确认' };
    }
    if (outputAudio === false) {
      log('[视频] ⚠ 这条本身没有音轨（ffprobe 确认），发出去就是无声的：' + pathImpl.basename(preparedPath));
    } else if (outputAudio === null) {
      log('[视频] 音轨检查异常：无法确认音轨：' + pathImpl.basename(preparedPath));
    }

    const [thumbnail, metadata] = await Promise.all([
      makeThumbnail(preparedPath),
      output?.metadata ?? probeVideoMeta(preparedPath),
    ]);
    return { ok: true, filePath: preparedPath, transcoded, thumbnail, metadata, cleanup };
  }

  return { ensureQqVideoCodec, probeVideoMeta, probeClipMeta, probeVideoAudio, prepareVideoForQq };
}
