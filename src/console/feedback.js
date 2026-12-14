export function registerFeedbackRoutes(on, deps) {
  const {
    readToolLog, fs, TOOL_LOG_FILE, log, readFeedbackEntries, atomicWriteJson, FEEDBACK_FILE,
    agentTokenOk, v2SessionAllowed, v2ToolEnabled, feedbackTimes, cfg, truncateText, appendFeedbackEntry,
    appendActivity
  } = deps;
  // ── 工具调用日志 ─────────────────────────────────────────────────────

  on('GET', '/api/socialV2/tool-log', ({ url, sendJson }) => {
    const limit = Math.min(500, Math.max(1, Number(url.searchParams.get('limit')) || 200));
    sendJson({ ok: true, entries: readToolLog(limit) });
  });

  on('POST', '/api/socialV2/tool-log/clear', ({ req, sendJson }) => {
    if (req.headers['x-agent-token']) { sendJson({ ok: false, error: '该接口仅控制台可用' }, 403); return; }
    try { fs.writeFileSync(TOOL_LOG_FILE, '', 'utf8'); } catch {}
    log('控制台：工具调用日志已清空');
    sendJson({ ok: true });
  });
  // ── 反馈 / 自己消息 / 消息详情 / 活跃成员 ────────────────────────────

  on('GET', '/api/socialV2/feedback', ({ sendJson }) => {
    sendJson({ ok: true, entries: readFeedbackEntries() });
  });

  on('POST', '/api/socialV2/feedback-clear', ({ req, sendJson }) => {
    if (req.headers['x-agent-token']) { sendJson({ ok: false, error: '该接口仅控制台可用' }, 403); return; }
    atomicWriteJson(FEEDBACK_FILE, []);
    log('控制台：清空 AI 反馈');
    sendJson({ ok: true });
  });

  on('POST', '/api/socialV2/feedback', async ({ req, readBody, sendJson }) => {
    const body = await readBody();
    const key = String(body.key ?? '').trim();
    const level = body.level === 'warning' || body.level === 'error' ? body.level : 'info';
    const rawMessage = String(body.message ?? '').trim();
    if (!key || !rawMessage) { sendJson({ ok: false, error: 'key 和 message 不能为空' }, 400); return; }
    if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
    if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
    if (req.headers['x-agent-token'] && !v2ToolEnabled('feedback')) { sendJson({ ok: false, error: '工具未启用：qq_report_feedback' }, 403); return; }
    // 反馈限频：防止持有会话 token 的调用方刷磁盘/日志。
    const fNow = Date.now();
    const fTimes = feedbackTimes.get(key) || [];
    const fRecentMinute = fTimes.filter((t) => fNow - t < 60000).length;
    const fRecentHour = fTimes.filter((t) => fNow - t < 3600000).length;
    if (fRecentMinute >= 5 || fRecentHour >= 20) {
      sendJson({ ok: false, error: '反馈过于频繁，请稍后再试' }, 429);
      return;
    }
    fTimes.push(fNow);
    feedbackTimes.set(key, fTimes.slice(-100));
    const maxLength = Math.max(1, Number(cfg.socialV2?.feedback?.maxLength) || 500);
    const message = truncateText(rawMessage, maxLength);
    appendFeedbackEntry({ id: Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8), key, level, message, time: new Date().toISOString() });
    log(`[reserved2] AI 反馈 (${key}) [${level}]: ${message.slice(0, 80)}`);
    appendActivity(`${key} [reserved2] AI 反馈 [${level}]：${message.slice(0, 80)}`);
    if (cfg.socialV2?.feedback?.notifyOwnerOnError && level === 'error' && cfg.ownerQQ) {
      log(`[reserved2] 错误级反馈，可通知 owner ${cfg.ownerQQ}（当前仅记录日志）`);
    }
    sendJson({ ok: true, key, level, message });
  });
}
