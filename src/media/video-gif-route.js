import { resolveMediaFfmpegPath } from '../ffmpeg-path.js';
// 视频转 GIF 路由：从 bridge.js 抽离的 POST /api/media/video-gif。
//
// 只负责 HTTP 入口的鉴权顺序、参数整理、输入准备、临时文件生命周期与响应拼装；
// 会话键、投递账本、GIF 转换、发送和下载能力全部由桥接注入，离线测试可用假实现替换。
// 保持原语义：
//   · reserved2 必须带 agent token；带 token 时必须与会话令牌匹配；
//   · path 与 url 需要且只能传一个；本地路径只允许 ROOT 内文件；
//   · url 必须先过 validateFetchUrl，下载统一按 200MB 上限；
//   · 命中已有投递记录时按 video-gif/gif 记为去重并返回 duplicate；
//   · 下载落盘的临时输入文件无论成功失败都在 finally 删除；
//   · 对外只暴露固定阶段文案，内部 stderr/路径只进日志。

export function registerVideoGifRoutes(on, deps = {}) {
  const {
    fs, path, crypto, env = process.env, cfg, ROOT, STATE_DIR,
    agentTokenOk, canonicalV2Key, validateFetchUrl, isXStatusLinkV2,
    downloadXDirectBuffer, isDouyinUrl, downloadDouyinVideo, douyinVideoOptions,
    downloadVideo, resolveCookiesFileFor, resolveAllowedVideoPath,
    gifOptionsFor, gifDeliveryPolicy, ensurePendingVideoLoaded,
    videoDelivery, videoDeliveryResult, videoSourceId, videoIdsForFile,
    videoToGif, gifFailureText, videoFileId, sendTrackedVideo, sendVideoPreviewToQQ,
  } = deps;
  const log = typeof deps.log === 'function' ? deps.log : () => {};

  /** 入口直接校验数值参数：越界、空值、非整数一律 400，不交给下游静默钳制。 */
  function parseGifNumber(body, field, { min, max, integer = false, even = false }) {
    const raw = body?.[field];
    if (raw === undefined) return { ok: true, value: undefined };
    const numeric = typeof raw === 'number' || (typeof raw === 'string' && raw.trim() !== '');
    if (!numeric) return { ok: false, error: 'GIF 参数不合法：' + field + ' 需要是数字' };
    const value = Number(raw);
    if (!Number.isFinite(value)) return { ok: false, error: 'GIF 参数不合法：' + field + ' 需要是数字' };
    if (integer && !Number.isInteger(value)) return { ok: false, error: 'GIF 参数不合法：' + field + ' 需要是整数' };
    if (even && value % 2 !== 0) return { ok: false, error: 'GIF 参数不合法：' + field + ' 需要是偶数' };
    if (value < min || value > max) return { ok: false, error: `GIF 参数不合法：${field} 范围是 ${min}–${max}` };
    return { ok: true, value };
  }

  async function handleVideoGif({ req, readBody, sendJson }) {
    const body = await readBody();
    const key = canonicalV2Key(String(body?.key ?? '').trim());
    if (!key) { sendJson({ ok: false, error: 'key 格式应为 group:群号 或 private:QQ号' }, 400); return; }
    const agentToken = String(req.headers['x-agent-token'] ?? body?.token ?? '').trim();
    if (deps.currentMode === 'reserved2' && !agentToken) { sendJson({ ok: false, error: 'reserved2 模式必须携带 agent token' }, 403); return; }
    if (agentToken && !agentTokenOk(key, agentToken)) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
    const srcPath = String(body?.path ?? '').trim();
    const srcUrl = String(body?.url ?? '').trim();
    if (Boolean(srcPath) === Boolean(srcUrl)) { sendJson({ ok: false, error: 'path 和 url 需要且只能传一个' }, 400); return; }
    const wantsSend = body?.send !== false;
    // 总开关关闭时，请求发送 GIF 在入口直接拒绝，避免先下载/转码再失败。
    if (wantsSend && cfg.socialV2?.biliVideo?.enabled === false) {
      sendJson({ ok: false, error: '视频发送已临时关闭（socialV2.biliVideo.enabled=false）' }, 403);
      return;
    }
    const checks = [
      parseGifNumber(body, 'width', { min: 64, max: 2048, integer: true, even: true }),
      parseGifNumber(body, 'fps', { min: 1, max: 30, integer: true }),
      parseGifNumber(body, 'seconds', { min: 1, max: 30, integer: true }),
      parseGifNumber(body, 'startSec', { min: 0, max: 3600 }),
      parseGifNumber(body, 'maxBytes', { min: 65536, max: 12 * 1024 * 1024, integer: true }),
    ];
    const invalid = checks.find((check) => !check.ok);
    if (invalid) { sendJson({ ok: false, error: invalid.error }, 400); return; }
    const [width, fps, seconds, startSecValue, maxBytes] = checks.map((check) => check.value);
    const startSec = startSecValue ?? 0;
    const gifOpts = { ...gifOptionsFor({
      ...(width !== undefined ? { width } : {}),
      ...(fps !== undefined ? { fps } : {}),
      ...(seconds !== undefined ? { maxSeconds: seconds } : {}),
      ...(maxBytes !== undefined ? { maxBytes } : {}),
      startSec,
    }), ffmpegPath: resolveMediaFfmpegPath(cfg, env) };
    const policy = gifDeliveryPolicy(gifOpts);
    ensurePendingVideoLoaded();
    function useExistingGifDelivery(ids) {
      const existing = wantsSend && videoDelivery.lookup(key, ids, null, policy);
      if (!existing) return false;
      videoDelivery.recordDedupe(existing, ids, 'video-gif', 'gif');
      sendJson({ ok: true, ...videoDeliveryResult(existing, true) });
      return true;
    }
    if (srcUrl && useExistingGifDelivery([videoSourceId(srcUrl)])) return;

    let inFile = '';
    let temporaryInput = '';
    try {
      if (srcPath) {
        const resolved = resolveAllowedVideoPath(srcPath, [ROOT]);
        if (!resolved.ok) { sendJson({ ok: false, error: resolved.error }, 400); return; }
        inFile = resolved.path;
      } else {
        try { await validateFetchUrl(srcUrl); }
        catch { sendJson({ ok: false, error: '视频链接必须指向可以访问的公网地址' }, 400); return; }
        const maxBytes = 200 * 1024 * 1024;
        const md = cfg.socialV2?.media ?? {};
        const xLink = isXStatusLinkV2(srcUrl);
        let dl = xLink ? await downloadXDirectBuffer(srcUrl, maxBytes) : null;
        if (isDouyinUrl(srcUrl)) {
          dl = await downloadDouyinVideo(srcUrl, douyinVideoOptions(srcUrl, { maxBytes }));
        } else if (!dl?.ok && !(xLink && (dl?.kind === 'photos' || dl?.kind === 'none'))) {
          dl = await downloadVideo(srcUrl, {
            ytdlpPath: md.ytdlpPath,
            ffmpegPath: gifOpts.ffmpegPath,
            maxBytes,
            maxHeight: 720,
            timeoutMs: 180000,
            cookiesFile: (await resolveCookiesFileFor(srcUrl)).file || undefined,
          });
        }
        if (!dl?.ok || !dl.buffer) {
          log('[gif] 下载失败：' + String(dl?.error || '').slice(0, 160));
          sendJson({ ok: false, error: '转 GIF 失败：没有取得链接对应的视频', stage: 'download' }, 502, { safeError: true });
          return;
        }
        temporaryInput = path.join(STATE_DIR, 'gif-cache', 'src-' + crypto.randomUUID() + '.mp4');
        fs.mkdirSync(path.dirname(temporaryInput), { recursive: true });
        fs.writeFileSync(temporaryInput, dl.buffer);
        inFile = temporaryInput;
      }
      const ids = await videoIdsForFile(key, inFile, [srcUrl]);
      if (useExistingGifDelivery(ids)) return;
      const gif = await videoToGif(inFile, gifOpts);
      if (!gif.ok) {
        log('[gif] 转换失败 ' + inFile + '：stage=' + (gif.stage || '?') + ' attempts=' + (gif.attempts || 0) + ' ' + String(gif.error || ''));
        sendJson({ ok: false, error: gifFailureText(gif.stage), stage: gif.stage || 'unknown', attempts: gif.attempts || 0 }, 502, { safeError: true });
        return;
      }
      const gifId = await videoFileId(gif.file);
      videoDelivery.remember(key, gifId, ids);
      let delivery = { sent: false, sendStatus: 'not_requested' };
      if (wantsSend) {
        try {
          delivery = await sendTrackedVideo(key, [...ids, gifId], (scope) => sendVideoPreviewToQQ(scope, fs.readFileSync(gif.file), 'gif'), null, 'gif', policy);
        } catch (error) {
          delivery = { sent: false, sendStatus: 'failed' };
          log('[gif] 发送失败：' + (error?.message ?? error));
        }
      }
      sendJson({ ok: true, file: gif.file, bytes: gif.bytes, width: gif.width, fps: gif.fps, seconds: gif.seconds,
        startSec, attempts: gif.attempts, ...delivery });
    } catch (error) {
      log('[gif] 处理异常：' + (error?.message ?? error));
      sendJson({ ok: false, error: '转 GIF 失败：准备或处理视频时发生错误' }, 502, { safeError: true });
    } finally {
      if (temporaryInput) { try { fs.unlinkSync(temporaryInput); } catch {} }
    }
  }

  on('POST', '/api/media/video-gif', handleVideoGif);
}
