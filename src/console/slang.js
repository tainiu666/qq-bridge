export function registerSlangRoutes(on, deps) {
  const {
    cfg, normalizeSlangScope, createSlangEntry, SLANG_STATUS, saveSlangStore, log, slangWindows,
    slangExtractionCooldowns, slangSubmitTimes, slangResearchingIds, queueSlangTask, runSlangExtraction,
    runSlangResearch, path, ROOT, readConfigObject, atomicWriteJson, invalidateSlangLearnerSession,
    agentTokenOk, v2SessionAllowed, v2ToolEnabled, confirmedSlangListV2, buildSlangContext,
    redactKnownTokensOnly, allowSlangSubmit, canonicalV2Key, publicSlangEntry, mergeEvidence,
    appendActivity
  } = deps;
  // ── 黑话库管理 ──────────────────────────────────────────────────────

  on('GET', '/api/slang', ({ url, sendJson }) => {
    const status = url.searchParams.get('status') || '';
    const list = status ? deps.slangEntries.filter((e) => e.status === status) : deps.slangEntries;
    sendJson({ entries: list, config: cfg.slang, writable: deps.slangStoreWritable });
  });

  on('POST', '/api/slang', async ({ readBody, sendJson }) => {
    const body = await readBody();
    const content = String(body.content ?? '').trim();
    if (!content) { sendJson({ ok: false, error: '黑话内容不能为空' }, 400); return; }
    if (deps.slangEntries.some((e) => e.content === content && normalizeSlangScope(e.scope) === 'global')) { sendJson({ ok: false, error: `黑话「${content}」已存在` }, 400); return; }
    const entry = createSlangEntry({
      content,
      meaning: String(body.meaning ?? '').trim(),
      usage: String(body.usage ?? '').trim(),
      example: String(body.example ?? '').trim(),
      risk: String(body.risk ?? '').trim(),
      sources: Array.isArray(body.sources) ? body.sources.map(String).filter(Boolean) : [],
      status: body.status === SLANG_STATUS.CANDIDATE ? SLANG_STATUS.CANDIDATE : SLANG_STATUS.CONFIRMED,
      source: 'manual',
      evidence: Array.isArray(body.evidence) ? body.evidence : []
    });
    deps.slangEntries.push(entry);
    await saveSlangStore();
    log(`控制台：新增黑话「${content}」`);
    sendJson({ ok: true, entry });
  });

  on('POST', '/api/slang/clear', async ({ readBody, sendJson }) => {
    const body = await readBody();
    const status = String(body.status ?? '').trim();
    if (status && ![SLANG_STATUS.CANDIDATE, SLANG_STATUS.CONFIRMED, SLANG_STATUS.REJECTED].includes(status)) {
      sendJson({ ok: false, error: `无效的 status：${status}，仅支持 candidate/confirmed/rejected 或留空全部删除` }, 400);
      return;
    }
    let removedCount = 0;
    if (status) {
      removedCount = deps.slangEntries.filter((e) => e.status === status).length;
      deps.slangEntries = deps.slangEntries.filter((e) => e.status !== status);
    } else {
      removedCount = deps.slangEntries.length;
      deps.slangEntries = [];
      // 清空所有时同步清掉待提取窗口和冷却，避免“删了又回来”
      slangWindows.clear();
      slangExtractionCooldowns.clear();
      slangSubmitTimes.clear();
      slangResearchingIds.clear();
    }
    await saveSlangStore();
    log(`控制台：清空黑话 ${removedCount} 条${status ? `（${status}）` : ''}`);
    sendJson({ ok: true, removedCount });
  });

  on('POST', '/api/slang/batch-delete', async ({ readBody, sendJson }) => {
    const body = await readBody();
    const ids = Array.isArray(body.ids) ? body.ids.map(String).filter(Boolean) : [];
    const status = String(body.status ?? '').trim();
    if (ids.length) {
      const idSet = new Set(ids);
      const before = deps.slangEntries.length;
      deps.slangEntries = deps.slangEntries.filter((e) => !idSet.has(e.id));
      const removedCount = before - deps.slangEntries.length;
      if (!removedCount) { sendJson({ ok: false, error: '没有匹配到要删除的黑话' }, 404); return; }
      await saveSlangStore();
      log(`控制台：批量删除黑话 ${removedCount} 条`);
      sendJson({ ok: true, removedCount });
      return;
    }
    if (status && ![SLANG_STATUS.CANDIDATE, SLANG_STATUS.CONFIRMED, SLANG_STATUS.REJECTED].includes(status)) {
      sendJson({ ok: false, error: `无效的 status：${status}` }, 400);
      return;
    }
    if (!status) { sendJson({ ok: false, error: '请提供 ids 或 status' }, 400); return; }
    const removedCount = deps.slangEntries.filter((e) => e.status === status).length;
    deps.slangEntries = deps.slangEntries.filter((e) => e.status !== status);
    await saveSlangStore();
    log(`控制台：批量删除黑话 ${removedCount} 条（${status}）`);
    sendJson({ ok: true, removedCount });
  });

  on('POST', '/api/slang/batch-confirm', async ({ readBody, sendJson }) => {
    const body = await readBody();
    const ids = Array.isArray(body.ids) ? body.ids.map(String).filter(Boolean) : [];
    if (!ids.length) { sendJson({ ok: false, error: '请选择要确认的黑话' }, 400); return; }
    let confirmedCount = 0;
    let skippedCount = 0;
    const skipped = [];
    for (const id of ids) {
      const idx = deps.slangEntries.findIndex((e) => e.id === id);
      if (idx < 0) { skippedCount++; skipped.push({ id, reason: '不存在' }); continue; }
      const entry = deps.slangEntries[idx];
      if (entry.status !== SLANG_STATUS.CANDIDATE) { skippedCount++; skipped.push({ id, content: entry.content, reason: '不是候选' }); continue; }
      if (!entry.meaning || !String(entry.meaning).trim()) { skippedCount++; skipped.push({ id, content: entry.content, reason: '缺少含义' }); continue; }
      entry.status = SLANG_STATUS.CONFIRMED;
      entry.updatedAt = new Date().toISOString();
      confirmedCount++;
    }
    if (confirmedCount) await saveSlangStore();
    log(`控制台：批量确认黑话 ${confirmedCount} 条，跳过 ${skippedCount} 条`);
    sendJson({ ok: true, confirmedCount, skippedCount, skipped: skipped.slice(0, 20) });
  });

  on('POST', '/api/slang/batch-reject', async ({ readBody, sendJson }) => {
    const body = await readBody();
    const ids = Array.isArray(body.ids) ? body.ids.map(String).filter(Boolean) : [];
    if (!ids.length) { sendJson({ ok: false, error: '请选择要拒绝的黑话' }, 400); return; }
    let rejectedCount = 0;
    for (const id of ids) {
      const idx = deps.slangEntries.findIndex((e) => e.id === id);
      if (idx < 0) continue;
      const entry = deps.slangEntries[idx];
      if (entry.status === SLANG_STATUS.REJECTED) continue;
      entry.status = SLANG_STATUS.REJECTED;
      entry.updatedAt = new Date().toISOString();
      rejectedCount++;
    }
    if (rejectedCount) await saveSlangStore();
    log(`控制台：批量拒绝黑话 ${rejectedCount} 条`);
    sendJson({ ok: true, rejectedCount });
  });

  on('PATCH', /^\/api\/slang\/([^/]+)$/, async ({ readBody, sendJson, match }) => {
    const id = match[1];
    const idx = deps.slangEntries.findIndex((e) => e.id === id);
    if (idx < 0) { sendJson({ ok: false, error: '黑话不存在' }, 404); return; }
    const body = await readBody();
    const entry = { ...deps.slangEntries[idx] };
    if (body.content !== undefined) entry.content = String(body.content ?? '').trim();
    if (body.content !== undefined && deps.slangEntries.some((e) => e.id !== id && e.content === entry.content
        && normalizeSlangScope(e.scope) === normalizeSlangScope(entry.scope))) {
      sendJson({ ok: false, error: `黑话「${entry.content}」已存在` }, 400);
      return;
    }
    if (body.meaning !== undefined) entry.meaning = String(body.meaning ?? '').trim();
    if (body.usage !== undefined) entry.usage = String(body.usage ?? '').trim();
    if (body.example !== undefined) entry.example = String(body.example ?? '').trim();
    if (body.risk !== undefined) entry.risk = String(body.risk ?? '').trim();
    if (body.sources !== undefined) entry.sources = Array.isArray(body.sources) ? body.sources.map(String).filter(Boolean).slice(0, 10) : [];
    if (body.status !== undefined && [SLANG_STATUS.CANDIDATE, SLANG_STATUS.CONFIRMED, SLANG_STATUS.REJECTED].includes(body.status)) entry.status = body.status;
    if (!entry.content) { sendJson({ ok: false, error: '黑话内容不能为空' }, 400); return; }
    entry.updatedAt = new Date().toISOString();
    deps.slangEntries[idx] = entry;
    await saveSlangStore();
    log(`控制台：更新黑话「${entry.content}」`);
    sendJson({ ok: true, entry });
  });

  on('POST', /^\/api\/slang\/([^/]+)\/confirm$/, async ({ readBody, sendJson, match }) => {
    const id = match[1];
    const idx = deps.slangEntries.findIndex((e) => e.id === id);
    if (idx < 0) { sendJson({ ok: false, error: '黑话不存在' }, 404); return; }
    const body = await readBody();
    const entry = deps.slangEntries[idx];
    if (body.meaning !== undefined) entry.meaning = String(body.meaning ?? '').trim();
    if (body.usage !== undefined) entry.usage = String(body.usage ?? '').trim();
    if (body.example !== undefined) entry.example = String(body.example ?? '').trim();
    if (body.risk !== undefined) entry.risk = String(body.risk ?? '').trim();
    if (body.sources !== undefined) entry.sources = Array.isArray(body.sources) ? body.sources.map(String).filter(Boolean).slice(0, 10) : [];
    if (!entry.meaning) {
      sendJson({ ok: false, error: '请先填写含义再确认，否则不会注入 AI 上下文' }, 400);
      return;
    }
    entry.status = SLANG_STATUS.CONFIRMED;
    entry.updatedAt = new Date().toISOString();
    await saveSlangStore();
    log(`控制台：确认黑话「${entry.content}」`);
    sendJson({ ok: true, entry });
  });

  on('POST', /^\/api\/slang\/([^/]+)\/reject$/, async ({ sendJson, match }) => {
    const id = match[1];
    const idx = deps.slangEntries.findIndex((e) => e.id === id);
    if (idx < 0) { sendJson({ ok: false, error: '黑话不存在' }, 404); return; }
    const entry = deps.slangEntries[idx];
    entry.status = SLANG_STATUS.REJECTED;
    entry.updatedAt = new Date().toISOString();
    await saveSlangStore();
    log(`控制台：拒绝黑话「${entry.content}」`);
    sendJson({ ok: true, entry });
  });

  on('DELETE', /^\/api\/slang\/([^/]+)$/, async ({ sendJson, match }) => {
    const id = match[1];
    const idx = deps.slangEntries.findIndex((e) => e.id === id);
    if (idx < 0) { sendJson({ ok: false, error: '黑话不存在' }, 404); return; }
    const [removed] = deps.slangEntries.splice(idx, 1);
    await saveSlangStore();
    log(`控制台：删除黑话「${removed.content}」`);
    sendJson({ ok: true, removed });
  });

  on('POST', '/api/slang/extract', async ({ readBody, sendJson }) => {
    if (cfg.slang?.enabled === false) { sendJson({ ok: false, error: '黑话学习已关闭（slang.enabled=false）' }, 400); return; }
    const body = await readBody();
    const key = String(body.key ?? '').trim();
    if (key && slangWindows.has(key)) {
      queueSlangTask(() => runSlangExtraction(key));
      sendJson({ ok: true, key });
    } else {
      const firstKey = slangWindows.keys().next().value;
      if (!firstKey) { sendJson({ ok: false, error: '当前没有可学习消息窗口' }, 400); return; }
      queueSlangTask(() => runSlangExtraction(firstKey));
      sendJson({ ok: true, key: firstKey });
    }
  });

  on('POST', '/api/slang/research', async ({ readBody, sendJson }) => {
    if (cfg.slang?.enabled === false) { sendJson({ ok: false, error: '黑话学习已关闭（slang.enabled=false）' }, 400); return; }
    const body = await readBody();
    const ids = Array.isArray(body.ids) ? body.ids.map(String) : [];
    const candidates = ids.length
      ? deps.slangEntries.filter((e) => ids.includes(e.id) && e.status === SLANG_STATUS.CANDIDATE)
      : deps.slangEntries.filter((e) => e.status === SLANG_STATUS.CANDIDATE);
    if (!candidates.length) { sendJson({ ok: false, error: '没有可研究的候选黑话' }, 400); return; }
    queueSlangTask(() => runSlangResearch(candidates));
    sendJson({ ok: true, count: candidates.length });
  });

  on('POST', '/api/slang/config', async ({ readBody, sendJson }) => {
    const body = await readBody();
    const oldPreset = cfg.slang?.learnerPreset;
    const oldWorkspaceTitle = cfg.slang?.workspaceTitle;
    const configFile = path.join(ROOT, 'config.json');
    let file;
    try {
      file = deps.configStore ? { ...(deps.configStore.read() ?? {}) } : readConfigObject(configFile);
    } catch (error) {
      sendJson({ ok: false, error: `读取失败：${error?.message ?? error}` }, 500);
      return;
    }
    const merged = { ...(file.slang ?? {}), ...body };
    if (typeof merged.enabled === 'boolean') merged.enabled = merged.enabled;
    else if (merged.enabled !== undefined) merged.enabled = merged.enabled === true;
    if (merged.extractMinMessages !== undefined) merged.extractMinMessages = Math.max(1, Math.round(Number(merged.extractMinMessages) || 1));
    if (merged.extractCooldownMs !== undefined) merged.extractCooldownMs = Math.max(0, Math.round(Number(merged.extractCooldownMs) || 0));
    if (merged.injectMax !== undefined) merged.injectMax = Math.min(30, Math.max(1, Math.round(Number(merged.injectMax) || 1)));
    if (merged.autoResearch !== undefined) merged.autoResearch = merged.autoResearch === true;
    if (merged.learnerPreset !== undefined) merged.learnerPreset = String(merged.learnerPreset ?? '').trim();
    if (merged.workspaceTitle !== undefined) merged.workspaceTitle = String(merged.workspaceTitle ?? '').trim() || 'QQ 黑话学习';
    if (body.inferenceThresholds !== undefined) {
      const raw = Array.isArray(body.inferenceThresholds)
        ? body.inferenceThresholds
        : String(body.inferenceThresholds).split(/[,，\s]+/);
      merged.inferenceThresholds = [...new Set(raw.map((n) => Math.max(1, Math.round(Number(n) || 1))))].sort((a, b) => a - b);
      if (!merged.inferenceThresholds.length) merged.inferenceThresholds = [2, 4, 8];
    }
    file.slang = merged;
    try {
      if (deps.configStore) {
        deps.configStore.backup();
        deps.configStore.write(file);
      } else {
        atomicWriteJson(configFile, file);
      }
    } catch (error) {
      sendJson({ ok: false, error: `写入失败：${error?.message ?? error}` }, 500);
      return;
    }
    cfg.slang = { ...cfg.slang, ...merged };
    if (body.learnerPreset !== undefined && String(body.learnerPreset ?? '').trim() !== String(oldPreset ?? '')) {
      invalidateSlangLearnerSession();
      log('黑话学习 preset 已变更，已重置学习会话');
    } else if (body.workspaceTitle !== undefined && String(body.workspaceTitle ?? '').trim() !== String(oldWorkspaceTitle ?? '')) {
      invalidateSlangLearnerSession();
      log('黑话学习工作区名已变更，已重置学习会话');
    }
    log('控制台：黑话系统配置已更新');
    sendJson({ ok: true, config: cfg.slang });
  });
  // ── 二代黑话学习（reserved2）：AI 查询/提交黑话候选 ─────────────────

  on('GET', '/api/socialV2/slang/query', ({ req, url, sendJson }) => {
    const key = String(url.searchParams.get('key') ?? '').trim();
    const q = String(url.searchParams.get('q') ?? '').trim().toLowerCase();
    if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
    if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
    if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
    if (req.headers['x-agent-token'] && !v2ToolEnabled('slangQuery')) { sendJson({ ok: false, error: '工具未启用：qq_slang_query' }, 403); return; }
    const list = confirmedSlangListV2(key).filter((e) => {
      if (!q) return true;
      return e.content.toLowerCase().includes(q)
        || e.meaning.toLowerCase().includes(q)
        || e.usage.toLowerCase().includes(q)
        || e.example.toLowerCase().includes(q);
    });
    sendJson({
      ok: true,
      key,
      total: list.length,
      entries: list,
      block: buildSlangContext(deps.slangEntries, cfg.slang?.injectMax ?? 8, key)
    });
  });

  on('POST', '/api/socialV2/slang/submit', async ({ req, readBody, sendJson }) => {
    const body = await readBody();
    const key = String(body.key ?? '').trim();
    const token = String(body.token ?? '').trim();
    const content = redactKnownTokensOnly(String(body.content ?? '')).trim();
    const context = redactKnownTokensOnly(String(body.context ?? '')).trim();
    if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
    if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
    if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
    if (req.headers['x-agent-token'] && !v2ToolEnabled('slangSubmit')) { sendJson({ ok: false, error: '工具未启用：qq_slang_submit' }, 403); return; }
    if (cfg.slang?.enabled === false) { sendJson({ ok: false, error: '黑话学习已关闭（slang.enabled=false）' }, 403); return; }
    if (!content) { sendJson({ ok: false, error: 'content 不能为空' }, 400); return; }
    if (content.length > 50) { sendJson({ ok: false, error: '黑话词条过长（最多 50 字）' }, 400); return; }
    if (!allowSlangSubmit(key)) { sendJson({ ok: false, error: '黑话提交过于频繁，请稍后再试' }, 429); return; }
    const scope = canonicalV2Key(key);
    if (!scope) { sendJson({ ok: false, error: 'key 格式无效' }, 400); return; }
    const existing = deps.slangEntries.find((e) => e.content === content && normalizeSlangScope(e.scope) === scope);
    if (existing) {
      if (existing.status === SLANG_STATUS.CONFIRMED) {
        sendJson({ ok: true, duplicate: true, status: 'confirmed', entry: publicSlangEntry(existing) });
        return;
      }
      if (existing.status === SLANG_STATUS.REJECTED) {
        sendJson({ ok: false, error: '该词已被管理员拒绝，如需重新收录请联系管理员' }, 403);
        return;
      }
      // candidate：累计出现次数并追加语境证据
      existing.count = (Number(existing.count) || 0) + 1;
      if (context) {
        existing.evidence = mergeEvidence(existing.evidence, [{ key, sender: 'AI提交', text: context.slice(0, 200), time: Date.now() }]);
      }
      existing.updatedAt = new Date().toISOString();
      await saveSlangStore();
      if (cfg.slang?.autoResearch !== false) {
        const thresholds = Array.isArray(cfg.slang?.inferenceThresholds) ? cfg.slang.inferenceThresholds.map(Number).filter(Boolean) : [2, 4, 8];
        if (thresholds.includes(existing.count) && existing.count > (Number(existing.lastInferenceCount) || 0)) {
          queueSlangTask(() => runSlangResearch([existing]));
        }
      }
      log(`[reserved2] AI 再次提交黑话候选「${content}」(${key})，累计 ${existing.count} 次`);
      sendJson({ ok: true, duplicate: true, status: 'candidate', entry: publicSlangEntry(existing) });
      return;
    }
    const entry = createSlangEntry({
      content,
      source: 'ai',
      status: SLANG_STATUS.CANDIDATE,
      // 归属到提交它的那个会话：黑话的含义/语境来自该群聊天记录，不该注入别的会话。
      scope,
      evidence: context ? [{ key, sender: 'AI提交', text: context.slice(0, 200), time: Date.now() }] : []
    });
    deps.slangEntries.push(entry);
    await saveSlangStore();
    if (cfg.slang?.autoResearch !== false) {
      queueSlangTask(() => runSlangResearch([entry]));
    }
    log(`[reserved2] AI 提交黑话候选「${content}」(${key})`);
    appendActivity(`${key} [reserved2] AI 提交黑话候选：${content}${context ? '（附语境）' : ''}`);
    sendJson({ ok: true, entry: publicSlangEntry(entry) });
  });
}
