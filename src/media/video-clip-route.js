// /api/media/video-clip 的路由壳：把原来的内联分支搬出 bridge.js。
// 请求早已在桥接调度前通过 Host/令牌/CSRF/智能体总闸，这里只做端点自己的排队和校验。
export function registerVideoClipRoutes(on, deps) {
  const {
    isAgentCall, unifiedAgentToken, agentTokenOk, v2SessionAllowed, v2SessionInterjectionError,
    v2ToolEnabled,
  } = deps;

  // 旧实现挂在 pathname 上、不区分 GET/POST，所以这里继续匹配所有方法：
  // 非智能体调用仍要和以前一样落到统一的 404 not found。
  on('*', /^\/api\/media\/video-clip$/, async ({ req, readBody, sendJson }) => {
    if (!isAgentCall(req)) {
      sendJson({ ok: false, error: 'not found' }, 404);
      return;
    }
    const body = await readBody();
    const key = String(body?.key ?? '').trim();
    const tokenInfo = unifiedAgentToken(req, body);
    if (tokenInfo.error) { sendJson({ ok: false, error: tokenInfo.error }, 403); return; }
    const token = tokenInfo.token;
    if (!key || !token || !agentTokenOk(key, token)) { sendJson({ ok: false, error: '会话令牌无效' }, 403); return; }
    if (!v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
    const originError = v2SessionInterjectionError(req, key, body);
    if (originError) {
      sendJson({ ok: false, error: originError }, 403);
      return;
    }
    // 暂停/二代关闭/工具开关用访问器拿最新值，别在注册时冻住旧的 cfg 或 socialV2。
    if (deps.socialV2.paused || deps.cfg.socialV2?.enabled === false) {
      sendJson({ ok: false, error: 'AI 已暂停或二代模式已关闭' }, 403);
      return;
    }
    if (!v2ToolEnabled('videoClip')) { sendJson({ ok: false, error: '工具未启用：qq_video_clip' }, 403); return; }
    if (deps.cfg.socialV2?.biliVideo?.enabled === false) {
      sendJson({ ok: false, error: '视频发送已临时关闭（socialV2.biliVideo.enabled=false）' }, 403);
      return;
    }
    await deps.handleVideoClipRequest(body, sendJson);
  });
}
