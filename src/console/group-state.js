export function registerGroupStateRoutes(on, deps) {
  const {
    authorizeGroup, groupState, persistConfigSettings, atomicWriteJson, SOCIAL_V2_FILE, log, socialV2,
    retireSessionOne, slotKeyForScope, cfg, getSocialV2State, computeWakeSafetyV2, unreadCountV2,
    saveSocialV2State, clearGroupSessions
  } = deps;

  on('POST', '/api/socialV2/reset', ({ sendJson }) => {
    if (!groupState.writable) { sendJson({ ok: false, error: '二代状态文件无法读取，请先备份并修复' }, 409); return; }
    if (!deps.stateWritable) { sendJson({ ok: false, error: '会话文件无法读取，未重置二代状态' }, 409); return; }
    let previousSettings;
    const settingsSaved = persistConfigSettings(file => {
      if (Array.isArray(file.socialV2)) throw new Error('二代配置格式错误');
      previousSettings = file.socialV2;
      if (previousSettings != null && typeof previousSettings !== 'object') throw new Error('二代配置格式错误');
      file.socialV2 = { ...previousSettings, paused: false, wakeConfigs: {} };
    }, '重置二代状态');
    if (!settingsSaved) {
      sendJson({ ok: false, error: '配置写入失败，未重置二代状态' }, 500, { safeError: true });
      return;
    }
    try {
      atomicWriteJson(SOCIAL_V2_FILE, { conversations: {}, paused: false });
    } catch (error) {
      log('重置二代状态：写空状态文件失败:', error?.message ?? error);
      const restored = persistConfigSettings(file => { file.socialV2 = previousSettings; }, '撤销二代状态重置');
      if (!restored) socialV2.activityPersisted = false;
      sendJson({ ok: false, error: restored ? '状态写入失败，未清空会话' : '状态写入失败，未清空会话。配置回滚失败，请核对暂停和唤醒配置。' }, 500, { safeError: true });
      return;
    }
    clearGroupSessions();
    socialV2.paused = false;
    groupState.resetCheckpoint?.();
    socialV2.activityPersisted = true;
    cfg.socialV2 = { ...cfg.socialV2, paused: false, wakeConfigs: {} };
    log('控制台：二代 AI 状态已重置（会话、定时器、唤醒配置已清空，工具日志保留）');
    sendJson({ ok: true });
  });

  on('GET', '/api/socialV2/state', ({ req, url, sendJson }) => {
    const key = String(url.searchParams.get('key') ?? '').trim();
    if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
    if (!authorizeGroup(req, key, 'socialState', sendJson)) return;
    const st = getSocialV2State(key);
    sendJson({
      ok: true,
      key,
      wakeConfig: st.wakeConfig,
      wakeSafety: computeWakeSafetyV2(st.wakeConfig),
      unreadCount: unreadCountV2(st),
      recentCount: st.recentMessages.length,
      lastWakeReason: st.lastWakeReason,
      lastAiReplyAt: st.lastAiReplyAt
    });
  });

  on('GET', '/api/socialV2/states', ({ sendJson }) => {
    const list = [];
    for (const [key, st] of socialV2.conversations) {
      list.push({
        key,
        wakeConfig: st.wakeConfig,
        unreadCount: unreadCountV2(st),
        recentCount: st.recentMessages.length,
        contextReplies: (st.replyTasks ?? []).reduce((counts, task) => {
          counts[task.status] = (counts[task.status] || 0) + 1;
          return counts;
        }, {}),
        lastWakeReason: st.lastWakeReason,
        lastAiReplyAt: st.lastAiReplyAt,
        noActionCount: st.wakeConfig.noActionCount || 0
      });
    }
    sendJson({ ok: true, conversations: list });
  });

  on('POST', '/api/socialV2/retire-slot', async ({ readBody, sendJson }) => {
    // 精准退役某一个槽的 DSH 会话（不碰另一槽、不碰记忆/唤醒配置/态度）。
    // 用于「这个槽的上下文被污染了，让她带干净上下文重开」：退役后下一次唤醒会新建会话，
    // bootstrapSent 一并复位，所以新会话还能拿到一次引导提示词。
    const body = await readBody();
    const key = String(body.key ?? '').trim();
    const scope = String(body.scope ?? 'owner').trim() === 'guest' ? 'guest' : 'owner';
    if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
    const slot = slotKeyForScope(key, scope);
    const stSlot = getSocialV2State(key);
    // resetBootstrap：即使这个槽现在没有会话，也把「首次引导已发过」的标记复位，
    // 让重开出来的新会话还能拿到一次 bootstrap 引导。
    if (body.resetBootstrap === true) { stSlot.bootstrapSent = false; saveSocialV2State(); }
    const before = deps.state.sessions[slot] ?? null;
    if (!before) { sendJson({ ok: true, retired: null, scope, slot, bootstrapSent: stSlot.bootstrapSent, note: '该槽当前没有会话映射' }); return; }
    retireSessionOne(slot);
    log(`控制台：退役 ${scope} 槽会话 ${slot} -> ${before}`);
    sendJson({ ok: true, retired: before, scope, slot, bootstrapSent: getSocialV2State(key).bootstrapSent });
  });
}
