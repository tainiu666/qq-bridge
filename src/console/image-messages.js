import crypto from 'node:crypto';

export function registerImageMessageRoutes(on, deps) {
  const {
    agentTokenOk, v2SessionAllowed, v2ToolEnabled, path, ROOT, fs, mimeFromBuffer, normalizeConvKeyInput,
    modeAllowed, cfg, findMessageMedia, findMessageMediaLive, fetchMediaData, messageWasRecalled, log,
    isAgentCall, socialV2, fetchOneBotImage, os,
  } = deps;

  on('GET', '/api/socialV2/self-image', ({ req, url, sendJson }) => {
    const key = String(url.searchParams.get('key') ?? '').trim();
    if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
    if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
    if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
    if (req.headers['x-agent-token'] && !v2ToolEnabled('getSelfImage')) { sendJson({ ok: false, error: '工具未启用：qq_get_self_image' }, 403); return; }
    const selfPath = path.join(ROOT, 'assets', 'deepseek娘.png');
    try {
      if (!fs.existsSync(selfPath)) { sendJson({ ok: false, error: '未找到 AI 形象图片 assets/deepseek娘.png' }, 404); return; }
      const buf = fs.readFileSync(selfPath);
      const mimeType = mimeFromBuffer(buf) || 'image/png';
      sendJson({ ok: true, key, image: { mimeType, data: buf.toString('base64') } });
    } catch (error) {
      sendJson({ ok: false, error: `读取 AI 形象图片失败：${error?.message ?? error}` }, 500);
    }
    return;
  });

  on('GET', '/api/images/message', async ({ req, url, sendJson }) => {
    const key = String(url.searchParams.get('key') ?? '').trim();
    const messageId = String(url.searchParams.get('messageId') ?? '').trim();
    const agentToken = String(req.headers['x-agent-token'] ?? '').trim();
    const keyMatch = /^(group|private):(\d+)$/.exec(normalizeConvKeyInput(key));
    if (!keyMatch) { sendJson({ ok: false, error: 'key 格式应为 group:群号 或 private:QQ号' }, 400); return; }
    if (!messageId) { sendJson({ ok: false, error: 'messageId 不能为空' }, 400); return; }
    if (deps.currentMode === 'reserved2' && !agentToken) {
      sendJson({ ok: false, error: 'reserved2 模式读取图片必须携带 agent token' }, 403);
      return;
    }
    if (deps.currentMode === 'chat' || deps.currentMode === 'reserved') {
      sendJson({ ok: false, error: '一代 chat/reserved 模式图片已自动内联，按需图片工具仅 reserved2 模式可用' }, 403);
      return;
    }
    if (agentToken && !agentTokenOk(key, agentToken)) {
      sendJson({ ok: false, error: 'agent token 无效' }, 403);
      return;
    }
    const kind = keyMatch[1];
    const id = Number(keyMatch[2]);
    if (!Number.isFinite(id) || id <= 0 || !modeAllowed(key, kind, id, cfg, deps.currentMode)) {
      sendJson({ ok: false, error: '当前模式不允许读取该会话' }, 403);
      return;
    }
    if (agentToken && !v2ToolEnabled('getImages')) {
      sendJson({ ok: false, error: '工具未启用：qq_get_message_images' }, 403);
      return;
    }
    if (!agentToken && deps.currentMode === 'closed-agent' && !v2ToolEnabled('getImages')) {
      sendJson({ ok: false, error: '工具未启用：qq_get_message_images' }, 403);
      return;
    }
    let media = findMessageMedia(key, messageId);
    if (!media.length) {
      // 本地缓冲里没有（引用的是很老的消息 / 桥接重启后已裁掉）→ 现去网关取一次
      media = await findMessageMediaLive(key, messageId);
    }
    if (!media.length) {
      sendJson({ ok: true, messageId, media: [], images: [], note: '这条消息在网关里也取不到图片（可能已撤回/过期，或本身只是文字/卡片）' });
      return;
    }
    try {
      const images = await fetchMediaData(media);
      if (messageWasRecalled(key, messageId)) {
        sendJson({ ok: true, messageId, media: [], images: [], note: '这条消息已撤回' });
        return;
      }
      sendJson({ ok: true, messageId, media, images });
    } catch (error) {
      log(`图片查询失败 ${key} ${messageId}: ${error?.message ?? error}`);
      sendJson({ ok: false, error: `图片查询失败：${error?.message ?? error}` }, 500);
    }
    return;
  });

  on('POST', '/api/images/save-message', async ({ req, readBody, sendJson }) => {
    const body = await readBody();
    const key = String(body.key ?? '').trim();
    const messageId = String(body.messageId ?? '').trim();
    const agentToken = String(req.headers['x-agent-token'] ?? body.token ?? '').trim();
    const keyMatch = /^(group|private):(\d+)$/.exec(normalizeConvKeyInput(key));
    if (!keyMatch) { sendJson({ ok: false, error: 'key 格式应为 group:群号 或 private:QQ号' }, 400); return; }
    if (!messageId) { sendJson({ ok: false, error: 'messageId 不能为空' }, 400); return; }
    if (deps.currentMode === 'reserved2' && !agentToken) { sendJson({ ok: false, error: 'reserved2 模式必须携带 agent token' }, 403); return; }
    if (agentToken && !agentTokenOk(key, agentToken)) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
    const kind = keyMatch[1];
    const id = Number(keyMatch[2]);
    if (!Number.isFinite(id) || id <= 0 || !modeAllowed(key, kind, id, cfg, deps.currentMode)) {
      sendJson({ ok: false, error: '当前模式不允许读取该会话' }, 403);
      return;
    }
    try {
      let media = findMessageMedia(key, messageId);
      if (!Array.isArray(media) || media.length === 0) media = await findMessageMediaLive(key, messageId);
      if (!Array.isArray(media) || media.length === 0) { sendJson({ ok: false, error: '这条消息里没有图片/表情（网关也取不到，可能已撤回/过期）' }, 404); return; }
      // 优先拿原始图：fetchMediaData 给的是「给模型看」的归一化结果（动图会变成抽帧拼图），
      // 拿去当图生图参考会把整张网格画进去。所以先试 fetchOneBotImage 的原图，失败再退回归一化数据。
      let buffer = null;
      let mimeType = '';
      const still = media.find((m) => m && m.kind !== 'video' && m.kind !== 'face');
      if (still) {
        try {
          const raw = await fetchOneBotImage(still);
          if (raw?.buffer?.length) { buffer = raw.buffer; mimeType = String(raw.mimeType || ''); }
        } catch (error) {
          log(`[参考图] 原图获取失败，退回归一化数据: ${error?.message ?? error}`);
        }
      }
      if (!buffer) {
        const pics = await fetchMediaData(media);
        const hit = pics.find((m) => m && m.data && m.kind !== 'video');
        if (hit?.data) { buffer = Buffer.from(String(hit.data), 'base64'); mimeType = String(hit.mimeType || ''); }
      }
      if (!buffer?.length) { sendJson({ ok: false, error: '图片取不到（可能已过期或只有表情包）' }, 404); return; }
      const ext = /jpe?g/i.test(mimeType) ? 'jpg' : (/webp/i.test(mimeType) ? 'webp' : (/gif/i.test(mimeType) ? 'gif' : 'png'));
      const dir = path.join(os.tmpdir(), 'qq-ref-images');
      fs.mkdirSync(dir, { recursive: true });
      // 【2026-11-11 修·P2】原来文件名只带毫秒时间戳：同毫秒两次保存会互相覆盖，
      // 而且从不清理 —— 私密参考图会长期留在临时目录里。加随机后缀 + 只留最近 30 个。
      const file = path.join(dir, `ref-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.${ext}`);
      fs.writeFileSync(file, buffer);
      try {
        const olds = fs.readdirSync(dir).filter((n) => /^ref-/.test(n))
          .map((n) => ({ n, t: fs.statSync(path.join(dir, n)).mtimeMs }))
          .sort((a, b) => b.t - a.t);
        for (const o of olds.slice(30)) { try { fs.unlinkSync(path.join(dir, o.n)); } catch {} }
      } catch {}
      log(`[参考图] 已保存 ${key}#${messageId} → ${file}（${Math.round(buffer.length / 1024)}KB）`);
      sendJson({ ok: true, path: file, mimeType: mimeType || 'image/png', bytes: buffer.length });
    } catch (error) {
      log(`[参考图] 保存失败 ${key}#${messageId}: ${error?.message ?? error}`);
      sendJson({ ok: false, error: `保存参考图失败：${error?.message ?? error}` }, 500);
    }
    return;
  });
}
