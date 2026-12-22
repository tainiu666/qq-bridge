import { resolveMediaFfmpegPath } from '../ffmpeg-path.js';
// 外链视频抽帧路由：从 bridge.js 整体迁出的 POST /api/media/video-frames。
//
// 只负责 HTTP 入口的 URL 校验、参数整理、X/B站/抖音取流分流与回退、响应拼装；
// 下载器、cookie 解析、抽帧器、缓存与日志全部由桥接显式注入，离线测试可用假实现替换。
// 保持原语义：
//   · url 为空 400；媒体抽帧总开关关闭 403（先于地址校验与取流）；
//   · validateFetchUrl 拒绝返回 400；cookiesFile 只允许 state 目录内文件；
//   · maxBytes 以配置/调用方较小值为准，且至少 1MB、不超过抽帧默认硬顶；
//   · X 直链成功或 X 无视频结果直接采用，不再走通用下载；抖音单走专用取流，失败也不回落 yt-dlp；
//   · 通用下载失败仅在非 X 无视频、非指定 X 视频、非 B 站多 P、非抖音时回落一次第三方站代理；
//   · 下载失败按原因分档 502，抽帧失败分档 502，内部错误只进日志（safeError）；
//   · 成功响应保留原字段与帧图 base64。

export function registerVideoFramesRoutes(on, deps = {}) {
  const {
    fs, path, env = process.env, cfg, STATE_DIR, VIDEO_DEFAULTS,
    validateFetchUrl, isXStatusLinkV2, downloadXDirectBuffer, xVideoNumber,
    resolveCookiesFileFor, isDouyinUrl, siteProfileKeyV2, findBrowser,
    browseBackendForV2, douyinPlayCache, downloadDouyinVideo, downloadVideo,
    biliPartNumber, fetchVideoViaDyx, videoToFrameGrid,
  } = deps;
  const log = typeof deps.log === 'function' ? deps.log : () => {};

  async function handleVideoFrames({ readBody, sendJson }) {
    const body = await readBody();
    const target = String(body?.url ?? '').trim();
    if (!target) { sendJson({ ok: false, error: 'url 不能为空' }, 400); return; }
    const md = cfg.socialV2?.media ?? {};
    if (md.videoEnabled === false) {
      sendJson({ ok: false, stage: 'frames', error: '视频抽帧已关闭' }, 403);
      return;
    }
    // 【2026-11-18 修·P0】这里原来没有任何内网/协议校验：url 直通 yt-dlp 与抖音浏览器（
    // 后者还带本机 Chrome 的登录态），cookiesFile 直通 --cookies（任意本机文件都能当 cookie 库）。
    // 统一走 safe-fetch 的 IP 级判定（解析全部 A/AAAA 记录后逐个拒私有网段）。
    try {
      await validateFetchUrl(target);
    } catch (error) {
      sendJson({ ok: false, error: `地址被拒绝：${error?.message ?? error}` }, 400);
      return;
    }
    if (body?.cookiesFile) {
      const ckAbs = path.resolve(String(body.cookiesFile));
      if (!ckAbs.startsWith(path.resolve(STATE_DIR) + path.sep)) {
        sendJson({ ok: false, error: 'cookiesFile 只允许用 state 目录下的文件' }, 400);
        return;
      }
    }
    const ffmpegPath = resolveMediaFfmpegPath(cfg, env);
    const hard = Math.max(1024 * 1024, Number(md.videoMaxBytes) || VIDEO_DEFAULTS.maxBytes);
    const maxBytes = Math.max(1024 * 1024, Math.min(hard, Number(body?.maxBytes) || hard));
    const xLink = isXStatusLinkV2(target);
    const xDirect = xLink ? await downloadXDirectBuffer(target, maxBytes) : null;
    const xNoVideo = xDirect?.kind === 'photos' || xDirect?.kind === 'none';
    const selectedX = xLink && xVideoNumber(target) > 0;
    // 抖音单独走「浏览器接口挖 play_addr → 直链取流」：
    // yt-dlp 在本机对它自己的 cookie 文件回写必然 Permission denied，进程直接非 0 退出，
    // 上层只能看到「下载失败」，所以抖音这条路彻底不用 yt-dlp 了（详见 src/douyin.js 顶部）。
    // 【2026-11-24 修·cookie 来源】显式 cookiesFile → state/cookies 里的手工文件（已退役）
    // → wb-profile-* 真档案现场导出 → ego 真档案现场导出。
    // 起因：抽帧调用传了 cookiesFromBrowser=edge，而新版 Edge 的 cookie 是 App-Bound 加密，
    // yt-dlp 解不开（"Failed to decrypt with DPAPI"，issue 10927）；ego / Chrome 又有登录态，
    // 却因独立 --user-data-dir 不被 yt-dlp 认识。所以我们自己把 profile 的 cookie 导成文件喂它。
    let ckResolved = String(body?.cookiesFile || '').trim();
    if (!ckResolved && !xDirect?.ok && !xNoVideo) {
      const ckPicked = await resolveCookiesFileFor(target);
      ckResolved = ckPicked.file || '';
      if (ckResolved) log('[video] cookie 取自 ' + ckPicked.via + '（' + (ckPicked.count || 0) + ' 条）→ ' + path.basename(ckResolved));
      else if (ckPicked.error) log('[video] cookie 解析未成：' + ckPicked.error);
    }
    let dl;
    if (xDirect?.ok || xNoVideo) {
      dl = xDirect;
    } else if (isDouyinUrl(target)) {
      const ck = ckResolved;
      // profile 名一律按站点定（以前从 cookie 文件名推，文件退役后会推出 _profile-douyin 这种错目录）
      const profileKey = siteProfileKeyV2(target);
      // 抖动排查用：崩溃前最后一行日志能直接指向是哪一步死的（code=4294967295 没有 JS 堆栈）
      log(`[video] 抖音路径开工 target=${target.slice(0, 100)} ck=${ck ? path.basename(ck) : '(无)'} profile=wb-profile-${profileKey}`);
      try {
        dl = await downloadDouyinVideo(target, {
          browser: findBrowser(),
          ego: browseBackendForV2(target, cfg) === 'ego',
          cache: douyinPlayCache,
          cookiesFile: ck,
          profileDir: path.join(STATE_DIR, 'wb-profile-' + profileKey),
          // 【2026-11-18 修·P0】原来把调用方给的 maxBytes 原样透传：media-fetch 允许到 512MB
          // 并全量 Buffer.concat 进内存，到抽帧层才按 12MB 拒 —— 先白下载几百 MB 再丢掉，够打 OOM。
          // 这里以抽帧上限为硬顶，调用方只能把它调小。
          maxBytes,
          browseTimeoutMs: Number(body?.browseTimeoutMs) || undefined,
          onStep: (m) => log('[video/dy] ' + m)
        });
      } catch (error) {
        log(`[video] 抖音取流抛异常：${error?.stack || error?.message || error}`);
        dl = { ok: false, error: '抖音取流异常：' + (error?.message || error) };
      }
      log(`[video] 抖音返回 ok=${dl?.ok} via=${dl?.via || '-'} bytes=${dl?.bytes || 0}${dl?.ok ? '' : ' err=' + String(dl?.error || '').slice(0, 160)}`);
      if (dl.ok) log(`[video] 抖音直链取流成功（via=${dl.via || '?'}）${dl.bytes || 0} 字节 ${target.slice(0, 100)}`);
    } else {
      dl = await downloadVideo(target, {
        ytdlpPath: md.ytdlpPath,
        ffmpegPath,
        // 【2026-11-18 修·P0】原来把调用方给的 maxBytes 原样透传：media-fetch 允许到 512MB
        // 并全量 Buffer.concat 进内存，到抽帧层才按 12MB 拒 —— 先白下载几百 MB 再丢掉，够打 OOM。
        // 这里以抽帧上限为硬顶，调用方只能把它调小。
        maxBytes,
        maxHeight: body?.maxHeight,
        // 有 cookie 文件就不再叠浏览器名：两者同传 yt-dlp 会先去解浏览器库，白炸一次（2026-11-24）
        cookiesFromBrowser: ckResolved ? null : body?.cookiesFromBrowser,
        cookiesFile: ckResolved || undefined
      });
    }
    // 【2026-11-26 修】抽帧这条路原来没有任何兜底：B 站把直链下发到 PCDN 边缘域时
    // yt-dlp 必然 TLS EOF（实测 17:09 那条 b23.tv），而 dyx 的站点代理能绕开。
    // 所以 yt-dlp 失败后先回落一次第三方站代理，再判定整体失败。
    if (!dl.ok && !xNoVideo && !selectedX && !(biliPartNumber(target) > 1) && !isDouyinUrl(target)) {
      try {
        const fb = await fetchVideoViaDyx(target, {
          dir: path.join(STATE_DIR, 'gallery-cache'),
          maxBytes,
          downloadMs: 180000,
          log: (m) => log('[video/fb] ' + m)
        });
        if (fb.ok && fb.file && fs.existsSync(fb.file)) {
          const buf = fs.readFileSync(fb.file);
          try { fs.unlinkSync(fb.file); } catch {}
          if (buf.length > 4096 && buf.length <= maxBytes) {
            dl = { ok: true, buffer: buf, bytes: buf.length, note: 'yt-dlp 没拿到，改走第三方站代理', via: 'dyx' };
            log('[video] 抽帧兜底成功：第三方站代理 ' + (buf.length / 1048576).toFixed(2) + 'MB');
          }
        }
      } catch (e) { log('[video] 抽帧兜底异常：' + (e?.message ?? e)); }
    }
    if (!dl.ok) {
      log(`[video] 下载失败 ${target.slice(0, 140)}：${dl.error || '未知错误'}`);
      const rawErr = String(dl.error || '');
      const authIssue = /suspended|not permitted|requires? (?:login|authentication)|cookie|private|protected|age.?restricted|登录|停用/i.test(rawErr);
      const hint = xDirect?.kind === 'photos' || dl.kind === 'images'
        ? '这条是图片或图集，可以用 qq_gallery_fetch 获取'
        : selectedX ? '没有取到链接指定的 X 视频'
        : xNoVideo ? '这条 X 推文没有返回公开媒体'
        : authIssue ? '没有取到视频流，来源站可能要求有效登录或观看权限'
        : /超过|超限|too large|size limit/i.test(rawErr) ? '视频超过抽帧下载上限'
        : /超时|timed? ?out/i.test(rawErr) ? '下载视频超时' : '没有从来源站取到可用的视频流';
      sendJson({ ok: false, stage: 'download', error: hint, authIssue }, 502, { safeError: true });
      return;
    }
    const gridOpts = {};
    const pick = (k, v) => { if (v !== undefined && v !== null && v !== '') gridOpts[k] = v; };
    pick('frames', body?.frames ?? md.videoFrames);
    pick('maxSeconds', body?.maxSeconds ?? md.videoMaxSeconds);
    pick('cols', md.videoCols);
    pick('rows', md.videoRows);
    pick('tileWidth', md.videoTileWidth);
    pick('maxBytes', maxBytes);
    pick('tmpDir', md.videoTmpDir);
    pick('ffmpegPath', ffmpegPath);
    const grid = await videoToFrameGrid(dl.buffer, gridOpts);
    if (!grid.ok) {
      log(`[video] 抽帧失败 ${target.slice(0, 140)}：${grid.error || '未知错误'}`);
      const reason = /ffmpeg/i.test(grid.error || '') ? 'FFmpeg 未能解码或生成帧图' : '取得的视频无法生成帧图';
      sendJson({ ok: false, stage: 'frames', error: reason }, 502, { safeError: true });
      return;
    }
    log(`[video] 抽帧成功 ${dl.bytes} 字节 → ${grid.note}`);
    sendJson({
      ok: true,
      url: target,
      title: dl.title || '',
      duration: grid.duration ?? null,
      frames: grid.frames ?? null,
      note: [grid.note, dl.note].filter(Boolean).join('；'),
      via: dl.via || '',
      image: { mimeType: grid.mimeType, data: grid.buffer.toString('base64') }
    });
    return;
  }

  on('POST', '/api/media/video-frames', handleVideoFrames);
}
