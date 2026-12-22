export function createSlangRuntime(deps) {
  async function runSlangExtraction(key) {
    if (deps.cfg.slang?.enabled === false) return;
    if (!deps.dshReady) return;
    const messages = deps.slangWindows.get(key) ?? [];
    const min = Math.max(1, Number(deps.cfg.slang?.extractMinMessages ?? 10));
    if (messages.length < min) return;

    let sessionId;
    try {
      sessionId = await deps.ensureSlangLearnerSession(key);
    } catch (error) {
      deps.log(`黑话学习会话创建失败 (${key}):`, error?.message ?? error);
      return;
    }

    const promptText = deps.buildExtractionPrompt(messages);
    try {
      const accepted = await deps.api.sessions.prompt({ sessionId, mode: 'queue', content: [{ type: 'text', text: promptText }] });
      if (!accepted.result.ok) {
        const why = `${accepted.result.error.code}: ${accepted.result.error.message}`;
        deps.log(`黑话提取被拒 (${key}): ${why}`);
        // 被拒是「返回错误」而不是抛异常，原来的 catch 里的失效逻辑永远走不到 → 死循环卡在旧会话。
        if (/session\/not-found|not.?found|404/i.test(why)) {
          deps.invalidateSlangLearnerSession();
          deps.log('黑话学习会话已失效：已清掉旧记录，下轮自动重建');
        }
        return;
      }
      const output = await deps.waitLearnerTurn(sessionId);
      const items = deps.parseExtractionJson(output);
      if (!items.length) {
        deps.log(`黑话提取：${key} 未发现候选`);
        const win = deps.slangWindows.get(key) ?? [];
        deps.slangWindows.set(key, win.slice(messages.length));
        return;
      }
      let added = 0;
      let updated = 0;
      let skipped = 0;
      const researchCandidates = [];
      const thresholds = Array.isArray(deps.cfg.slang?.inferenceThresholds) ? deps.cfg.slang.inferenceThresholds.map(Number).filter(Boolean) : [2, 4, 8];
      const candidates = deps.dedupeSlangCandidates(items, messages, { key });
      for (const candidate of candidates) {
        const evidence = candidate.evidence;
        if (!evidence.length) continue;
        const result = deps.upsertSlangEntry(deps.slangEntries, candidate.content, {
          evidence,
          countByEvidence: true,
          source: 'ai',
          scope: deps.canonicalV2Key(key) || 'global',
        });
        if (!result || !result.entry) continue;
        // 被拒绝的条目 upsert 会原样返回，不计入新增/更新。
        if (result.skipped) { skipped += 1; continue; }
        if (result.created) added += 1; else updated += 1;
        if (deps.shouldQueueSlangResearch(result.entry, result.previousCount, thresholds)) {
          researchCandidates.push(result.entry);
        }
      }
      const win = deps.slangWindows.get(key) ?? [];
      deps.slangWindows.set(key, win.slice(messages.length));
      await deps.saveSlangStore();
      deps.log(`黑话提取：${key} 新增 ${added} 条，更新 ${updated} 条${skipped ? `，跳过 ${skipped} 条` : ''}`);
      if (researchCandidates.length && deps.cfg.slang?.autoResearch !== false) {
        deps.queueSlangTask(() => runSlangResearch(researchCandidates));
      }
    } catch (error) {
      const errText = String(error?.message ?? error);
      if (/未正常完成：blocked/.test(errText)) {
        // 学习输入被运行时安全策略拦截：内容问题，不是会话问题。会话保留，窗口推进，跳过这一批。
        const win = deps.slangWindows.get(key) ?? [];
        deps.slangWindows.set(key, win.slice(messages.length));
        await deps.saveSlangStore();
        deps.log(`黑话提取跳过 (${key}): 本批内容被安全策略拦截，已丢弃该批，会话保留`);
      } else {
        if (/session|not found|404|会话(不存在|已失效|已关闭)/i.test(errText)) {
          deps.invalidateSlangLearnerSession();
        }
        deps.log(`黑话提取失败 (${key}):`, errText);
      }
    }
  }

  async function runSlangResearch(candidates) {
    if (!candidates || !candidates.length) return;
    if (deps.cfg.slang?.enabled === false) return;
    if (!deps.dshReady) return;
    // Keep evidence and model history inside one conversation boundary, even when
    // the console requests research for candidates from several conversations.
    const batches = new Map();
    for (const entry of candidates) {
      if (!entry) continue;
      const scope = deps.normalizeSlangScope(entry.scope);
      if (!batches.has(scope)) batches.set(scope, []);
      batches.get(scope).push(entry);
    }
    if (batches.size > 1) {
      for (const batch of batches.values()) await runSlangResearch(batch);
      return;
    }
    // 过滤掉已经在研究队列里的候选，避免同一批被重复排队研究。
    const targets = candidates.filter((e) => e && !deps.slangResearchingIds.has(e.id));
    if (!targets.length) return;
    for (const e of targets) deps.slangResearchingIds.add(e.id);
    let sessionId;
    try {
      sessionId = await deps.ensureSlangLearnerSession(targets[0].scope);
    } catch (error) {
      for (const e of targets) deps.slangResearchingIds.delete(e.id);
      deps.log('黑话研究会话创建失败:', error?.message ?? error);
      return;
    }
    const promptText = deps.buildResearchPrompt(targets);
    try {
      const accepted = await deps.api.sessions.prompt({ sessionId, mode: 'queue', content: [{ type: 'text', text: promptText }] });
      if (!accepted.result.ok) {
        const why = `${accepted.result.error.code}: ${accepted.result.error.message}`;
        deps.log(`黑话研究被拒: ${why}`);
        if (/session\/not-found|not.?found|404/i.test(why)) {
          deps.invalidateSlangLearnerSession();
          deps.log('黑话学习会话已失效：已清掉旧记录，下轮自动重建');
        }
        return;
      }
      const output = await deps.waitLearnerTurn(sessionId);
      const results = deps.parseResearchJson(output);
      const seenResearch = new Set();
      let updatedCount = 0;
      for (const r of results) {
        const contentKey = deps.normalizeSlangContentKey(r.content);
        if (!contentKey || seenResearch.has(contentKey)) continue;
        seenResearch.add(contentKey);
        const target = targets.find((e) => deps.normalizeSlangContentKey(e.content) === contentKey);
        const entry = target && deps.slangEntries.find((e) => e.id === target.id
          && deps.normalizeSlangScope(e.scope) === deps.normalizeSlangScope(target.scope));
        if (!entry) continue;
        // 排队期间被人工改成 manual / 已确认 / 已拒绝的条目，研究结果不得覆盖。
        if (entry.source === 'manual' || entry.status !== deps.SLANG_STATUS.CANDIDATE) {
          deps.log(`黑话研究：${r.content} 已被人工处理，保留原条目`);
          continue;
        }
        // 只有明确确认（confirmed: true）的结果才写入解释字段；
        // 不确定/未确认的结果保留原状，允许后续再次研究。
        if (r.confirmed !== true) {
          deps.log(`黑话研究：${r.content} 未确认，保留候选待后续研究`);
          continue;
        }
        if (r.meaning) entry.meaning = r.meaning;
        if (r.usage) entry.usage = r.usage;
        if (r.example) entry.example = r.example;
        if (r.risk) entry.risk = r.risk;
        if (Array.isArray(r.sources) && r.sources.length) {
          const mergedSources = [...new Set([...(Array.isArray(entry.sources) ? entry.sources : []), ...r.sources.map((s) => String(s ?? '').trim()).filter(Boolean)])];
          entry.sources = mergedSources.slice(-10);
        }
        updatedCount += 1;
        entry.lastInferenceCount = entry.count;
        entry.updatedAt = new Date().toISOString();
      }
      await deps.saveSlangStore();
      deps.log(`黑话研究：已更新 ${updatedCount}/${results.length} 条候选解释`);
    } catch (error) {
      if (/会话|session|not found|404/i.test(String(error?.message ?? error))) {
        deps.invalidateSlangLearnerSession();
      }
      deps.log('黑话研究失败:', error?.message ?? error);
    } finally {
      for (const e of targets) deps.slangResearchingIds.delete(e.id);
    }
  }

  return { runSlangExtraction, runSlangResearch };
}
