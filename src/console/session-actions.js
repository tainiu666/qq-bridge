export function registerSessionActionRoutes(on, deps) {
  const {
    baseKeyOfConv, convScopeOf, slotKeyForScope, slotTitleOf, sessionTitleCache, withTimeout, api,
    DSH_CONTROL_TIMEOUT_MS, saveState, log, anySessionIdFor, resetConversation, groupState,
    resetChatWorkspace,
  } = deps;
  let workspaceResetInFlight = null;
  let pendingPersistence = null;
  const sessionResetsInFlight = new Set();

  on('POST', '/api/session/retitle', async ({ readBody, sendJson }) => {
    const body = await readBody();
    const key = String(body.key ?? '');
    const scope = ['owner', 'guest'].includes(String(body.scope)) ? String(body.scope) : null;
    if (!key) { sendJson({ ok: false, error: '缺少 key' }, 400); return; }
    const base = baseKeyOfConv(key);
    const sc = scope || convScopeOf(key, null);
    const slot = slotKeyForScope(base, sc);
    const sessionId = deps.state.sessions?.[slot] ?? null;
    if (!sessionId) { sendJson({ ok: false, error: '该槽没有会话', key, scope: sc }, 404); return; }
    const title = slotTitleOf(key, sc === 'owner', sc);
    sessionTitleCache.delete(sessionId);
    try {
      await withTimeout(api.sessions.rename({ sessionId, title }), DSH_CONTROL_TIMEOUT_MS, 'session.rename');
      if (deps.state.sessions?.[slot] === sessionId) {
        sessionTitleCache.set(sessionId, title);
      }
      saveState();
      log('[标题] 手动改名 ' + slotKeyForScope(base, sc) + ' → 「' + title + '」');
      sendJson({ ok: true, key, scope: sc, sessionId, title });
    } catch (error) {
      sendJson({ ok: false, error: String(error?.message ?? error).slice(0, 200), key, scope: sc, sessionId, title }, 500);
    }
    return;
  });

  on('POST', '/api/session/reset', async ({ readBody, sendJson }) => {
    const body = await readBody();
    const key = String(body.key ?? '');
    if (!key || !anySessionIdFor(key)) { sendJson({ ok: false, error: '会话不存在' }, 404); return; }
    const resetKey = baseKeyOfConv(key) || key;
    if (workspaceResetInFlight) {
      sendJson({ ok: false, busy: true, code: 'busy', error: '工作区正在清空，等它完成再试' }, 409);
      return;
    }
    if (sessionResetsInFlight.has(resetKey)) {
      sendJson({ ok: false, busy: true, code: 'busy', error: '该会话正在重置，等它完成再试' }, 409);
      return;
    }
    sessionResetsInFlight.add(resetKey);
    try {
      const oldSessionId = deps.state.sessions[key] ?? anySessionIdFor(key);
      await resetConversation(key, oldSessionId);
      log(`控制台：已清除会话上下文 ${key}（旧会话 ${oldSessionId} 已停止并归档）`);
      sendJson({ ok: true, key, archived: oldSessionId });
    } finally {
      sessionResetsInFlight.delete(resetKey);
    }
    return;
  });

  on('POST', '/api/workspace/reset', async ({ sendJson }) => {
    if (!groupState.writable) { sendJson({ ok: false, error: '二代状态文件无法读取，请先备份并修复' }, 409); return; }
    // 防重复清空：上一次还没结束时再点，直接 409 —— 并发两套「停 → 归档 → 清本地」
    // 只会让两个流程互相看到半截状态（一个刚删映射，另一个还在按旧列表归档）。
    if (workspaceResetInFlight) {
      sendJson({ ok: false, busy: true, code: 'busy', error: '上一次清空工作区还没结束，等它完成再试' }, 409);
      return;
    }
    if (sessionResetsInFlight.size > 0) {
      sendJson({ ok: false, busy: true, code: 'busy', error: '有会话正在重置，等它完成再试' }, 409);
      return;
    }
    if (pendingPersistence) {
      if (!deps.persistWorkspaceState()) {
        sendJson(pendingPersistence, 500);
        return;
      }
      const { archivedCount, stoppedCount } = pendingPersistence;
      pendingPersistence = null;
      sendJson({ ok: true, persisted: true, retriedSave: true, archivedCount, stoppedCount });
      return;
    }
    const task = resetChatWorkspace();
    workspaceResetInFlight = task;
    let result;
    try {
      result = await task;
    } finally {
      workspaceResetInFlight = null;
    }
    if (!result.ok) {
      // 远端已完成、本地状态已清空时，重试只能保存当前内存，避免归档新会话。
      if (result.code === 'local_save_failed') pendingPersistence = result;
      log('控制台：清空工作区未完成 —— ' + result.error);
      sendJson({
        ok: false,
        code: result.code,
        error: result.error,
        archivedCount: result.archivedCount ?? 0,
        stoppedCount: result.stoppedCount ?? 0,
        failures: result.failures ?? []
      }, result.code === 'list_failed' || result.code === 'list_invalid' ? 502 : 500);
      return;
    }
    log(`控制台：已清空 QQ 聊天工作区（停止 ${result.stoppedCount} 个、归档 ${result.archivedCount} 个会话，映射与活动日志已清空）`);
    sendJson({ ok: true, archivedCount: result.archivedCount, stoppedCount: result.stoppedCount });
    return;
  });
}
