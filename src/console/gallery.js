import { VIDEO_LIMITS } from '../video-limits.js';
import { videoSourceId } from '../video-delivery.js';

// POST /api/media/gallery：图集批量抓取、X 指定视频位次/原生 GIF 判别与图集续发账本。
// 鉴权、Host/CSRF、工具开关与只读保护由桥接在 routes.dispatch 之前统一完成；
// 这里只保留接口自身的 reserved2 / agent token 校验，依赖全部由桥接注册时注入。
export function registerGalleryRoutes(on, deps = {}) {
  on('POST', '/api/media/gallery', async ({ req, readBody, sendJson }) => {
    const {
      fs, path, env, stateDir, cfg, agentTokenOk, validateFetchUrl,
      isXStatusLinkV2, xStatusIdOfV2, xVideoNumber, xVideoType, getXVideoViaFx,
      pickVideoUrlByHead, xTweetMediaEgo, fetchGallery, downloadGalleryUrls, downloadWithYtDlp,
      biliPythonPath, resolveCookiesFileFor, canonicalV2Key, videoDelivery,
      sendVideoToQQ, sendAlbumImage, looksLikeVideoBuffer, log,
    } = deps;
    const currentMode = deps.currentMode;

    // ── 图集批量抓取（MCP qq_gallery_fetch 走这里）──
    // gallery-dl 只负责「列直链」，下载与发送都在桥接内控体积：
    // 图片走 sendImageToQQ，视频走 sendVideoToQQ（被 QQ 拦会自动转 GIF）。
    const body = await readBody();
    const key = String(body?.key ?? '').trim();
    const agentToken = String(req.headers['x-agent-token'] ?? body?.token ?? '').trim();
    if (currentMode === 'reserved2' && !agentToken) { sendJson({ ok: false, error: 'reserved2 模式必须携带 agent token' }, 403); return; }
    if (agentToken && !agentTokenOk(key, agentToken)) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
    const gTarget = String(body?.url ?? '').trim();
    if (!/^https?:\/\//i.test(gTarget)) { sendJson({ ok: false, error: 'url 必须是 http(s) 链接' }, 400); return; }
    try { await validateFetchUrl(gTarget); } catch (error) { sendJson({ ok: false, error: '地址被拒绝：' + String(error?.message ?? error).slice(0, 120) }, 400); return; }
    const gLimit = Number(body?.count) || 6;
    const gMaxImage = Number(body?.maxImageMB) ? Number(body.maxImageMB) * 1024 * 1024 : undefined;
    const gMaxVideo = Number(body?.maxVideoMB) > 0 ? Math.min(VIDEO_LIMITS.maxBytes, Number(body.maxVideoMB) * 1024 * 1024) : undefined;
    const selectedX = isXStatusLinkV2(gTarget) && xVideoNumber(gTarget) > 0;
    // 仅对同会话、同位次的单视频提前返回。混合帖仍须处理其余图片。
    function unconfirmedVideo() {
      if (body?.send === false || !isXStatusLinkV2(gTarget)) return false;
      const id = videoSourceId(gTarget);
      return !!id && videoDelivery.lookup?.(canonicalV2Key(key), [id])?.status === 'unconfirmed';
    }
    function reportUnconfirmed() {
      log('[gallery] 同一视频上次 QQ 回执未确认，未重新提交');
      sendJson({ ok: true, sent: 0, found: 1, downloaded: 0, skipped: 0, videoSkipped: 0,
        videoUnconfirmed: 1, albumSkipped: 0, albumUnconfirmed: 0, failed: [] });
    }
    if (selectedX && unconfirmedVideo()) return reportUnconfirmed();
    let got;
    let multiVideoPost = false;
    if (!selectedX && deps.getXMediaViaFx && isXStatusLinkV2(gTarget)) {
      try {
        const probe = await deps.getXMediaViaFx(gTarget, { timeoutMs: 12000, waitTransient: true, refresh404: true });
        const videos = probe?.videos || [];
        if (probe?.kind === 'video' && videos.length === 1 && !probe.photos?.length && unconfirmedVideo()) {
          return reportUnconfirmed();
        }
        multiVideoPost = videos.length > 1;
        const limit = Math.max(1, Math.min(20, Math.floor(gLimit)));
        const urls = (probe?.photos || []).map(p => p.url);
        const nativeGifs = new Set();
        for (const video of videos) {
          if (urls.length >= limit) break;
          const url = await pickVideoUrlByHead(video, gMaxVideo || VIDEO_LIMITS.maxBytes);
          if (!url) continue;
          if (xVideoType(video.type, url) === 'gif') nativeGifs.add(url);
          urls.push(url);
        }
        if (urls.length) {
          got = await downloadGalleryUrls(urls, { limit, maxImageBytes: gMaxImage, maxVideoBytes: gMaxVideo });
          if (got.ok) {
            got.total = videos.length + (probe.photos?.length || 0);
            for (const item of got.items) if (nativeGifs.has(item.src)) item.asGif = true;
          }
        }
      } catch (error) {
        log('[gallery] X 直链抓取异常：' + String(error.message || error).slice(0, 100));
      }
    }
    if (selectedX) {
      const selected = await getXVideoViaFx(gTarget, { timeoutMs: 12000, getxbotTimeoutMs: 12000 });
      const chosen = selected.ok && await pickVideoUrlByHead(selected.video || { url: selected.url }, gMaxVideo || VIDEO_LIMITS.maxBytes);
      const selectedGif = selected.ok && xVideoType(selected.video?.type, selected.video?.url || selected.url) === 'gif';
      got = chosen ? await downloadGalleryUrls([chosen], { limit: 1, maxVideoBytes: gMaxVideo }) : null;
      if (got?.ok && selectedGif) {
        for (const item of got.items) item.asGif = true;
      }
      if (!got?.ok && selected.kind !== 'none') {
        const yt = await downloadWithYtDlp(gTarget, {
          dir: path.join(stateDir, 'gallery-cache'),
          python: biliPythonPath(),
          cookieFile: (await resolveCookiesFileFor(gTarget)).file || undefined,
          maxBytes: gMaxVideo || VIDEO_LIMITS.maxBytes,
          ffmpegPath: env.FFMPEG_PATH || cfg.socialV2?.voice?.ffmpegPath || null,
        });
        if (yt.ok) got = { ok: true, items: [{ file: yt.file, bytes: yt.bytes, kind: 'video', src: gTarget,
          asGif: selectedGif || yt.asGif }], total: 1, skipped: 0 };
      }
      if (!got?.ok) {
        sendJson({ ok: false, error: '没有取得链接指定的 X 视频', total: got?.total ?? 0 }, 502, { safeError: true });
        return;
      }
    } else if (!got?.ok) {
      got = await fetchGallery(gTarget, {
        python: biliPythonPath(),
        cookieFile: (await resolveCookiesFileFor(gTarget)).file || undefined,
        limit: gLimit,
        maxImageBytes: gMaxImage,
        maxVideoBytes: gMaxVideo
      });
    }
    // 【2026-12-07 加·X 推文回落】gallery-dl 走 X 接口近来一律回 'Unavailable'（带 cookie 也一样），
    // 单条推文的图集/动图就永远发不出去。ego 里是登录态真浏览器，打开同一个推文页能看到
    // video.twimg.com / pbs.twimg.com 的真实直链，所以这里补一条回落：列不出就用 ego 列，下载照旧走体积闸。
    if (!got.ok && /^https?:\/\/(?:www\.)?(?:x|twitter)\.com\/[^/]+\/status\/\d+/i.test(gTarget)) {
      try {
        const egoList = await xTweetMediaEgo(gTarget, { timeoutMs: 90000 });
        if (egoList.ok) {
          // 有视频就只发视频（图通常是封面/场景图，混着发会刷屏）
          const urls = egoList.videos.length
            ? egoList.videos
            : egoList.images;
          const egoGot = await downloadGalleryUrls(urls, {
            limit: gLimit,
            maxImageBytes: gMaxImage,
            maxVideoBytes: gMaxVideo
          });
          if (egoGot.ok) {
            // X 原生 GIF 通过 ego 回退时只剩 video.twimg.com 直链，
            // 下载器返回的 kind=video 会丢失原帖的 GIF 身份。tweet_video 是 X 动图容器。
            for (const item of egoGot.items || []) {
              if (item.kind === 'video' && xVideoType(item.type, item.src) === 'gif') item.asGif = true;
            }
            got = egoGot;
            log('[gallery] ego 回落成功 ' + gTarget.slice(0, 80) + '：' + egoGot.items.length + '/' + egoGot.total);
          } else {
            log('[gallery] ego 列出 ' + urls.length + ' 条但下载失败：' + egoGot.error);
          }
        } else {
          log('[gallery] ego 回落也没拿到媒体：' + String(egoList.error || '').slice(0, 120));
        }
      } catch (e) {
        log('[gallery] ego 回落异常：' + String(e?.message ?? e).slice(0, 120));
      }
    }
    if (!got.ok) {
      log('[gallery] 抓取失败 ' + gTarget.slice(0, 100) + '：' + got.error);
      if (unconfirmedVideo()) {
        sendJson({ ok: false, videoUnconfirmed: 1, sent: 0, total: got.total,
          error: '这次未取到媒体。上次视频的 QQ 回执未确认，本次未重发，请先核对群消息。' }, 502, { safeError: true });
        return;
      }
      sendJson({ ok: false, error: got.error, total: got.total }, 502);
      return;
    }
    if (body?.send === false) {
      sendJson({ ok: true, sent: 0, found: got.total, downloaded: got.items.length, skipped: got.skipped,
        items: got.items.map((item) => ({ path: item.file, kind: item.kind, bytes: item.bytes })) });
      return;
    }
    let gSent = 0;
    let videoSkipped = 0;
    let videoUnconfirmed = 0;
    // 【2026-12-07 加】单条推文页的图集按账本续发：已经发过的图不再从第一张重发，
    // 回执未确认的单独计数（可能已经进群），只补没试过/明确失败的。
    const gScope = canonicalV2Key(key);
    const gAlbumId = isXStatusLinkV2(gTarget) ? xStatusIdOfV2(gTarget) : '';
    let albumSkipped = 0;
    let albumUnconfirmed = 0;
    const videoCount = got.items.filter((it) => it.kind === 'video').length;
    const gFailed = [];
    for (const it of got.items) {
      const albumHash = gAlbumId && it.kind !== 'video' ? videoDelivery.albumImageHash(gScope, gAlbumId, it.src) : '';
      try {
        if (it.kind === 'video') {
          const urls = !multiVideoPost && videoCount === 1 && !/\/media\/?(?:\?|$)/i.test(gTarget) ? [gTarget, it.src] : [it.src];
          const asGif = it.asGif === true || (gAlbumId && /\/tweet_video\/[^/?]+\.mp4(?:\?|$)/i.test(it.src));
          const result = await sendVideoToQQ(key, it.file, { urls, asGif: Boolean(asGif) });
          if (result.sendStatus === 'unconfirmed') videoUnconfirmed++;
          else if (result.duplicate) videoSkipped++;
          else if (result.sent) gSent++;
          else gFailed.push({ kind: it.kind, error: result.note });
        } else {
          const buffer = fs.readFileSync(it.file);
          if (looksLikeVideoBuffer(buffer)) {
            // 图集里混进来的视频（66.7MB 那种）：按视频通道发，别塞图片通道挨一句「文件过大」。
            const result = await sendVideoToQQ(key, it.file, { urls: it.src && /^https?:\/\//i.test(it.src) ? [it.src] : [] });
            if (result.sendStatus === 'unconfirmed') videoUnconfirmed++;
            else if (result.duplicate) videoSkipped++;
            else if (result.sent) gSent++;
            else gFailed.push({ kind: 'video', error: result.note });
            try { fs.unlinkSync(it.file); } catch {}
            continue;
          }
          const result = await sendAlbumImage(key, gAlbumId, albumHash, buffer);
          if (result.status === 'unconfirmed') albumUnconfirmed++;
          else if (result.duplicate) albumSkipped++;
          else gSent++;
        }
      } catch (e) {
        gFailed.push({ kind: it.kind, error: String(e?.message ?? e).slice(0, 100) });
      }
      try { fs.unlinkSync(it.file); } catch {}
    }
    if (gAlbumId && gScope) {
      const sum = videoDelivery.albumSummary(gScope, gAlbumId);
      videoDelivery.albumBegin(gScope, gAlbumId, { total: Math.max(sum.total, got.items.length - videoCount) });
    }
    log(`[gallery] ${gTarget.slice(0, 80)} → 抓 ${got.total} 项，发 ${gSent}/${got.items.length}（跳过 ${got.skipped}，图集已发 ${albumSkipped} 张跳过，回执未确认 ${albumUnconfirmed + videoUnconfirmed}）`
      + ` 视频跳过 ${videoSkipped}，视频未确认 ${videoUnconfirmed}，图片未确认 ${albumUnconfirmed}，失败 ${gFailed.length}`);
    // ok 要把「只有图片回执未确认」也算成有结果：否则 MCP 会走全失败文案，
    // 而图很可能已经在群里，用户被告知失败就会再发一遍。
    sendJson({ ok: gSent + videoSkipped + videoUnconfirmed + albumSkipped + albumUnconfirmed > 0, sent: gSent, found: got.total, downloaded: got.items.length,
      skipped: got.skipped, videoSkipped, videoUnconfirmed,
      albumSkipped, albumUnconfirmed, albumId: gAlbumId || undefined, failed: gFailed.slice(0, 3) });
    return;
  });
}
