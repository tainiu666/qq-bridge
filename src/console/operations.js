export function registerOperationsRoutes(on, deps) {
  const {
    isAgentCall
  } = deps;
  // ── 运维：最近视频投递（只读，仅控制台）2026-12-06 ─────────────────────
  // 暴露「最近发生了什么」的有界近况，不含来源 URL、文件路径、原始内容、令牌与指纹。
  // 鉴权沿用上面的控制台令牌；带 agent 身份的调用显式拒绝（MCP 同时带两枚令牌也挡得住）。

  on('GET', '/api/operations/video-deliveries', ({ req, sendJson }) => {
    if (isAgentCall(req)) {
      sendJson({ ok: false, error: '该接口仅控制台可用' }, 403);
      return;
    }
    try {
      // 旧路由保持旧口径：只回视频与视频的 GIF 预览，不把 image/gallery 混进来。
      sendJson({ ok: true, ...deps.videoDelivery.snapshot({ limit: 60, mediaTypes: ['video', 'gif'], countsFiltered: true }) });
    } catch (error) {
      // 监听已开、投递跟踪器尚未初始化完（TDZ）时也不能 500 风暴：明确 503 + 可重试。
      sendJson({ ok: false, error: '投递记录尚未就绪，请稍后重试' }, 503);
    }
  });
  // ── 运维：最近媒体投递（只读，仅控制台）2026-12-08 ────────────────────
  // 与上面旧的 video-deliveries 同权：控制台令牌 + 拒绝 agent 身份 + 未就绪 503。
  // 多出来的是 query 筛选（mediaType / status / scope）与每行 mediaType；旧接口语义不变。

  on('GET', '/api/operations/media-deliveries', ({ req, url, sendJson }) => {
    if (isAgentCall(req)) {
      sendJson({ ok: false, error: '该接口仅控制台可用' }, 403);
      return;
    }
    try {
      const mediaType = String(url.searchParams.get('mediaType') ?? '').trim();
      const status = String(url.searchParams.get('status') ?? '').trim();
      const scope = String(url.searchParams.get('scope') ?? '').trim();
      const scopeQuery = url.searchParams.get('scopeQuery') ?? '';
      const inProgress = url.searchParams.get('inProgress') === '1';
      const requestedLimit = Number(url.searchParams.get('limit'));
      const limit = Number.isFinite(requestedLimit) && requestedLimit > 0 ? Math.floor(requestedLimit) : 60;
      // 只有新媒体接口显式带出 mediaType；旧 video-deliveries 与默认 snapshot 保持旧字段集合。
      sendJson({ ok: true, ...deps.videoDelivery.snapshot({ limit, mediaType, status, scope, scopeQuery, inProgress, includeMediaType: true }) });
    } catch (error) {
      // 与旧接口一致：跟踪器尚未初始化完（TDZ）时明确 503 + 可重试，不 500 风暴。
      sendJson({ ok: false, error: '投递记录尚未就绪，请稍后重试' }, 503);
    }
  });
  // ── 运维：媒体风控闸门状态 / 手动解除冷却（仅控制台，拒绝 agent 身份）──────
  // 只读状态包含 pausedUntil、剩余毫秒、lastReason、lastSubmitAt；解除只清冷却，不动投递账本。
  on('GET', '/api/operations/media-risk', ({ req, sendJson }) => {
    if (isAgentCall(req)) {
      sendJson({ ok: false, error: '该接口仅控制台可用' }, 403);
      return;
    }
    try {
      const state = deps.getMediaRisk?.();
      if (!state) { sendJson({ ok: false, error: '风控闸门尚未就绪，请稍后重试' }, 503); return; }
      sendJson({ ok: true, ...state });
    } catch {
      sendJson({ ok: false, error: '风控闸门尚未就绪，请稍后重试' }, 503);
    }
  });
  on('POST', '/api/operations/media-risk/clear', ({ req, sendJson }) => {
    if (isAgentCall(req)) {
      sendJson({ ok: false, error: '该接口仅控制台可用' }, 403);
      return;
    }
    try {
      if (typeof deps.clearMediaRisk !== 'function') { sendJson({ ok: false, error: '风控闸门尚未就绪，请稍后重试' }, 503); return; }
      const state = deps.clearMediaRisk();
      sendJson({ ok: true, ...state });
    } catch {
      sendJson({ ok: false, error: '风控闸门尚未就绪，请稍后重试' }, 503);
    }
  });
  // ── 运维：清除最近媒体投递展示记录（仅控制台）──────────────────────────
  // 只清事件账本，不动去重、发送与图集账本；进行中的投递行保留。
  on('POST', '/api/operations/media-deliveries/clear', ({ req, sendJson }) => {
    if (isAgentCall(req)) {
      sendJson({ ok: false, error: '该接口仅控制台可用' }, 403);
      return;
    }
    try {
      const result = deps.videoDelivery.clearEvents();
      sendJson({ ok: true, cleared: Number(result?.cleared) || 0, kept: Number(result?.kept) || 0,
        ...deps.videoDelivery.snapshot({ limit: 240, includeMediaType: true }) });
    } catch (error) {
      sendJson({ ok: false, error: '投递记录尚未就绪，请稍后重试' }, 503);
    }
  });
}
