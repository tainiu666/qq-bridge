export function registerMemoryRoutes(on, deps) {
  const {
    agentTokenOk, v2SessionAllowed, v2ToolEnabled, getSocialV2State, memoryScopeFor, appendMemoryV2,
    saveSocialV2State, formatMemoryV2, redactKnownTokensOnly, groupMemoryPolicy, peekSocialV2State,
    memoryBucketSnapshot, formatMemoryBucketV2, memoryBucketOf
  } = deps;

  on('POST', '/api/socialV2/memory-append', async ({ req, readBody, sendJson }) => {
    const body = await readBody();
    const key = String(body.key ?? '').trim();
    const category = String(body.category ?? '').trim();
    const content = String(body.content ?? '').trim();
    const extra = body.extra && typeof body.extra === 'object' ? body.extra : {};
    if (!key || !category || !content) { sendJson({ ok: false, error: 'key/category/content 不能为空' }, 400); return; }
    if (!['activeTopic', 'pendingThought', 'memberImpression'].includes(category)) { sendJson({ ok: false, error: 'category 必须是 activeTopic / pendingThought / memberImpression' }, 400); return; }
    if (category === 'memberImpression' && !String(extra.target || '').trim()) { sendJson({ ok: false, error: 'memberImpression 需要 extra.target 指定群友名字' }, 400); return; }
    if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
    if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
    if (req.headers['x-agent-token'] && !v2ToolEnabled('memory')) { sendJson({ ok: false, error: '工具未启用：qq_memory_append' }, 403); return; }
    const st = getSocialV2State(key);
    const scope = memoryScopeFor(key, req.headers['x-agent-token'], body.scope);
    appendMemoryV2(st, category, content, extra, scope);
    saveSocialV2State(); // 记忆写完立刻落盘：以前这里不存，进程被杀就丢
    sendJson({ ok: true, key, category, scope, content, memory: formatMemoryV2(st, scope) });
  });

  on('POST', '/api/socialV2/memory-update', async ({ req, readBody, sendJson }) => {
    const body = await readBody();
    const key = String(body.key ?? '').trim();
    const category = String(body.category ?? '').trim();
    const oldContent = String(body.oldContent ?? '').trim();
    const target = redactKnownTokensOnly(String(body.target ?? '').trim());
    const newContent = body.newContent !== undefined && body.newContent !== null ? redactKnownTokensOnly(String(body.newContent).trim()) : undefined;
    const newExtra = body.newExtra && typeof body.newExtra === 'object' && !Array.isArray(body.newExtra) ? body.newExtra : {};
    const redactExtra = (v) => redactKnownTokensOnly(String(v ?? '')).trim();
    const cleanNewExtra = {
      ...newExtra,
      pendingQuestion: newExtra.pendingQuestion !== undefined ? redactExtra(newExtra.pendingQuestion) : undefined,
      participants: Array.isArray(newExtra.participants) ? newExtra.participants.map((p) => redactExtra(p)) : undefined,
      motivation: newExtra.motivation !== undefined ? redactExtra(newExtra.motivation) : undefined,
      target: newExtra.target !== undefined ? redactExtra(newExtra.target) : undefined
    };
    if (!key || !category) { sendJson({ ok: false, error: 'key/category 不能为空' }, 400); return; }
    if (!['activeTopic', 'pendingThought', 'memberImpression'].includes(category)) { sendJson({ ok: false, error: 'category 必须是 activeTopic / pendingThought / memberImpression' }, 400); return; }
    if (category === 'memberImpression' && !target) { sendJson({ ok: false, error: 'memberImpression 需要 target 指定原群友名字' }, 400); return; }
    if (category !== 'memberImpression' && !oldContent) { sendJson({ ok: false, error: '该类别需要 oldContent 指定要编辑的记忆内容' }, 400); return; }
    if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
    if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
    if (req.headers['x-agent-token'] && !v2ToolEnabled('memory')) { sendJson({ ok: false, error: '工具未启用：qq_memory_*' }, 403); return; }
    const st = getSocialV2State(key);
    const scope = memoryScopeFor(key, req.headers['x-agent-token'], body.scope);
    const failure = groupMemoryPolicy.updateMemory(st, scope, {
      category, oldContent, newContent, target, cleanNewExtra
    });
    if (failure) { sendJson({ ok: false, error: failure.error }, failure.status); return; }
    saveSocialV2State();
    sendJson({ ok: true, key, category, scope, memory: formatMemoryV2(st, scope) });
  });

  on('GET', '/api/socialV2/memory', ({ req, url, sendJson }) => {
    const key = String(url.searchParams.get('key') ?? '').trim();
    const category = String(url.searchParams.get('category') ?? '').trim();
    if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
    if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
    if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
    if (req.headers['x-agent-token'] && !v2ToolEnabled('memory')) { sendJson({ ok: false, error: '工具未启用：qq_memory_query' }, 403); return; }
    // 只读端点：会话不存在时返回空记忆，不要顺手把状态/定时器建出来（见 peekSocialV2State）。
    const st = peekSocialV2State(key);
    const emptyBucket = () => ({ activeTopics: [], pendingThoughts: [], memberImpressions: {}, pendingQuestion: '' });
    if (!st) {
      sendJson({ ok: true, key, category, scope: 'guest', formatted: '', raw: emptyBucket() });
      return;
    }
    const wantScope = String(url.searchParams.get('scope') ?? '').trim().toLowerCase();
    // 控制台「两槽全看」用 scope=all（只读，不改任何东西）。
    // 2026-11-09 修复：agent 令牌一律拒 —— 否则群友槽令牌能读到 owner 槽记忆（注释说的保护原本没实现）。
    if (wantScope === 'all' && req.headers['x-agent-token']) {
      sendJson({ ok: false, error: 'scope=all 仅控制台可用' }, 403);
      return;
    }
    if (wantScope === 'all') {
      sendJson({
        ok: true,
        key,
        category,
        scope: 'all',
        formatted: '',
        raw: { owner: memoryBucketSnapshot(st, 'owner'), guest: memoryBucketSnapshot(st, 'guest') }
      });
      return;
    }
    const scope = memoryScopeFor(key, req.headers['x-agent-token'], wantScope);
    const raw = groupMemoryPolicy.readMemory(st, scope, category);
    sendJson({ ok: true, key, category, scope, formatted: formatMemoryBucketV2(raw), raw });
  });

  on('POST', '/api/socialV2/memory-remove', async ({ req, readBody, sendJson }) => {
    const body = await readBody();
    const key = String(body.key ?? '').trim();
    const category = String(body.category ?? '').trim();
    const content = String(body.content ?? '').trim();
    const target = String(body.target ?? '').trim();
    if (!key || !category) { sendJson({ ok: false, error: 'key/category 不能为空' }, 400); return; }
    if (!['activeTopic', 'pendingThought', 'memberImpression'].includes(category)) { sendJson({ ok: false, error: 'category 必须是 activeTopic / pendingThought / memberImpression' }, 400); return; }
    if (category === 'memberImpression' && !target) { sendJson({ ok: false, error: 'memberImpression 需要 target 指定群友名字' }, 400); return; }
    if (category === 'memberImpression' && ['__proto__', 'constructor', 'prototype'].includes(target)) { sendJson({ ok: false, error: '非法的群友名字' }, 400); return; }
    if (category !== 'memberImpression' && !content) { sendJson({ ok: false, error: '该类别需要 content 指定要删除的记忆内容' }, 400); return; }
    if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
    if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
    if (req.headers['x-agent-token'] && !v2ToolEnabled('memory')) { sendJson({ ok: false, error: '工具未启用：qq_memory_remove' }, 403); return; }
    const st = getSocialV2State(key);
    const scope = memoryScopeFor(key, req.headers['x-agent-token'], body.scope);
    groupMemoryPolicy.removeMemory(st, scope, category, content, target);
    saveSocialV2State();
    sendJson({ ok: true, key, category, scope, memory: formatMemoryV2(st, scope) });
  });

  on('POST', '/api/socialV2/memory-clear', async ({ req, readBody, sendJson }) => {
    const body = await readBody();
    const key = String(body.key ?? '').trim();
    const category = String(body.category ?? '').trim();
    if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
    if (category && !['activeTopic', 'pendingThought', 'memberImpression'].includes(category)) { sendJson({ ok: false, error: 'category 必须是 activeTopic / pendingThought / memberImpression' }, 400); return; }
    if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
    if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
    if (req.headers['x-agent-token'] && !v2ToolEnabled('memory')) { sendJson({ ok: false, error: '工具未启用：qq_memory_clear' }, 403); return; }
    const st = getSocialV2State(key);
    const clearScope = String(body.scope ?? '').trim().toLowerCase();
    const clearOne = bucket => groupMemoryPolicy.clearMemory(bucket, category);
    // scope=all 只给控制台「两槽一起清」用；智能体照常只清自己那一槽。
    // 2026-11-09 修复：补上这句注释要求的拒绝（原来 agent 令牌也能一次清掉两槽，不可恢复）。
    if (clearScope === 'all' && req.headers['x-agent-token']) {
      sendJson({ ok: false, error: 'scope=all 仅控制台可用' }, 403);
      return;
    }
    if (clearScope === 'all') {
      for (const name of ['owner', 'guest']) clearOne(memoryBucketOf(st, name));
      saveSocialV2State();
      sendJson({ ok: true, key, category: category || 'all', scope: 'all', memory: '' });
      return;
    }
    const scope = memoryScopeFor(key, req.headers['x-agent-token'], clearScope);
    clearOne(memoryBucketOf(st, scope));
    saveSocialV2State();
    sendJson({ ok: true, key, category: category || 'all', scope, memory: formatMemoryV2(st, scope) });
  });
}
