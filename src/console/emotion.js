export function registerEmotionRoutes(on, deps) {
  const {
    emotionCfgOf, cfg, emotionGroupKeys, snapshotOf, toneProfile, emotionReplay, canonicalV2Key,
    listRelationLedger, redactSensitiveText, v2SessionAllowed, setMoodState, saveEmotionStore, log,
    appendActivity, removeRelation, setRelationValues
  } = deps;

  on('GET', '/api/socialV2/moods', ({ sendJson }) => {
    const eCfg = emotionCfgOf(cfg);
    const now = Date.now();
    if (!eCfg.enabled) { sendJson({ ok: true, enabled: false, at: now, groups: [] }); return; }
    const groups = emotionGroupKeys().map((key) => {
      const snapshot = snapshotOf(deps.emotionStore, key, eCfg, now);
      const tone = toneProfile(snapshot, eCfg, { group: true });
      const entries = emotionReplay.list(key);
      const event = entries.find((entry) => entry.kind === 'incoming' && entry.events.length > 0);
      return {
        key, mood: snapshot.mood, valence: snapshot.valence,
        label: tone.label, mode: tone.mode, band: tone.band, lastMessageAt: snapshot.lastMessageAt,
        replayAvailable: entries.length > 0,
        recent: event ? {
          at: event.at, labels: event.events.map((item) => item.label),
          delta: Number((event.after.valence - event.before.valence).toFixed(2))
        } : null
      };
    });
    groups.sort((a, b) => b.lastMessageAt - a.lastMessageAt || a.key.localeCompare(b.key));
    sendJson({ ok: true, enabled: true, at: now, groups });
  });

  on('GET', '/api/socialV2/relations', ({ url, sendJson }) => {
    const rawKey = url.searchParams.get('key');
    const groups = emotionGroupKeys().sort((a, b) =>
      (deps.emotionStore.convs[b]?.lastMessageAt ?? 0) - (deps.emotionStore.convs[a]?.lastMessageAt ?? 0) || a.localeCompare(b));
    const key = rawKey ? canonicalV2Key(rawKey) : groups[0];
    if (rawKey && !groups.includes(key)) {
      sendJson({ ok: false, error: '请选择允许的群聊会话' }, 400); return;
    }
    const eCfg = emotionCfgOf(cfg);
    const at = Date.now();
    const members = key ? listRelationLedger(deps.emotionStore, key, eCfg, at).map((row) => ({
      ...row, name: redactSensitiveText(row.name), isOwner: row.userId === String(cfg.ownerQQ ?? '')
    })) : [];
    sendJson({ ok: true, at, groups, key: key ?? null, enabled: eCfg.enabled,
      dailyGainCap: eCfg.dailyGainCap, strongThreshold: eCfg.grudge.strongThreshold, members });
  });

  on('POST', '/api/socialV2/mood', async ({ readBody, sendJson }) => {
    const body = await readBody();
    const key = canonicalV2Key(body?.key);
    if (!key?.startsWith('group:') || !v2SessionAllowed(key)) { sendJson({ ok: false, error: '请选择允许的群聊会话' }, 400); return; }
    const eCfg = emotionCfgOf(cfg);
    const patch = body?.mood && typeof body.mood === 'object' ? body.mood : {};
    const reset = body?.reset === true;
    const result = setMoodState(deps.emotionStore, key, patch, { cfg: eCfg, nowMs: Date.now(), reset });
    saveEmotionStore();
    log(`[情绪] 控制台手动设定 ${key}：${reset ? '回到基准心情' : (result.changedKeys?.join('、') || '无变化')}`);
    appendActivity(`${key} 控制台手动设定心情`);
    sendJson({
      ok: true, key, reset, changedKeys: result.changedKeys ?? [],
      before: { mood: result.before.mood, valence: result.before.valence, label: result.before.label },
      after: { mood: result.after.mood, valence: result.after.valence, label: result.after.label }
    });
  });

  on('POST', '/api/socialV2/relation', async ({ readBody, sendJson }) => {
    const body = await readBody();
    const key = canonicalV2Key(body?.key);
    if (!key?.startsWith('group:') || !v2SessionAllowed(key)) { sendJson({ ok: false, error: '请选择允许的群聊会话' }, 400); return; }
    const userId = String(body?.userId ?? '').trim();
    if (!/^\d{4,12}$/.test(userId)) { sendJson({ ok: false, error: 'QQ 号不合法' }, 400); return; }
    const eCfg = emotionCfgOf(cfg);
    if (body?.action === 'remove') {
      const removed = removeRelation(deps.emotionStore, key, userId);
      saveEmotionStore();
      log(`[情绪] 控制台删除关系 ${key} ${userId}`);
      appendActivity(`${key} 控制台删除关系 ${userId}`);
      sendJson({ ok: true, removed: removed.removed, userId }, removed.removed ? 200 : 404);
      return;
    }
    const result = setRelationValues(deps.emotionStore, key, userId,
      { name: body?.name, affinity: body?.affinity, grudge: body?.grudge }, { cfg: eCfg, nowMs: Date.now() });
    saveEmotionStore();
    log(`[情绪] 控制台改写关系 ${key} ${result.name ?? userId}：好感 ${result.after.affinity} 记仇 ${result.after.grudge}`);
    appendActivity(`${key} 控制台改写关系 ${result.name ?? userId}`);
    sendJson({ ok: true, key, userId, name: result.name, before: result.before, after: result.after });
  });

  on('GET', '/api/socialV2/emotion-replay', ({ url, sendJson }) => {
    const rawKey = url.searchParams.get('key');
    const key = canonicalV2Key(rawKey);
    const keys = emotionReplay.keys().filter((entry) => v2SessionAllowed(entry));
    if (!rawKey) { sendJson({ ok: true, keys }); return; }
    if (!key?.startsWith('group:') || !v2SessionAllowed(key)) {
      sendJson({ ok: false, error: '请选择允许的群聊会话' }, 400); return;
    }
    const rawId = url.searchParams.get('eventId');
    if (rawId === null) { sendJson({ ok: true, keys, entries: emotionReplay.list(key) }); return; }
    const rawGain = url.searchParams.get('gain');
    const gain = rawGain === null ? null : Number(rawGain);
    if (!/^[1-9]\d*$/.test(rawId) || !Number.isSafeInteger(Number(rawId))
        || (gain !== null && (!rawGain.trim() || !Number.isFinite(gain) || gain < 0.2 || gain > 3))) {
      sendJson({ ok: false, error: '回放记录或情绪灵敏度不合法' }, 400); return;
    }
    const replayCfg = emotionCfgOf(cfg);
    if (gain !== null) replayCfg.gain = gain;
    const comparison = emotionReplay.replay(key, Number(rawId), replayCfg, { legacyWindow: url.searchParams.get('window') === 'recent-eight' });
    sendJson(comparison ? { ok: true, ...comparison } : { ok: false, error: '该记录已过期或没有回放快照' }, comparison ? 200 : 404);
  });
}
