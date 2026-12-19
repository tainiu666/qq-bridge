import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { videoFileId as realVideoFileId, videoSourceId as realVideoSourceId } from '../video-delivery.js';

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
let realVideoClipPromise = null;
function loadRealVideoClip() {
  realVideoClipPromise ??= import('../video-clip.js');
  return realVideoClipPromise;
}

/**
 * 构建 /api/media/video-clip 处理器。
 * 必需注入：canonicalV2Key、videoDelivery、videoDeliveryResult、sanitizeVideoUrl、
 * validateFetchUrl、resolveCookiesFileFor、biliPythonPath、ytdlpPlatform、
 * downloadBiliVideo、downloadWithYtDlp、probeVideoMetaExactV2、probeVideoAudio、
 * sendTrackedVideo、uploadVideoToQQ、getFfmpegPath（保留 cfg.socialV2.voice.ffmpegPath 回落）。
 * 可选：root、stateDir、fs、videoClip（默认动态加载真实 ../video-clip.js 纯函数；
 * 离线测试可注入假实现）、videoSourceId/videoFileId（默认真实 ../video-delivery.js）、
 * log、ensurePendingVideoLoaded、now、random。
 */
export function createVideoClipHandler(deps = {}) {
  const {
    root = DEFAULT_ROOT,
    stateDir = path.join(root, 'state'),
    fs: fsDep = fs,
    canonicalV2Key,
    ensurePendingVideoLoaded = () => {},
    videoClip: injectedVideoClip = null,
    videoDelivery,
    videoDeliveryResult,
    sanitizeVideoUrl,
    validateFetchUrl,
    resolveCookiesFileFor,
    biliPythonPath,
    ytdlpPlatform,
    downloadBiliVideo,
    downloadWithYtDlp,
    probeVideoMetaExactV2,
    probeVideoAudio,
    sendTrackedVideo,
    uploadVideoToQQ,
    log = () => {},
    getFfmpegPath = () => process.env.FFMPEG_PATH || path.join(root, 'tools', 'ffmpeg', 'ffmpeg.exe'),
    videoSourceId = realVideoSourceId,
    videoFileId = realVideoFileId,
    now = Date.now,
    random = Math.random,
  } = deps;

  async function resolveVideoClipModule() {
    return injectedVideoClip || loadRealVideoClip();
  }

  /** Prepare a requested video segment and send it through the normal tracked QQ video path. */
  return async function handleVideoClipRequest(body, sendJson) {
    const {
      VIDEO_CLIP_LIMITS, resolveVideoClipRange, clipVideo, videoClipVariantId,
      resolveAllowedVideoPath, safeVideoClipError, videoClipDownloadError,
    } = await resolveVideoClipModule();
    const rawKey = String(body?.key ?? '').trim();
    const key = canonicalV2Key(rawKey);
    if (!key) { sendJson({ ok: false, error: 'key 格式应为 group:群号 或 private:QQ号' }, 400); return; }
    const srcUrl = String(body?.url ?? '').trim();
    const srcPath = String(body?.path ?? '').trim();
    if (Boolean(srcUrl) === Boolean(srcPath)) { sendJson({ ok: false, error: 'url 和 path 需要且只能传一个' }, 400); return; }
    const position = String(body?.position ?? '').trim();
    const length = Number(body?.seconds ?? 10);
    if (!Number.isFinite(length) || length < 1 || length > VIDEO_CLIP_LIMITS.maxSeconds) {
      sendJson({ ok: false, error: `截取时长须为 1 至 ${VIDEO_CLIP_LIMITS.maxSeconds} 秒` }, 400); return;
    }
    if (position && position !== 'middle') { sendJson({ ok: false, error: 'position 只支持 middle' }, 400); return; }
    if (position === 'middle' && body?.startSec !== undefined) { sendJson({ ok: false, error: 'middle 与 startSec 只能指定一个' }, 400); return; }
    const reqStart = Number(body?.startSec ?? 0);
    if (!position && (!Number.isFinite(reqStart) || reqStart < 0 || reqStart > VIDEO_CLIP_LIMITS.maxStartSec)) {
      sendJson({ ok: false, error: '截取起点无效或超出 12 小时范围' }, 400); return;
    }
    const deliveryKey = canonicalV2Key(key);
    ensurePendingVideoLoaded();
    let inputFile = '';
    let downloadedFile = '';
    let title = '';
    let sourceDurationSec = 0;
    let sourceId = '';
    let clipVariantId = '';
    let range = null;
    let record = null;
    let keepClaim = false;
    let senderStarted = false;
    const unique = now().toString(36) + '-' + random().toString(36).slice(2, 10);
    function sendDuplicateClip(existing) {
      const actual = existing.clipRange ?? range;
      sendJson({ ok: true, ...videoDeliveryResult(existing, true),
        startSec: actual?.startSec ?? reqStart, seconds: actual?.seconds ?? length });
    }
    function requestVariantId(id) {
      return videoClipVariantId(id, { startSec: reqStart, seconds: length, position });
    }
    function requestRange(durationSec) {
      return resolveVideoClipRange({ ...(position ? { position } : { startSec: reqStart }), seconds: length, durationSec });
    }
    function rejectRange(error) {
      videoDelivery.finish(record, { status: 'failed', error });
      keepClaim = true;
      sendJson({ ok: false, sendStatus: 'failed', error }, 422, { safeError: true });
    }
    const workDir = path.join(stateDir, 'video-clips');
    fsDep.mkdirSync(workDir, { recursive: true });
    const outputFile = path.join(workDir, 'clip-' + unique + '.mp4');
    try {
      if (srcUrl) {
        const safeUrl = sanitizeVideoUrl(srcUrl);
        if (!safeUrl) { sendJson({ ok: false, error: '不支持该视频链接或链接格式无效' }, 400); return; }
        try { await validateFetchUrl(safeUrl); }
        catch (error) { sendJson({ ok: false, error: '地址被拒绝：' + String(error?.message ?? error).slice(0, 120) }, 400); return; }
        sourceId = videoSourceId(safeUrl);
        clipVariantId = requestVariantId(sourceId);
        const claimed = videoDelivery.claimVariant(deliveryKey, [clipVariantId], [sourceId], 'processing');
        if (claimed.existing) {
          sendDuplicateClip(claimed.existing);
          return;
        }
        record = claimed.record;
        const cookies = (await resolveCookiesFileFor(safeUrl)).file || '';
        const clipOptions = {
          dir: workDir,
          python: biliPythonPath(),
          cookieFile: cookies,
          maxBytes: VIDEO_CLIP_LIMITS.maxBytes,
          requireAudio: true,
          timeoutMs: 300000,
          ffmpegPath: getFfmpegPath(),
          ...(position ? { section: { position, seconds: length } } : { section: { startSec: reqStart, seconds: length } }),
          log: (message) => log('[video-clip] ' + message),
        };
        let downloaded;
        const platform = ytdlpPlatform(safeUrl);
        if (platform === 'bilibili') {
          downloaded = await downloadBiliVideo(safeUrl, clipOptions);
        } else if (platform) {
          downloaded = await downloadWithYtDlp(safeUrl, clipOptions);
        } else {
          downloaded = { ok: false, error: '该平台没有可用的 yt-dlp 截取支持' };
        }
        if (!downloaded.ok) {
          const detail = videoClipDownloadError(downloaded.stage, downloaded.error || '截取下载失败');
          log(`[video-clip] ${key} 下载失败（${downloaded.stage || 'unknown'}）：${String(downloaded.error || '').slice(0, 240)}`);
          videoDelivery.finish(record, { status: 'failed', error: detail });
          keepClaim = true;
          sendJson({ ok: false, sendStatus: 'failed', error: detail }, 502, { safeError: true });
          return;
        }
        downloadedFile = downloaded.file;
        inputFile = downloaded.file;
        title = String(downloaded.title || '').slice(0, 120);
        sourceDurationSec = Number(downloaded.sourceDurationSec || 0);
        const resolvedSourceId = videoSourceId(downloaded.sourceUrl);
        if (resolvedSourceId && resolvedSourceId !== sourceId) {
          const resolvedVariant = requestVariantId(resolvedSourceId);
          const linkedClaim = videoDelivery.claimVariant(deliveryKey, [resolvedVariant], [sourceId, resolvedSourceId], 'processing', 'video', record);
          if (linkedClaim.existing) {
            sendDuplicateClip(linkedClaim.existing);
            return;
          }
          record = linkedClaim.record;
          clipVariantId = resolvedVariant;
        }
        sourceId = resolvedSourceId || sourceId;
        range = requestRange(sourceDurationSec);
        if (!range.ok) { rejectRange(range.error); return; }
      } else {
        // 任意用户文件不应通过临时目录白名单被带到 QQ。现有视频工作流把可交付素材
        // 放在仓库或桥接 state 中，临时目录只留给桥接自己生成的文件。
        const allowedRoots = [path.resolve(root)];
        const resolved = resolveAllowedVideoPath(srcPath, allowedRoots);
        if (!resolved.ok) { sendJson({ ok: false, error: resolved.error }, 400); return; }
        const abs = resolved.path;
        inputFile = abs;
        sourceId = await videoFileId(abs);
        clipVariantId = requestVariantId(sourceId);
        const claimed = videoDelivery.claimVariant(deliveryKey, [clipVariantId], [sourceId], 'processing');
        if (claimed.existing) {
          sendDuplicateClip(claimed.existing);
          return;
        }
        record = claimed.record;
        const meta = await probeVideoMetaExactV2(abs);
        sourceDurationSec = Number(meta.duration) || 0;
        range = requestRange(sourceDurationSec);
        if (!range.ok) { rejectRange(range.error); return; }
      }
      const resolvedVariant = videoClipVariantId(sourceId, { startSec: range.startSec, seconds: range.seconds });
      videoDelivery.setMetadata(record, { clipRange: { startSec: range.startSec, seconds: range.seconds } });
      if (resolvedVariant && resolvedVariant !== clipVariantId) {
        const rangeClaim = videoDelivery.claimVariant(deliveryKey, [resolvedVariant], [sourceId], 'processing', 'video', record);
        if (rangeClaim.existing) {
          sendDuplicateClip(rangeClaim.existing);
          return;
        }
        record = rangeClaim.record;
        clipVariantId = resolvedVariant;
      }
      videoDelivery.update(record, 'processing');
      if (srcUrl) {
        // yt-dlp cuts during download, then ffmpeg normalizes the delivered result for QQ.
        const meta = await probeVideoMetaExactV2(inputFile);
        const actualDuration = Number(meta.duration) || 0;
        const tolerance = Math.min(0.75, Math.max(0.1, range.seconds * 0.02));
        if (!(actualDuration > 0) || actualDuration > range.seconds + tolerance) {
          throw new Error('下载器返回片段长度与请求不符，拒绝发送');
        }
        // 元数据没有提供原片时长时，yt-dlp 仍可能在视频末尾截出短于请求的有效片段。
        // 只在能确认这是「原片未知、片段至少 1 秒、且没有超出请求」时接受，并把真实时长
        // 写进最终身份。让同一请求后续命中已有记录，实际相同的短尾段也继续互相去重。
        if (actualDuration < range.seconds - tolerance) {
          if (sourceDurationSec > 0 || actualDuration < 1) {
            throw new Error('下载器返回片段长度与请求不符，拒绝发送');
          }
          range = { ...range, seconds: actualDuration };
          const actualVariantId = videoClipVariantId(sourceId, { startSec: range.startSec, seconds: range.seconds });
          const rangeClaim = videoDelivery.claimVariant(deliveryKey, [clipVariantId, actualVariantId], [sourceId], 'processing', 'video', record);
          if (rangeClaim.existing) {
            sendDuplicateClip(rangeClaim.existing);
            return;
          }
          record = rangeClaim.record;
          clipVariantId = actualVariantId;
        }
      }
      const ff = getFfmpegPath();
      const cut = await clipVideo(inputFile, {
        output: outputFile,
        startSec: srcUrl ? 0 : range.startSec,
        seconds: range.seconds,
        ffmpegPath: ff,
      });
      if (!cut.ok) throw new Error(cut.error || '视频裁剪或编码失败');
      if (!srcUrl) downloadedFile = cut.file;
      inputFile = cut.file;
      const clippedMeta = await probeVideoMetaExactV2(inputFile);
      const clippedDuration = Number(clippedMeta.duration) || 0;
      const clippedTolerance = Math.min(0.75, Math.max(0.1, range.seconds * 0.02));
      if (!(clippedDuration > 0) || Math.abs(clippedDuration - range.seconds) > clippedTolerance) {
        throw new Error('裁剪成品时长与请求不符，拒绝发送');
      }
      let bytes = 0;
      try { bytes = fsDep.statSync(inputFile).size; } catch {}
      if (!bytes || bytes > VIDEO_CLIP_LIMITS.maxBytes) throw new Error('截取成品为空或超过 200MB 发送上限');
      const audio = await probeVideoAudio(inputFile);
      if (audio !== true) throw new Error(audio === false ? '截取片段没有音轨' : '无法确认截取片段音轨');
      const fileId = await videoFileId(inputFile);
      // 文件哈希供把同一片段路径再次交给发送工具时去重。关联片段变体而不是源视频，
      // 否则另一段不同区间会因共享 sourceId 被误判成已发送。
      videoDelivery.remember(deliveryKey, fileId, [clipVariantId]);
      // The source is retained as a lock on this clip record. Passing it into the generic
      // identity lookup would cause a different range from the same source to be treated as
      // a duplicate before the sender can honor its distinct clip variant.
      record.clipRange = { startSec: range.startSec, seconds: range.seconds };
      const sendIds = [clipVariantId];
      videoDelivery.update(record, 'sending');
      senderStarted = true;
      const sent = await sendTrackedVideo(key, sendIds, (scope) => uploadVideoToQQ(scope, inputFile, { requireAudio: true }), record);
      keepClaim = sent.sendStatus !== 'failed';
      sendJson({ ok: sent.sendStatus === 'sent' || sent.sendStatus === 'fallback', ...sent,
        duplicate: sent.duplicate === true, startSec: range.startSec, seconds: range.seconds, bytes, title });
    } catch (error) {
      const reason = safeVideoClipError(error);
      if (record && !keepClaim && !senderStarted) {
        videoDelivery.finish(record, { status: 'failed', error: reason });
        keepClaim = true;
      }
      log(`[video-clip] ${key} 处理失败：${reason}`);
      sendJson({ ok: false, sendStatus: 'failed', error: reason }, 502, { safeError: true });
    } finally {
      if (record && !keepClaim) videoDelivery.release(record);
      for (const file of new Set([downloadedFile, outputFile])) {
        if (!file || (srcPath && path.resolve(file) === path.resolve(srcPath))) continue;
        try { fsDep.unlinkSync(file); } catch {}
      }
    }
  };
}
