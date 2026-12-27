import crypto from 'node:crypto';
import { resolveMediaFfmpegPath } from '../ffmpeg-path.js';
import { createHashIndex, hashMediaBuffer } from './hash-index.js';
export function registerMediaSaveRoutes(on, deps) {
  const {
    normalizeConvKeyInput, isAgentCall, agentTokenOk, validateFetchUrl, MEDIA_FETCH_ALLOW_PORTS, path,
    STATE_DIR, isDouyinUrl, douyinPostKind, ytdlpPlatform, extractBiliUrls, videoSourceId, fs,
    probeVideoMetaV2, BILI_LIMITS, xStatusId, xVideoNumber, canonicalV2Key, videoDelivery, videoFileId,
    ensurePendingVideoLoaded, log, videoDeliveryResult, downloadDouyinVideo, douyinVideoOptions,
    isXStatusLinkV2, downloadXDirectBuffer, process, cfg, ROOT, downloadBiliVideo, biliPythonPath,
    downloadWithYtDlp, biliPartNumber, fetchVideoViaEgo, probeVideoAudio, videoPlatformName,
    safeFetchBuffer, looksLikeImageBuffer, setTimeout, fetch, clearTimeout,
  } = deps;

  // 跨请求复用同一份索引缓存；索引文件签名变化时才重读磁盘。
  const xgHashIndex = createHashIndex({
    file: path.join(STATE_DIR, 'agents', 'xg', '.hashes.json'),
    fs,
    path,
  });

  on('POST', '/api/media/save', async ({ req, readBody, sendJson }) => {
    const body = await readBody();
    const key = String(body?.key ?? '').trim();
    const agentToken = String(req.headers['x-agent-token'] ?? body?.token ?? '').trim();
    const rawUrl = String(body?.url ?? '').trim();
    let kind = String(body?.kind ?? '').trim().toLowerCase();
    const keyMatch = /^(group|private):(\d+)$/.exec(normalizeConvKeyInput(key));
    if (!keyMatch) { sendJson({ ok: false, error: 'key 格式应为 group:群号 或 private:QQ号' }, 400); return; }
    if (kind && !['image', 'video'].includes(kind)) { sendJson({ ok: false, error: 'kind 只能是 image 或 video' }, 400); return; }
    if (isAgentCall(req) && !agentToken) { sendJson({ ok: false, error: '智能体调用必须携带会话 agent token' }, 403); return; }
    if (deps.currentMode === 'reserved2' && !agentToken) { sendJson({ ok: false, error: 'reserved2 模式必须携带 agent token' }, 403); return; }
    if (agentToken && !agentTokenOk(key, agentToken)) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
    if (rawUrl.length > 4096) { sendJson({ ok: false, error: 'url 过长' }, 400); return; }
    let parsedMediaUrl;
    try {
      parsedMediaUrl = await validateFetchUrl(rawUrl, { allowPorts: MEDIA_FETCH_ALLOW_PORTS });
    } catch (error) {
      sendJson({ ok: false, error: '媒体地址被拒绝：' + String(error?.message ?? error).slice(0, 180) }, 400);
      return;
    }
    const u = parsedMediaUrl.url;
    const xgDir = path.join(STATE_DIR, 'agents', 'xg');
    const vidDir = path.join(xgDir, 'videos');
    if (!kind) kind = (/\.(mp4|m3u8|webm|mov)(\?|$)/i.test(rawUrl) || /twitter\.com|x\.com/.test(rawUrl)
      || (isDouyinUrl(rawUrl) && (douyinPostKind(rawUrl) === 'video' || new URL(rawUrl).hostname === 'v.douyin.com'))
      || (ytdlpPlatform(rawUrl) === 'bilibili' && extractBiliUrls(rawUrl).length > 0)) ? 'video' : 'image';
    if (kind === 'video') {
      const sourceUrlIds = [videoSourceId(rawUrl)];
      async function finishSavedVideo({ file, bytes, title, durationSec, sourceUrl, asGif = false }, via) {
        const size = bytes || fs.statSync(file).size;
        const meta = await probeVideoMetaV2(file);
        const duration = meta.duration || durationSec;
        if (ytdlpPlatform(rawUrl) === 'bilibili' && duration > BILI_LIMITS.maxDurationSec) {
          try { fs.unlinkSync(file); } catch {}
          sendJson({ ok: false, saved: false, sent: false, error: 'B 站视频超过 ' + (BILI_LIMITS.maxDurationSec / 60) + ' 分钟上限' }, 400, { safeError: true });
          return;
        }
        const nativeGif = asGif === true || [rawUrl, sourceUrl].some((value) => {
          const text = String(value || '');
          return videoSourceId(text).startsWith('x-gif:') || /video\.twimg\.com\/tweet_video\//i.test(text);
        });
        if (!nativeGif && ((duration > 0 && duration < 3) || size < 300 * 1024)) {
          try { fs.unlinkSync(file); } catch {}
          sendJson({ ok: false, saved: false, sent: false, error: '这个视频太短/太小，换一条更长更清楚的' }, 400);
          return;
        }
        const gifSource = nativeGif && ![...sourceUrlIds, videoSourceId(sourceUrl)].some((id) => String(id).startsWith('x-gif:'))
          ? 'x-gif:status:' + (xStatusId(rawUrl) || crypto.createHash('sha1').update(rawUrl).digest('hex').slice(0, 16)) + ':' + (xVideoNumber(rawUrl) || 'post')
          : '';
        const ids = [...sourceUrlIds, videoSourceId(sourceUrl), gifSource].filter(Boolean);
        const scope = canonicalV2Key(key);
        videoDelivery.remember(scope, await videoFileId(file), ids);
        ensurePendingVideoLoaded();
        const existing = videoDelivery.lookup(scope, ids);
        log('[攒视频] 已保存 ' + file);
        sendJson({ ok: true, kind: 'video', saved: true, sent: false, path: file, bytes: size, title: title || '', via,
          ...(existing ? videoDeliveryResult(existing, true) : {}) });
      }
      try {
        fs.mkdirSync(vidDir, { recursive: true });
        if (/pbs\.twimg\.com/i.test(rawUrl)) { sendJson({ ok: false, error: '这是图片/封面，不是视频链接；请给推文 /status/ 链接（带 /video/1 的那种）' }, 400); return; }
        if (/douyin\.com|iesdouyin|v\.douyin/i.test(rawUrl)) {
          const d = await downloadDouyinVideo(rawUrl, douyinVideoOptions(rawUrl, { maxBytes: BILI_LIMITS.maxBytes }));
          if (!d || !d.ok || !d.buffer) { sendJson({ ok: false, error: '抖音视频下载失败：' + String((d && d.error) || '未知').slice(0, 160) }, 502, { safeError: true }); return; }
          const file = path.join(vidDir, 'dy-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6) + '.mp4');
          fs.writeFileSync(file, d.buffer);
          await finishSavedVideo({ file, bytes: d.buffer.length, sourceUrl: d.sourceUrl || d.url });
          return;
        }
        const isX = isXStatusLinkV2(rawUrl);
        let knownNativeGif = false;
        if (isX) {
          const direct = await downloadXDirectBuffer(rawUrl, BILI_LIMITS.maxBytes);
          knownNativeGif = direct?.asGif === true;
          if (direct.ok) {
            const file = path.join(vidDir, 'x-' + crypto.randomUUID() + '.mp4');
            fs.writeFileSync(file, direct.buffer);
            await finishSavedVideo({ ...direct, file }, 'x-direct');
            return;
          }
          if (direct.kind === 'photos' || direct.kind === 'none') {
            sendJson({ ok: false, error: '没有取得链接指定的 X 视频' }, 502, { safeError: true });
            return;
          }
        }
        const isBili = ytdlpPlatform(rawUrl) === 'bilibili';
        const ckFile = ''; // 2026-11-21：X 账号被永久冻结，x.txt 已作废，不再带登录 cookie 请求
        const saveFfmpeg = resolveMediaFfmpegPath(cfg);
        // 【2026-12-11 修·P1】B 站原来直接甩给 yt-dlp，失败才回落 dyx（第三方站）。
        // 实测 dyx 是抽奖：18:06 一次 22.5s 成功，20:59 一次 100s 超时且无产物、无日志。
        // downloadBiliVideo（官方直连）是 startBiliVideoJob 一直在用的稳定路径，这里补成主路，
        // 顺序改成 官方直连 → yt-dlp → dyx。
        let r = null;
        if (isBili) {
          try {
            r = await downloadBiliVideo(rawUrl, {
              dir: vidDir, python: biliPythonPath(), log, requireAudio: true,
              maxBytes: BILI_LIMITS.maxBytes, maxDurationSec: BILI_LIMITS.maxDurationSec, ffmpegPath: saveFfmpeg,
            });
          } catch (error) {
            log('[攒视频] B站直连异常：' + String(error?.message ?? error).slice(0, 120));
            r = null;
          }
          if (r?.stage === 'limit') {
            sendJson({ ok: false, error: r.error }, 400, { safeError: true });
            return;
          }
          if (r && r.ok) r.via = 'bili-direct';
          else log('[攒视频] B站直连未成（' + String((r && r.error) || '无返回').slice(0, 90) + '），回落 yt-dlp');
        }
        if (!r || !r.ok) {
          r = await downloadWithYtDlp(rawUrl, { dir: vidDir, python: biliPythonPath(), maxBytes: BILI_LIMITS.maxBytes, maxDurationSec: BILI_LIMITS.maxDurationSec, referer: isX ? 'https://x.com/' : undefined, cookieFile: ckFile || undefined, requireAudio: isBili, ffmpegPath: saveFfmpeg });
        }
        if (!r.ok) {
          const msg = String(r.error || '未知');
          if (isBili && r.stage === 'limit') {
            sendJson({ ok: false, error: msg }, 400, { safeError: true });
            return;
          }
          if (biliPartNumber(rawUrl) > 1 || (isX && xVideoNumber(rawUrl))) {
            sendJson({ ok: false, error: isX ? '没有取得链接指定的 X 视频' : '没有取得链接指定的 B 站分 P' }, 502, { safeError: true });
            return;
          }
          // 兜底②：把链接交给第三方站（dyxhsdownloader），用 ego 解析下载
          try {
            const dyx = await fetchVideoViaEgo(rawUrl, { dir: vidDir, maxBytes: BILI_LIMITS.maxBytes });
            if (dyx && dyx.ok && dyx.file) {
              const fallbackAudio = (isX || isBili) ? await probeVideoAudio(dyx.file) : true;
              if (fallbackAudio === true) {
                await finishSavedVideo({ ...dyx, asGif: knownNativeGif }, 'dyx');
                return;
              }
              try { fs.unlinkSync(dyx.file); } catch {}
              log('[攒视频] 站点回退文件没有可确认的音轨，已丢弃');
            }
          } catch (e2) { log('[攒视频] 第三方站兜底异常：' + (e2?.message ?? e2)); }
          if (!isX) {
            sendJson({ ok: false, error: videoPlatformName(rawUrl) + '视频下载失败：' + msg.slice(0, 160) }, 502, { safeError: true });
            return;
          }
          sendJson({ ok: false, error: (/no video|no video formats|no formats/i.test(msg) ? '这条推文没有视频（是图/照片），换一条 href 带 /video/1 的推文' : (/content_unavailable|age|sensitive|login|authentication|private|media #|not available|unavailable|no available/i.test(msg) ? '这条 X 视频媒体不可用（多为成人/敏感/年龄限制，X 不给公开接口，第三方站也拿不到）；换一条不设限的，或直接把链接发群里让桥接试' : '视频下载失败：' + msg.slice(0, 160))) }, 502, { safeError: true });
          return;
        }
        await finishSavedVideo(r, r.via || (isBili ? 'bili-direct' : 'yt-dlp'));
      } catch (e) { sendJson({ ok: false, error: '视频下载异常：' + String(e?.message ?? e).slice(0, 160) }, 500, { safeError: true }); }
      return;
    }
    try {
      fs.mkdirSync(xgDir, { recursive: true });
      // 封面过滤：视频封面/缩略图不是图，别存
      if (/(ext_tw_video_thumb|amplify_video_thumb|tweet_video_thumb|profile_images|profile_banners)/i.test(rawUrl)) { sendJson({ ok: false, error: '这是封面/头像，不是要的图；要图请挑 pbs .../media/ 的照片' }, 400); return; }
      // 小图自动升原图
      let dlUrl = rawUrl;
      if (/pbs\.twimg\.com/i.test(dlUrl) && /name=/i.test(dlUrl) && !/name=orig/i.test(dlUrl)) dlUrl = dlUrl.replace(/name=[^&]+/i, 'name=orig');
      const fetched = await safeFetchBuffer(dlUrl, 25 * 1024 * 1024, {
        allowPorts: MEDIA_FETCH_ALLOW_PORTS,
        referer: u.origin + '/',
      });
      const buf = fetched?.buffer;
      if (!Buffer.isBuffer(buf) || !looksLikeImageBuffer(buf)) {
        sendJson({ ok: false, error: '目标没有返回受支持的 PNG/JPEG/GIF/WebP 图片' }, 400);
        return;
      }
      const ct = buf[0] === 0xff ? 'image/jpeg'
        : (buf[0] === 0x89 ? 'image/png'
          : (buf.toString('ascii', 0, 3) === 'GIF' ? 'image/gif' : 'image/webp'));
      const hash = hashMediaBuffer(buf);
      const duplicatePath = xgHashIndex.lookup(hash);
      if (duplicatePath) {
        log('[攒图] 重复图已跳过：' + hash);
        sendJson({ ok: true, kind: 'image', duplicate: true, sent: false, path: duplicatePath, bytes: buf.length });
        return;
      }
      const ext = buf[0] === 0xff ? 'jpg'
        : (buf[0] === 0x89 ? 'png'
          : (buf.toString('ascii', 0, 3) === 'GIF' ? 'gif' : 'webp'));
      const base = ((u.pathname.split('/').pop() || 'img').replace(/[^\w.-]/g, '').slice(0, 24) || 'img').replace(/\.[a-z]+$/i, '');
      const file = path.join(xgDir, 'q' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6) + '-' + base + '.' + ext);
      fs.writeFileSync(file, buf);
      // 先过滤明显不对的：拼图/横幅（宽高比>1.6）或分辨率太低（短边<500）
      try {
        const pm = await probeVideoMetaV2(file);
        if (pm && pm.width && pm.height) {
          const ar = pm.width / pm.height;
          const long = Math.max(pm.width, pm.height);
          const short = Math.min(pm.width, pm.height);
          if (ar > 1.15 || ar < 0.5 || long < 800 || short < 500) {
            try { fs.unlinkSync(file); } catch {}
            log('[攒图] 丢弃不合格图 ' + pm.width + 'x' + pm.height + '：' + String(rawUrl).slice(0, 80));
            sendJson({ ok: false, error: '这张不合格（' + pm.width + 'x' + pm.height + '）：要清晰单人竖图（横图/横幅/拼图/小图/太窄都不行），换一张' }, 400);
            return;
          }
        }
      } catch {}
      // 视觉审核：用本机网关现成的视觉模型（gemini-4-argon）判定
      try {
        const mime = /png/i.test(ct) ? 'image/png' : (/webp/i.test(ct) ? 'image/webp' : (/gif/i.test(ct) ? 'image/gif' : 'image/jpeg'));
        const ctl = new AbortController(); const tid = setTimeout(() => ctl.abort(), 25000);
        const vres = await fetch(((process.env.MAGPIE_GATEWAY_BASE || 'http://127.0.0.1:3425/v1')).replace(/\/+$/, '') + '/chat/completions', {
          method: 'POST', signal: ctl.signal,
          headers: { 'content-type': 'application/json', authorization: 'Bearer ' + (process.env.MAGPIE_GATEWAY_KEY || 'magpie') },
          body: JSON.stringify({ model: process.env.QQB_VISION_MODEL || 'opencode-go/deepseek-v4.1-flash', max_tokens: 900, messages: [{ role: 'user', content: [
            { type: 'text', text: '严格审核这张图，只输出一行JSON：{"real_photo":是否真人照片(不是二次元/插画/AI绘图),"single_person":是否单人,"face":是否人脸清晰可见,"clean":是否没有大片文字/水印/标题/logo,"single_panel":是否不是拼图/多格,"sexy":是否够露够性感}' },
            { type: 'image_url', image_url: { url: 'data:' + mime + ';base64,' + buf.toString('base64') } }
          ] }] })
        }).finally(() => clearTimeout(tid));
        const vstatus = vres.status;
        const vt = await vres.text();
        let judge = null;
        try {
          const vj = JSON.parse(vt); const msg = (vj && vj.choices && vj.choices[0] && vj.choices[0].message) || {};
          const txt = String(msg.content || '') + '\n' + String(msg.reasoning_content || '');
          const jm = /\{[^{}]*\}/.exec(txt);
          if (jm) judge = JSON.parse(jm[0]);
        } catch (e) { judge = null; }
        const bad = (v) => v === false || String(v).toLowerCase() === 'false';
        if (judge) {
          log('[攒图] 视觉审核 ' + JSON.stringify(judge).slice(0, 160) + '：' + String(rawUrl).slice(0, 60));
          const why = [];
          if (bad(judge.real_photo)) why.push('不是真人照片');
          if (bad(judge.face)) why.push('没露脸');
          if (bad(judge.clean)) why.push('有文字水印');
          if (bad(judge.single_panel)) why.push('是拼图');
          if (bad(judge.single_person)) why.push('不是单人');
          if (bad(judge.sexy)) why.push('不够骚');
          if (why.length) {
            try { fs.unlinkSync(file); } catch {}
            log('[攒图] 视觉审核不过 ' + why.join('/') + '：' + String(rawUrl).slice(0, 80));
            sendJson({ ok: false, error: '视觉审核不过（' + why.join('、') + '），换一张' }, 200);
            return;
          }
        }
        if (!judge) log('[攒图] 视觉审核无结论（放行 ' + vstatus + '）：' + vt.slice(0, 150));
      } catch (e) { log('[攒图] 视觉审核异常（放行）：' + String(e?.message ?? e).slice(0, 120)); }
      try { xgHashIndex.record(hash, file); xgHashIndex.save({ snapshot: false }); } catch {}
      // 保存与投递分开，只有显式发图请求才进入发送队列。
      log('[攒图] ' + key + ' → ' + file + '（' + Math.round(buf.length / 1024) + 'KB）');
      sendJson({ ok: true, kind: 'image', path: file, bytes: buf.length, sent: false });
    } catch (e) { sendJson({ ok: false, error: '图片下载异常：' + String(e?.message ?? e).slice(0, 160) }, 500); }
    return;
  });
}
