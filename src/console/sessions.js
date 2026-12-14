export function registerSessionsRoutes(on, deps) {
  const {
    readJsonSafe, path, STATE_DIR, GUEST_SLOT_SUFFIX, sessionTitleCache, lastActivityAtOf, collectors,
    deliveryCursors, cfg, baseKeyOfConv, pending
  } = deps;
  // ── 会话查看 ──────────────────────────────────────────────────────────

  on('GET', '/api/sessions', ({ sendJson }) => {
    // 槽位一眼分清：同一个群有「管理员槽」（群号本身）和「群友槽」（群号.guest），
    // 只给 key 的话两边都长一样，看不出哪个跑的是哪份人格。
    let injected = {};
    try { injected = readJsonSafe(path.join(STATE_DIR, 'role-injected.json'), {}) || {}; } catch {}
    const list = [];
    for (const [key, sessionId] of Object.entries(deps.state.sessions)) {
      const isPrivate = key.startsWith('private:');
      const slot = key.endsWith(GUEST_SLOT_SUFFIX) ? 'guest'
        : isPrivate ? 'private' : 'owner';
      // 【单槽 2026-10-29】群里只有一个槽，标签不再分管理员/群友。
      const slotLabel = slot === 'guest' ? '群友槽'
        : slot === 'owner' ? '群聊' : '私聊';
      // 控制台要一眼分清「这是谁 / 多久没动静 / 现在忙不忙」：
      // 三样全部复用已有缓存与回合状态，这里绝不发起 QQ 或 DSH 的网络调用。
      // busy 复刻 collectors.has() 这个「会话是否繁忙」的唯一口径；DSH 没就绪给 null（未知）。
      const label = sessionTitleCache.get(sessionId) || '';
      const lastActivityAt = lastActivityAtOf(key);
      const busy = deps.dshReady
        ? (collectors.has(sessionId) || Boolean(deliveryCursors.get(sessionId)?.inflightTurn))
        : null;
      list.push({
        key,
        sessionId,
        owner: key === `private:${String(cfg.ownerQQ ?? '')}`,
        baseKey: baseKeyOfConv(key),
        slot,
        slotLabel,
        role: typeof injected[key] === 'string' ? injected[key] : '',
        label,
        lastActivityAt,
        busy
      });
    }
    sendJson({ sessions: list });
  });
  // ── 挂起审批 / 提问 ───────────────────────────────────────────────────

  on('GET', '/api/pending', ({ sendJson }) => {
    const list = [];
    for (const [key, p] of pending.entries()) {
      list.push({
        key,
        kind: p.kind,
        sessionId: p.sessionId,
        // 控制台要显示「等了多少分钟」；老条目没有这个字段时补当前时刻，不丢行。
        createdAt: Number.isFinite(Number(p.createdAt)) ? Number(p.createdAt) : Date.now(),
        ...(p.kind === 'approval' ? { toolName: p.toolName, reason: p.reason, approvalId: p.approvalId } : {}),
        ...(p.kind === 'question' ? { questions: p.questions } : {})
      });
    }
    sendJson({ pending: list });
  });
}
