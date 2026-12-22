export function registerGroupForwardRoutes(on, deps) {
  const {
    authorizeGroup, normalizeConvKeyInput, agentTokenOk, modeAllowed, cfg, v2ToolEnabled, getSocialV2State,
    seenForwardIds, bot, formatForwardResponse, log, rememberForwardMedia, MAX_MEDIA_COUNT, forwardMediaRefs,
    canonicalV2Key, forwardMediaKey, fetchMediaData
  } = deps;

  on('GET', '/api/socialV2/forward-message', async ({ req, url, sendJson }) => {
    const key = String(url.searchParams.get('key') ?? '').trim();
    const id = String(url.searchParams.get('id') ?? '').trim();
    const agentToken = String(req.headers['x-agent-token'] ?? '').trim();
    const keyMatch = /^(group|private):(\d+)$/.exec(normalizeConvKeyInput(key));
    if (!keyMatch) { sendJson({ ok: false, error: 'key 格式应为 group:群号 或 private:QQ号' }, 400); return; }
    if (!id) { sendJson({ ok: false, error: 'id 不能为空' }, 400); return; }
    if (deps.currentMode !== 'reserved2') {
      sendJson({ ok: false, error: '合并转发查看仅 reserved2 模式可用' }, 403);
      return;
    }
    if (!agentToken) {
      sendJson({ ok: false, error: 'reserved2 模式读取合并转发必须携带 agent token' }, 403);
      return;
    }
    if (!agentTokenOk(key, agentToken)) {
      sendJson({ ok: false, error: 'agent token 无效' }, 403);
      return;
    }
    const kind = keyMatch[1];
    const num = Number(keyMatch[2]);
    if (!Number.isFinite(num) || num <= 0 || !modeAllowed(key, kind, num, cfg, deps.currentMode)) {
      sendJson({ ok: false, error: '当前模式不允许读取该会话' }, 403);
      return;
    }
    if (!v2ToolEnabled('getForwardMsg')) {
      sendJson({ ok: false, error: '工具未启用：qq_get_forward_msg' }, 403);
      return;
    }
    // 安全边界：只允许读取本会话确实收到过的 forward id，防止 AI 任意探测/跨会话读取
    const st = getSocialV2State(key);
    const seenInRecent = (st?.recentMessages || []).some((m) => Array.isArray(m?.forwardIds) && m.forwardIds.includes(id));
    const seenInUnread = (st?.unread || []).some((m) => Array.isArray(m?.forwardIds) && m.forwardIds.includes(id));
    const seenInMemory = seenForwardIds.get(key)?.has(id) === true;
    if (!seenInRecent && !seenInUnread && !seenInMemory) {
      sendJson({ ok: false, error: '该转发消息 id 不在当前会话可见范围内，拒绝读取' }, 404);
      return;
    }
    try {
      const data = await bot.raw('get_forward_msg', { id });
      const formatted = formatForwardResponse(data);
      const remember = (fid) => {
        if (!fid) return;
        let set = seenForwardIds.get(key);
        if (!set) {
          set = new Set();
          seenForwardIds.set(key, set);
        }
        set.add(fid);
        if (set.size > 1000) {
          for (const old of set) {
            set.delete(old);
            if (set.size <= 1000) break;
          }
        }
      };
      // 把本层出现的嵌套 forward id 登记为“本会话已见过”，AI 后续可直接再次读取。
      for (const fid of formatted.nestedForwardIds ?? (formatted.messages || []).flatMap(m => m.nestedForwardIds || [])) remember(fid);
      // 抓取嵌套转发的前几条作为预览，让 AI 不需要二次调用也能先看到内容。
      const nestedPreviews = [];
      const nestedIds = [];
      const seenNested = new Set();
      // 成功读取的嵌套预览消息，媒体同样登记到本会话（见下方 rememberForwardMedia）。
      const nestedMessages = [];
      for (const m of formatted.messages || []) {
        for (const fid of m.nestedForwardIds || []) {
          if (!seenNested.has(fid) && nestedIds.length < 5) {
            seenNested.add(fid);
            nestedIds.push(fid);
          }
        }
      }
      for (const fid of nestedIds) {
        try {
          const ndata = await bot.raw('get_forward_msg', { id: fid });
          const nfmt = formatForwardResponse(ndata, { maxMessages: 3, maxCharsPerMessage: 120 });
          for (const fid of nfmt.nestedForwardIds ?? (nfmt.messages || []).flatMap(m => m.nestedForwardIds || [])) remember(fid);
          nestedMessages.push(...(nfmt.messages || []));
          nestedPreviews.push({ id: fid, ...nfmt });
        } catch (error) {
          log(`嵌套转发预览失败 ${key} ${fid}:`, error?.message ?? error);
          nestedPreviews.push({ id: fid, error: '嵌套转发读取失败' });
        }
      }
      // 把本层以及成功读取的嵌套预览里出现的媒体登记为「本会话确实见过」，供 qq_get_forward_msg 取图。
      // 与 seenForwardIds 是同一套思路：只允许取回本会话见过的转发内容。读取失败的嵌套不登记。
      rememberForwardMedia(key, [...(formatted.messages || []), ...nestedMessages]);
      sendJson({ ok: true, key, id, ...formatted, nestedPreviews });
    } catch (error) {
      log(`合并转发查询失败 ${key} ${id}: ${error?.message ?? error}`);
      sendJson({ ok: false, error: `合并转发查询失败：${error?.message ?? error}` }, 500);
    }
  });

  on('POST', '/api/socialV2/forward-media', async ({ req, url, readBody, sendJson }) => {
    const body = await readBody();
    const key = String(body.key ?? '').trim();
    const requestedMedia = Array.isArray(body.media) ? body.media : [];
    if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
    if (!authorizeGroup(req, key, 'getForwardMsg', sendJson)) return;
    if (deps.currentMode !== 'reserved2') { sendJson({ ok: false, error: '转发媒体读取仅 reserved2 模式可用' }, 403); return; }
    if (body.media != null && !Array.isArray(body.media)) { sendJson({ ok: false, error: 'media 必须是数组' }, 400); return; }
    if (requestedMedia.length > MAX_MEDIA_COUNT) { sendJson({ ok: false, error: `media 数量超限（最多 ${MAX_MEDIA_COUNT} 项）` }, 400); return; }
    // ── 只允许取回「本会话确实见过的」转发媒体 ────────────────────────────
    //
    // 原来这里直接把请求体的 media 交给 fetchMediaData()，而它会按 item.url /
    // item.file 真的去下载。于是模型（或被注入的群友文本）可以**凭空编一个 URL**
    // 让桥接去抓 —— 转发媒体的读取本该只覆盖"这条转发里确实有的图"，
    // 而不是"调用方说它有什么"。
    //
    // 与 qq_get_forward_msg 的 seenForwardIds 校验是同一套边界：那个校验保证
    // "只能读本会话见过的 forward id"，这个保证"只能取本会话见过的媒体"。
    // 登记发生在 qq_get_forward_msg 成功返回时（rememberForwardMedia）。
    const refs = forwardMediaRefs.get(canonicalV2Key(key));
    const media = [];
    for (const requested of requestedMedia) {
      const ref = forwardMediaKey(requested);
      const record = ref && refs?.get(ref);
      if (!record || record.until <= Date.now()) {
        sendJson({ ok: false, error: '媒体不在当前会话已读取的转发节点中' }, 403);
        return;
      }
      media.push({ ...record.media });
    }
    if (!media.length) { sendJson({ ok: true, key, media: [], images: [] }); return; }
    try {
      const images = await fetchMediaData(media);
      sendJson({ ok: true, key, media, images });
    } catch (error) {
      log(`转发媒体读取失败 ${key}:`, error?.message ?? error);
      sendJson({ ok: false, error: `转发媒体读取失败：${error?.message ?? error}` }, 500);
    }
  });
}
