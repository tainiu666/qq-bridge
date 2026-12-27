import { resolveMediaFfmpegPath } from '../ffmpeg-path.js';
import { albumQuietNotice } from '../album-delivery.js';
import { nameVideoFile, platformKeyForVideo } from '../video-file-name.js';

export function createVideoWorkers(deps) {
  const {
    gifDeliveryPolicy,
    path, STATE_DIR, biliPythonPath, process, cfg, ROOT, defaultCookiesFileFor, log, downloadBiliVideo,
    BILI_LIMITS, downloadWithYtDlp, fetchVideoViaEgo, fs, probeVideoMetaV2, probeVideoAudio, sendToQQ,
    videoSourceId, autoVideoAllowed, rememberVideoFileSource, appendActivity, sendReadyVideo,
    cleanupBiliCache, videoPlatformName, isXStatusLinkV2, xVideoNumber, isDouyinUrl, douyinAwemeId,
    resolveDouyinUrl, douyinPostKind, downloads, savePendingVideoV2, downloadDouyinImages, findBrowser,
    safeFetchBuffer, MAX_MEDIA_BYTES, MEDIA_FETCH_ALLOW_PORTS, acceptImageBuffer, sendImageToQQ,
    looksLikeUnknownSendError, recordMediaSafe, confirmedMessageId, downloadDouyinVideo,
    browseBackendForV2, douyinPlayCache, getXMediaViaFx, handoffMediaToAgentV2, xStatusId, sendXPhotosV2,
    biliNoteIntroV2, sendXAlbumNoteV2, fetchXVideoBuffer, ytdlpPlatform, resolveCookiesFileFor,
    downloadXDirectBuffer, fetchVideoViaDyx, videoDelivery, reportVideoJobFailure, formatBiliDurV2,
  } = deps;

  async function writeMediaBuffer(file, buffer) {
    const part = file + '.' + crypto.randomUUID() + '.part';
    try {
      await fs.promises.writeFile(part, buffer, { flag: 'wx' });
      if ((await fs.promises.stat(part)).size !== buffer.length) throw Error('媒体落盘长度不一致');
      await fs.promises.rename(part, file);
    } catch (error) {
      if (error.code !== 'EEXIST') await fs.promises.unlink(part).catch(() => {});
      throw error;
    }
  }

  async function runBiliDownload({ key, item, turn, source, claimResolved, fail }) {
    const { url, asGif, delivery } = item;
    const dir = path.join(STATE_DIR, 'bili');
    const python = biliPythonPath();
    const ffmpegPath = resolveMediaFfmpegPath(cfg);
    const cookieFile = defaultCookiesFileFor(url) || '';
    const requireAudio = !asGif;
    log('[video] ' + key + ' stage=download result=start platform=bilibili url=' + String(url).slice(0, 120));
    try {
      let r = null;
      let chainError = '';
      try {
        r = await downloadBiliVideo(url, { dir, python, log, requireAudio: !asGif, preferQqAvc: !asGif, ffmpegPath, cookieFile, maxBytes: BILI_LIMITS.maxBytes });
      } catch (error) {
        chainError = String(error?.message ?? error);
        log('[video] ' + key + ' stage=download result=direct_error ' + chainError.slice(0, 160));
        r = null;
      }
      if (turn) await turn;
      // 官方直连失败（不是确认超限）时，依次回落 yt-dlp 和第三方站；任何一路成功都仍走原投递账本。
      if (!r?.ok && r?.stage !== 'limit') {
        const directError = String(r?.error || chainError || '无返回');
        log('[video] ' + key + ' stage=download result=fallback_ytdlp ' + directError.slice(0, 160));
        try {
          const fb = await downloadWithYtDlp(url, { dir, python, log, cookieFile: cookieFile || undefined, requireAudio: !asGif,
            maxBytes: BILI_LIMITS.maxBytes, maxDurationSec: BILI_LIMITS.maxDurationSec, ffmpegPath });
          if (fb?.ok && fb.file) {
            r = { ...fb, via: fb.via || 'yt-dlp-fallback' };
          } else {
            r = fb && typeof fb === 'object' ? fb : { ok: false, error: String(fb?.error || '无返回') };
            chainError = (directError + '｜yt-dlp：' + String(r.error || '无返回')).slice(0, 220);
            log('[video] ' + key + ' stage=download result=fail_ytdlp ' + String(r.error || '无返回').slice(0, 120));
          }
        } catch (error) {
          chainError = (directError + '｜yt-dlp 异常：' + String(error?.message ?? error)).slice(0, 220);
          log('[video] ' + key + ' stage=download result=error_ytdlp ' + String(error?.message ?? error).slice(0, 120));
          r = { ok: false, error: chainError };
        }
      }
      if (!r?.ok && r?.stage !== 'limit') {
        const priorError = chainError || String(r?.error || '无返回');
        log('[video] ' + key + ' stage=download result=fallback_ego ' + priorError.slice(0, 160));
        try {
          const site = await fetchVideoViaEgo(url, { dir, maxBytes: BILI_LIMITS.maxBytes });
          if (site?.ok && site.file) {
            let rejectStage = '';
            let rejectError = '';
            try {
              const size = fs.statSync(site.file).size;
              const meta = await probeVideoMetaV2(site.file);
              const duration = Number(meta?.duration) || 0;
              if (!(size > 0) || size > BILI_LIMITS.maxBytes) {
                rejectStage = 'limit'; rejectError = '站点回退视频超过大小上限';
              } else if (duration > BILI_LIMITS.maxDurationSec) {
                rejectStage = 'limit'; rejectError = '站点回退视频超过 ' + Math.round(BILI_LIMITS.maxDurationSec / 60) + ' 分钟上限';
              } else if (requireAudio && (await probeVideoAudio(site.file, ffmpegPath)) !== true) {
                rejectStage = 'audio'; rejectError = '站点回退视频没有可确认的音轨';
              }
            } catch (error) {
              rejectStage = 'download'; rejectError = '站点回退视频校验异常：' + String(error?.message ?? error).slice(0, 100);
            }
            if (!rejectStage) {
              r = { ...site, sourceUrl: site.sourceUrl || url, via: 'ego-fallback' };
            } else {
              try { fs.unlinkSync(site.file); } catch {}
              r = { ok: false, stage: rejectStage, error: rejectError + '｜之前：' + priorError.slice(0, 120) };
              chainError = r.error;
              log('[video] ' + key + ' stage=download result=fail_ego ' + r.error.slice(0, 160));
            }
          } else {
            chainError = (priorError + '｜ego：' + String(site?.error || '无返回')).slice(0, 240);
            r = { ok: false, error: chainError, stage: r?.stage || 'download' };
            log('[video] ' + key + ' stage=download result=fail_ego ' + String(site?.error || '无返回').slice(0, 120));
          }
        } catch (error) {
          chainError = (priorError + '｜ego 异常：' + String(error?.message ?? error)).slice(0, 240);
          r = { ok: false, error: chainError, stage: r?.stage || 'download' };
          log('[video] ' + key + ' stage=download result=error_ego ' + String(error?.message ?? error).slice(0, 120));
        }
      }
      if (!r?.ok) {
        fail();
        const errorText = String(r?.error || chainError || '未知');
        log('[video] ' + key + ' stage=download result=fail ' + (r?.stage || '?') + '：' + errorText);
        // 群里/私聊都得说一声，别装死
        const why = r?.stage === 'limit' ? String(errorText || '超过回传限制')
          : r?.stage === 'audio' ? '没有取得可确认的音轨，已拦下无声视频'
          : /分 P/.test(errorText) ? '无法核对分 P，请发带 p 参数的播放页链接'
          : r?.stage === 'probe' ? '无法读取视频信息，请检查链接和访问权限'
          : '下载失败，请稍后重试';
        await sendToQQ(key, '这个视频我下不下来：' + why.slice(0, 80) + '\n' + url, { ai: true }).catch(() => {});
        return;
      }
      const resolvedSource = videoSourceId(r.sourceUrl) || source;
      if (!claimResolved(resolvedSource)) {
        try { fs.unlinkSync(r.file); } catch {}
        return;
      }
      if (!autoVideoAllowed(key, delivery, [source, resolvedSource])) {
        try { fs.unlinkSync(r.file); } catch {}
        return;
      }
      try {
        const named = nameVideoFile(r.file, { url, platform: 'bili' });
        if (named && named !== r.file) { r.file = named; log('[bili] 视频命名：' + path.basename(named)); }
      } catch {}
      await rememberVideoFileSource(key, r.file, [url, r.sourceUrl]);
      r.asGif = asGif;
      r.requireAudio = !asGif;
      r.sourcePlatform = 'bili';
      appendActivity(key + ' [bili] 下载完成 ' + (r.bytes / 1048576).toFixed(1) + 'MB ' + String(r.title || '').slice(0, 40));
      await sendReadyVideo(key, 'bili', r, delivery);
    } catch (error) {
      fail();
      if (turn) await turn;
      log('[video] ' + key + ' stage=download result=error ' + (error?.message ?? error));
      await sendToQQ(key, 'B站视频处理时出了问题，这条没有发出来。需要的话稍后重新发这条链接。', { ai: true }).catch(() => {});
    } finally {
      try { cleanupBiliCache(dir); } catch {}
    }
  }

  // 整帖只占一次发送者额度。每项单独认领，串行交给原成品队列。
  async function sendXBatch(key, item, source, probe, dir, forgetRecent) {
    item.completed ??= [];
    const failed = [];
    for (const [index, video] of probe.videos.entries()) {
      if (!autoVideoAllowed(key, item.delivery, [source])) break;
      const id = videoSourceId(video.url);
      if (!id || item.completed.includes(id)) continue;
      const asGif = item.asGif || video.type === 'gif';
      const { record } = videoDelivery.claim(key, [id], 'processing', null,
        asGif ? 'gif' : 'video', asGif ? gifDeliveryPolicy() : undefined);
      if (!record) continue;
      let file;
      try {
        const result = await fetchXVideoBuffer(video, BILI_LIMITS.maxBytes);
        if (!result.ok || !result.buffer || result.buffer.length > BILI_LIMITS.maxBytes) {
          throw new Error(result.error || '视频不可用或超限');
        }
        file = path.join(dir, 'xg-' + crypto.randomUUID() + '.mp4');
        await writeMediaBuffer(file, result.buffer);
        const durationSec = Number((await probeVideoMetaV2(file)).duration) || Number(video.duration) || 0;
        if (durationSec > BILI_LIMITS.maxDurationSec) throw new Error('视频时长超限');
        if (!autoVideoAllowed(key, item.delivery, [source])) break;
        try {
          const named = nameVideoFile(file, { url: source || video.url, platform: 'x' });
          if (named && named !== file) { file = named; log('[dyx] X 视频命名：' + path.basename(named)); }
        } catch {}
        await rememberVideoFileSource(key, file, [video.url, result.sourceUrl].filter(Boolean));
        await sendReadyVideo(key, 'dyx', {
          file, title: '[' + (index + 1) + '/' + probe.videos.length + '] ' + (probe.title || ''),
          uploader: probe.author, durationSec, asGif: asGif || result.asGif === true,
        }, record, { item, id, source });
      } catch (error) {
        failed.push(index + 1);
        log('[dyx] X 多媒体 ' + source + ' 第 ' + (index + 1) + ' 项异常：' + String(error.message || error).slice(0, 100));
      } finally {
        if (!item.completed.includes(id)) {
          videoDelivery.release(record);
          if (file) try { fs.unlinkSync(file); } catch {}
        }
      }
    }
    log('[dyx] X 多媒体 ' + source + ' 共 ' + probe.videos.length + ' 项，已交给发送队列 ' + item.completed.length + ' 项');
    if (failed.length) {
      forgetRecent();
      await sendToQQ(key, '这条 X 的第 ' + failed.join('、') + ' 项没能处理，其他项已继续。', { ai: true }).catch(() => {});
    }
  }

  async function runDyxDownload({ key, item, turn, deferIfPaused, source, claimResolved, fail, forgetRecent }) {
    const { url, asGif, delivery } = item;
    const platform = videoPlatformName(url);
    function logFeedbackError(error) {
      log('[video] ' + key + ' 失败反馈异常：' + (error?.message ?? error));
    }
    const dir = path.join(STATE_DIR, 'bili');
    log('[video] ' + key + ' stage=parse result=start platform=' + platform + ' url=' + String(url).slice(0, 120));
    try {
      fs.mkdirSync(dir, { recursive: true });
      // 三条路谁成用谁：抖音直取 / yt-dlp 直连 / 第三方站兜底
      let got = null;
      let nativeGif = false;
      let xMeta = null;
      const selectedX = isXStatusLinkV2(url) && xVideoNumber(url) > 0;
      // X 可提前探测和下载单项。共享浏览器、图集和整帖操作等前项退出。
      if (turn && !isXStatusLinkV2(url)) {
        await turn;
        if (deferIfPaused()) return;
      }
      // ① 抖音：直接走自带浏览器路径，跳过对它基本必败的第三方站；并识别「图文/图集」不再当视频抽帧。
      if (isDouyinUrl(url)) {
        let finalUrl = url;
        try { if (!douyinAwemeId(url)) finalUrl = (await resolveDouyinUrl(url, { timeoutMs: 15000 })) || url; } catch {}
        if (!claimResolved(videoSourceId(finalUrl))) return;
        const postKind = douyinPostKind(finalUrl);
        if (postKind === 'note' || postKind === 'slides') {
          downloads.detach(key, 'dyx', delivery);
          savePendingVideoV2();
          if (asGif) {
            await sendToQQ(key, '这条抖音链接是图文，里面没有可转 GIF 的视频。', { ai: true }).catch(() => {});
            return;
          }
          log('[dyx] 抖音图文/图集，不是视频：' + String(finalUrl).slice(0, 100));
          // 2026-11-21 主人要求关掉"自动往群里发图"：抖音图文/图集默认不再自动下载并发群（之前一条图集刷了 9 张）。
          // 恢复：config socialV2.biliVideo.autoDouyinAlbumImages=true 或环境变量 QQB_DY_ALBUM=1。
          // 2026-11-22 主人要求恢复：抖音图集默认自动下载并发群；要关设 config socialV2.biliVideo.autoDouyinAlbumImages=false 或 QQB_DY_ALBUM=0
          const dyAlbumOff = (cfg.socialV2?.biliVideo?.autoDouyinAlbumImages === false) || process.env.QQB_DY_ALBUM === '0';
          if (dyAlbumOff) {
            log('[video] ' + key + ' stage=parse result=skip 抖音图文自动发图已关闭（config/ENV）');
            return;
          }
          let sent = 0, unconfirmed = 0;
          const notice = albumQuietNotice(key, sendToQQ);
          try {
            const imgs = await downloadDouyinImages(finalUrl, {
              browser: findBrowser(),
              cookiesFile: defaultCookiesFileFor(url),
              profileDir: path.join(STATE_DIR, 'wb-profile-dyx-fallback'),
              limit: 9,
              onStep: (m) => log('[dyx/dy-img] ' + m)
            });
            if (imgs.ok && imgs.images && imgs.images.length) {
              for (const u of imgs.images.slice(0, 9)) {
                try {
                  const fetched = await safeFetchBuffer(u, MAX_MEDIA_BYTES, { allowPorts: MEDIA_FETCH_ALLOW_PORTS });
                  if (fetched && fetched.buffer && acceptImageBuffer(fetched.buffer, '抖音图文')) {
                    let dyReceipt = null;
                    try { dyReceipt = await sendImageToQQ(key, fetched.buffer, { gallery: true, onQuiet: notice.onQuiet }); }
                    catch (dyError) {
                      if (looksLikeUnknownSendError(dyError)) unconfirmed++;
                      recordMediaSafe({ scope: key, status: looksLikeUnknownSendError(dyError) ? 'unconfirmed' : 'failed', mediaType: 'gallery', note: looksLikeUnknownSendError(dyError) ? 'QQ 回执未确认' : '发送失败（未重发）' });
                      throw dyError;
                    }
                    const confirmed = confirmedMessageId(dyReceipt) !== null;
                    if (confirmed) sent++; else unconfirmed++;
                    recordMediaSafe({ scope: key, status: confirmed ? 'sent' : 'unconfirmed', mediaType: 'gallery', note: confirmed ? '' : 'QQ 回执未确认' });
                  }
                } catch (e) { log('[dyx] 图文取图失败：' + String(e?.message ?? e).slice(0, 100)); }
              }
            }
          } catch (e) { log('[dyx] 图文处理异常：' + String(e?.message ?? e).slice(0, 120)); }
          if (sent || unconfirmed) {
            const summary = '抖音图文已确认 ' + sent + ' 张，未确认 ' + unconfirmed + ' 张';
            appendActivity(key + ' [dyx] ' + summary);
            log('[dyx] ' + summary);
            if (unconfirmed && !notice.started) await sendToQQ(key, summary + '，请先核对消息，我不会自动重发。', { ai: true }).catch(() => {});
            return;
          }
          forgetRecent();
          log('[video] ' + key + ' stage=parse result=skip 抖音图文（无可用图）');
          await sendToQQ(key, '这条是抖音图文/笔记，不是能发的视频，我没当视频处理。\n' + url, { ai: true }).catch(() => {});
          return;
        }
        // 真视频：直接走自带抖音路径（第三方站对抖音基本必败，别白等一轮 Chrome）
        try {
          const dy = await downloadDouyinVideo(finalUrl, {
            browser: findBrowser(),
            ego: browseBackendForV2(url, cfg) === 'ego',
            cache: douyinPlayCache,
            cookiesFile: defaultCookiesFileFor(url),
            profileDir: path.join(STATE_DIR, 'wb-profile-dyx-fallback'),
            maxBytes: BILI_LIMITS.maxBytes,
            onStep: (m) => log('[dyx/dy] ' + m)
          });
          if (dy.ok && dy.buffer && dy.buffer.length > 4096) {
            const f = path.join(dir, 'dyx-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8) + '.mp4');
            await writeMediaBuffer(f, dy.buffer);
            got = { ok: true, file: f, bytes: dy.bytes || dy.buffer.length, title: dy.title || '', author: dy.author || '', sourceUrl: dy.sourceUrl || finalUrl, source: 'douyin' };
            log('[dyx] 抖音直取成功 ' + ((dy.bytes || 0) / 1048576).toFixed(2) + 'MB' + (dy.note ? '（' + dy.note + '）' : ''));
          } else {
            got = { ok: false, error: '抖音未返回指定作品的可用视频流' };
            log('[dyx] 抖音直取失败：' + String(dy.error || '未知').slice(0, 120));
          }
        } catch (error) {
          log('[dyx] 抖音直取异常：' + String(error?.message ?? error).slice(0, 120));
          got = { ok: false, error: '抖音接口出错，未取得指定作品' };
        }
      } else {
        // ②.0 【2026-11-29】X 先判类型：图集直接发图，别拿 yt-dlp / 第三方站硬啃
        let missingX = false;
        async function classifyX(refresh404 = false) {
          let probe = null;
          try { probe = await getXMediaViaFx(url, refresh404
            ? { timeoutMs: 8000, getxbotTimeoutMs: 5000, refresh404, waitTransient: true, alternateSources: true }
            : { timeoutMs: 12000 }); }
          catch (e) { probe = { ok: false, kind: 'unavailable', error: String(e?.message ?? e) }; }
          if (probe && (probe.title || probe.author)) {
            xMeta = {
              title: String(probe.title || '').trim() || xMeta?.title || '',
              author: String(probe.author || '').trim() || xMeta?.author || ''
            };
          }
          missingX = probe?.kind === 'unavailable';
          if (refresh404) {
            log('[dyx] X 重新解析 kind=' + probe?.kind);
            if (deferIfPaused?.()) return;
          }
          if (missingX) {
            const reason = String(probe.error || '').match(/HTTP \d{3}|冷却中|timeout|timed out|aborted|fetch failed/i);
            log('[dyx] X 暂不可用 reason=' + (reason?.[0] || 'unknown'));
          }
          log('[dyx] X 探测 kind=' + String(probe && probe.kind)
            + ' photos=' + ((probe && probe.photos && probe.photos.length) || 0)
            + ' videos=' + ((probe && probe.videos && probe.videos.length) || 0)
            + ' url=' + String(url).slice(0, 100));
          if (probe?.kind !== 'video' || probe.videos?.length !== 1 || item.completed) {
            if (turn) await turn;
            if (deferIfPaused?.()) return;
          }
          if (probe && probe.kind === 'photos') {
            // 图集由逐张回执账本管理，不要把已开始发图的任务当作视频下载重放。
            downloads.detach(key, 'dyx', delivery);
            savePendingVideoV2();
            if (asGif) {
              await sendToQQ(key, '这条 X 链接是图片帖，里面没有可转 GIF 的视频。', { ai: true }).catch(() => {});
              return;
            }
            const albumOff = (cfg.socialV2?.biliVideo?.autoXAlbumImages === false) || process.env.QQB_X_ALBUM === '0';
            if (albumOff) {
              log('[video] ' + key + ' stage=parse result=skip X 图集自动发图已关闭（config/ENV）');
              await handoffMediaToAgentV2(key, url, 'X 图集（自动发图已关）', '桥接侧自动发图被关掉，交给她自己决定发不发');
              return;
            }
            const xAlbumId = xStatusId(url);
            const album = await sendXPhotosV2(key, probe.photos, { albumId: xAlbumId, mode: 'initial' });
            if (album.sent > 0 || album.unconfirmed > 0) {
              appendActivity(key + ' [dyx] X 图集已发 ' + album.sent + '/' + album.total + ' 张'
                + (album.unconfirmed ? '（' + album.unconfirmed + ' 张未确认）' : ''));
              // B 档：不插话，但必须给自己留痕——否则她被问到「这组图是不是你发的」会懵或否认。
              biliNoteIntroV2(key, { kind: 'album', title: 'X 图集 ' + album.albumSent + '/' + album.total + ' 张', uploader: probe.author || '', durationSec: 0 });
              log('[dyx] X 图集已发 ' + album.sent + '/' + album.total + ' 张：《' + String(probe.title || '').slice(0, 30) + '》');
              await sendXAlbumNoteV2(key, xAlbumId, album);
              return;
            }
            if (album.total > 0 && !album.tried && !album.failed.length) {
              const pending = album.albumUnconfirmed;
              await sendToQQ(key, '这条 X 图集已确认发送 ' + album.albumSent + ' 张'
                + (pending ? '，另有 ' + pending + ' 张回执没确认（先核对群消息，别急着重发）' : '') + '。', { ai: true }).catch(() => {});
              return;
            }
            log('[video] ' + key + ' stage=parse result=fail X 图集这次一张都没发出去（试过 ' + album.tried + ' 张，取不到 ' + (album.failed || []).length + ' 张）');
            if (album.albumUnconfirmed > 0) {
              // 有未确认的图：可能已经进群了，别再交接一遍让人重复发。
              await sendXAlbumNoteV2(key, xAlbumId, album);
              return;
            }
            await handoffMediaToAgentV2(key, url, 'X 图集', '图集直链这次全都没下下来（试过 ' + album.tried + ' 张）');
            return;
          }
          if (probe && probe.kind === 'none') {
            log('[video] ' + key + ' stage=parse result=skip X 没有媒体：' + String((probe && probe.error) || '').slice(0, 100));
            await handoffMediaToAgentV2(key, url, 'X', (probe && probe.error) || '这条推文没有可直接下载的媒体（纯文字/已删/受限）');
            return;
          }
          // 2026-12-02：混合帖（图+视频）——先把图发了，再走下面的视频直链，两边都不落。
          if (!asGif && probe && probe.kind === 'mixed' && probe.photos && probe.photos.length) {
            const mixedAlbumOff = (cfg.socialV2?.biliVideo?.autoXAlbumImages === false) || process.env.QQB_X_ALBUM === '0';
            if (!mixedAlbumOff) {
              const mixedAlbumId = xStatusId(url);
              const album = await sendXPhotosV2(key, probe.photos, { albumId: mixedAlbumId, mode: 'initial' });
              if (album.sent > 0 || album.unconfirmed > 0) {
                appendActivity(key + ' [dyx] X 混合帖图已发 ' + album.sent + '/' + album.total + ' 张' + (album.unconfirmed ? '（' + album.unconfirmed + ' 张未确认）' : ''));
                biliNoteIntroV2(key, { kind: 'album', title: 'X 混合帖图 ' + album.albumSent + '/' + album.total + ' 张', uploader: probe.author || '', durationSec: 0 });
                await sendXAlbumNoteV2(key, mixedAlbumId, album, { mixed: true });
              } else {
                log('[video] ' + key + ' stage=parse result=skip X 混合帖图这次没有新的要发（试过 ' + album.tried + ' 张）');
              }
            }
          }
          if (!selectedX && (probe?.videos?.length > 1 || (item.completed && probe?.videos?.length))) {
            await sendXBatch(key, item, source, probe, dir, forgetRecent);
            return;
          }
          const targetVideo = probe?.videos?.[0];
          nativeGif = targetVideo?.type === 'gif';
          if (nativeGif) {
            item.asGif = true;
            savePendingVideoV2();
          }
          if (targetVideo) {
            const x = await fetchXVideoBuffer(targetVideo, BILI_LIMITS.maxBytes);
            if (x.ok) {
              const file = path.join(dir, 'xg-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6) + '.mp4');
              await writeMediaBuffer(file, x.buffer);
              got = { ...x, file, title: probe.title, author: probe.author, source: probe.source || 'x-direct' };
              log('[dyx] X 直链成功(' + got.source + ') ' + (x.bytes / 1048576).toFixed(2) + 'MB');
            } else {
              log('[dyx] X 直链未成：' + String(x.error).slice(0, 100));
            }
          }
          return 'continue';
        }
        if (isXStatusLinkV2(url) && await classifyX() !== 'continue') return;
        if (turn) await turn;
        // ② 非抖音：yt-dlp 原生支持的平台先直连（快、绕开第三方站与 Cloudflare）
        const plat = ytdlpPlatform(url);
        if (!got && plat && plat !== 'bilibili') {
          try {
            const ytCk = (await resolveCookiesFileFor(url)).file || undefined;
            const yt = await downloadWithYtDlp(url, {
              dir,
              python: biliPythonPath(),
              cookieFile: ytCk,
              maxBytes: BILI_LIMITS.maxBytes,
              maxDurationSec: BILI_LIMITS.maxDurationSec,
              ffmpegPath: resolveMediaFfmpegPath(cfg)
            });
            if (yt.ok) {
              // 上面已排除 bilibili：此分支只收非 B 平台，不探测音轨（允许合法静音）。
              got = { ok: true, file: yt.file, bytes: yt.bytes, title: yt.title, author: yt.uploader, durationSec: yt.durationSec, sourceUrl: yt.sourceUrl, source: 'ytdlp', asGif: yt.asGif };
              log('[dyx] yt-dlp 直连成功 ' + ((yt.bytes || 0) / 1048576).toFixed(2) + 'MB：《' + String(yt.title || '').slice(0, 30) + '》');
            } else if (yt.stage === 'limit') {
              await sendToQQ(key, '这个视频超过回传限制：' + String(yt.error).slice(0, 100), { ai: true }).catch(() => {});
              return;
            } else {
              log('[dyx] yt-dlp 未成（' + String(yt.error || '').slice(0, 80) + '），回落第三方站');
            }
          } catch (e) { log('[dyx] yt-dlp 异常：' + String(e?.message ?? e).slice(0, 120)); }
        }
        // yt-dlp 失败后可重试 X 来源，原生动图仍走 GIF 发送链路。
        // 首次接口失败可能是暂时的。视频专用接口会丢掉恢复后的图集或多项媒体。
        if (!got && missingX) {
          if (await classifyX(true) !== 'continue') return;
        } else if (!got && isXStatusLinkV2(url)) {
          const x = await downloadXDirectBuffer(url, BILI_LIMITS.maxBytes);
          if (x.ok) {
            const file = path.join(dir, 'fx-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6) + '.mp4');
            await writeMediaBuffer(file, x.buffer);
            got = { ...x, file, source: 'x-direct' };
          } else {
            nativeGif ||= x.asGif === true;
            log('[dyx] X 直链重试未成：' + String(x.error).slice(0, 100));
          }
        }
        // ③ 仍未成：走原第三方站链路兜底
        if (!got && !selectedX) {
          try {
            const eg = await fetchVideoViaEgo(url, { dir, maxBytes: BILI_LIMITS.maxBytes, log: (m) => log(m) });
            if (eg && eg.ok) { got = eg; log('[dyx] ego 解析+下载成功 ' + ((eg.bytes || 0) / 1048576).toFixed(2) + 'MB'); }
          } catch (e) { log('[dyx] ego 异常：' + String(e?.message ?? e).slice(0, 120)); }
        }
        if (!got && !selectedX) {
          got = await fetchVideoViaDyx(url, {
            dir,
            browserPath: cfg.socialV2?.biliVideo?.chromePath,
            maxBytes: BILI_LIMITS.maxBytes,
            log: (m) => log(m)
          });
          // 慢速兜底结束后只再查一次。只有仍未解析、未交付任何媒体时才会进入。
          if (!got?.ok && missingX && await classifyX(true) !== 'continue') return;
        }
      }
      if (!got) got = { ok: false, error: selectedX ? '没有取到链接指定的 X 视频' : '没有可用的下载路径' };
      if (!got.ok) {
        fail();
        videoDelivery.release(delivery);
        // 通知可能已送达，反馈异常不能再进入外层下载失败处理。
        await reportVideoJobFailure({
          error: got.error || '下载失败',
          url,
          platform,
          isDouyin: isDouyinUrl(url),
          sendToQQ: (message) => sendToQQ(key, message, { ai: true }),
          handoff: (failedUrl, failedPlatform, reason) => handoffMediaToAgentV2(key, failedUrl, failedPlatform, reason),
          log: (reason) => log('[video] ' + key + ' stage=parse result=fail ' + reason),
        }).catch(logFeedbackError);
        return;
      }
      const probe = await probeVideoMetaV2(got.file);
      const durationSec = Number(got.durationSec) || Number(probe.duration) || 0;
      // X 走第三方站/yt-dlp 兜底时标题作者可能是站点给的；有 X 侧探测结果就以推文自身元数据为准。
      if (isXStatusLinkV2(url) && xMeta && got?.ok) {
        if (xMeta.title) got.title = xMeta.title;
        if (xMeta.author) got.author = xMeta.author;
      }
      if (got.file) {
        try {
          const named = nameVideoFile(got.file, { url, platform: platformKeyForVideo(url, platform), hint: platform });
          if (named && named !== got.file) { got.file = named; log('[dyx] 视频命名：' + path.basename(named)); }
        } catch {}
      }
      const r = { file: got.file, title: got.title, uploader: got.author, durationSec,
        asGif: asGif || nativeGif || got.asGif === true };
      const downloadedSource = videoSourceId(got.sourceUrl);
      if (!autoVideoAllowed(key, delivery, [source, downloadedSource].filter(Boolean))) {
        try { fs.unlinkSync(got.file); } catch {}
        return;
      }
      if (!claimResolved(downloadedSource, r.asGif)) {
        try { fs.unlinkSync(got.file); } catch {}
        return;
      }
      await rememberVideoFileSource(key, got.file, [url, got.sourceUrl]);
      if (durationSec > BILI_LIMITS.maxDurationSec) {
        try { fs.unlinkSync(got.file); } catch {}
        await sendToQQ(key, '这个视频 ' + formatBiliDurV2(durationSec) + '，超过 ' + (BILI_LIMITS.maxDurationSec / 60) + ' 分钟上限，我没发。', { ai: true }).catch(() => {});
        return;
      }
      if (got.bytes > BILI_LIMITS.maxBytes) {
        try { fs.unlinkSync(got.file); } catch {}
        await sendToQQ(key, '这个视频 ' + (got.bytes / 1048576).toFixed(0) + 'MB，超过 ' + (BILI_LIMITS.maxBytes / 1048576).toFixed(0) + 'MB 上限，我没发。', { ai: true }).catch(() => {});
        return;
      }
      appendActivity(key + ' [dyx] 下载完成 ' + (got.bytes / 1048576).toFixed(1) + 'MB ' + String(got.title || '').slice(0, 40));
      await sendReadyVideo(key, 'dyx', r, delivery);
    } catch (error) {
      if (turn) await turn;
      fail();
      await reportVideoJobFailure({
        error,
        url,
        platform,
        isDouyin: isDouyinUrl(url),
        sendToQQ: (message) => sendToQQ(key, message, { ai: true }),
        handoff: (failedUrl, failedPlatform, reason) => handoffMediaToAgentV2(key, failedUrl, failedPlatform, reason),
        log: (reason) => log('[video] ' + key + ' stage=parse result=error ' + reason),
      }).catch(logFeedbackError);
    } finally {
      try { cleanupBiliCache(dir); } catch {}
    }
  }

  return { runBiliDownload, runDyxDownload };
}
