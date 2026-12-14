export function registerGroupMembersRoutes(on, deps) {
  const {
    authorizeGroup, agentTokenOk, v2SessionAllowed, v2ToolEnabled, peekSocialV2State, agentMemberView,
    isAgentCall, canonicalV2Key, cfg, allowed, bot, onebotHttpAction, truncateText, log, socialV2,
    isLiveAgentToken, visibleMemberAliases, readMemberAliases, importMemberAliases, saveMemberAliases,
    sanitizeAliasText, allowAliasWrite, upsertMemberAlias
  } = deps;

  on('GET', '/api/socialV2/active-members', ({ req, url, sendJson }) => {
    const key = String(url.searchParams.get('key') ?? '').trim();
    const limit = Math.min(20, Math.max(1, Number(url.searchParams.get('limit')) || 10));
    if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
    if (!authorizeGroup(req, key, 'getActiveMembers', sendJson)) return;
    // 只读端点：会话不存在时返回空名单，不要顺手把状态建出来（见 peekSocialV2State 注释）。
    const st = peekSocialV2State(key);
    if (!st) { sendJson({ ok: true, key, count: 0, members: [] }); return; }
    const map = new Map();
    for (const m of st.recentMessages) {
      if (!m || m.isSelf) continue;
      const uid = m.userId ? String(m.userId) : '';
      const key2 = uid || String(m.sender || '未知');
      const cur = map.get(key2) || { sender: m.sender || key2, userId: uid || undefined, count: 0, lastTime: 0, isOwner: !!m.isOwner };
      if (!cur.userId && uid) cur.userId = uid;
      cur.count += 1;
      if (m.time > cur.lastTime) cur.lastTime = m.time;
      if (m.isOwner) cur.isOwner = true;
      map.set(key2, cur);
    }
    const members = [...map.values()].sort((a, b) => b.count - a.count || b.lastTime - a.lastTime).slice(0, limit);
    // ── 隐私分级：QQ 号与管理员身份默认不给 agent ────────────────────────
    //
    // `userId`（QQ 号）与 `isOwner`（谁是管理员）都是**标识性信息**：模型拿到之后
    // 既能把它们写进别的会话（见表情备注/黑话那条跨会话信息流），也能在群里
    // 报出来。而 agent 用这两个字段的场景其实很窄 —— 主要就是 `atUserId` 点名，
    // 那个可以直接用 `sender`（群名片）让模型自己对应。
    //
    // 因此默认只返回群名片；确实需要（例如要让模型按 QQ 号点名）时由
    // `socialV2.privacy.exposeUserId = true` 显式打开。
    // 控制台（无 x-agent-token）不受影响 —— 操作者本来就能看到这些。
    sendJson({ ok: true, key, members: agentMemberView(members, !!req.headers['x-agent-token']) });
  });
  // ── 群成员列表（v2 读工具；替代只有 closed-agent 才能用的旧只读工具）────────
  //
  // 为什么需要这一条：qq-chat-v2 预设第 6 条明确要求「QQ 号从 qq_get_group_members 的
  // user_id 拿」，但旧版是无令牌工具、在 reserved2 下必然 403 —— 模型被自己的提示词
  // 引到一个永远失败的工具上（实测 turn10 白烧一步）。这里给它一个带会话令牌的 v2 形态。

  on('GET', '/api/socialV2/group-members', async ({ req, url, sendJson, closedAgentGroupMembers }) => {
    const key = String(url.searchParams.get('key') ?? '').trim();
    const limit = Math.min(100, Math.max(1, Math.floor(Number(url.searchParams.get('limit')) || 50)));
    if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
    const agent = isAgentCall(req);
    const ownerLookup = closedAgentGroupMembers && agent;
    const fullList = !agent && url.searchParams.get('all') === '1';
    const sessionKey = canonicalV2Key(key);
    if (ownerLookup && sessionKey !== `private:${cfg.ownerQQ}`) {
      sendJson({ ok: false, error: '封闭模式仅允许当前管理员私聊查询群成员' }, 403);
      return;
    }
    const requestedGroup = url.searchParams.get('groupId');
    const requestedKey = requestedGroup === null ? null : canonicalV2Key(`group:${requestedGroup.trim()}`);
    const groupKey = ownerLookup ? requestedKey : sessionKey;
    if (!groupKey?.startsWith('group:')) {
      sendJson({ ok: false, error: ownerLookup ? 'groupId 必须是有效群号' : '群成员只能按 group:群号 查询' }, 400);
      return;
    }
    if (agent && (!agentTokenOk(sessionKey, req.headers['x-agent-token']) || (requestedGroup !== null && requestedKey !== groupKey))) {
      sendJson({ ok: false, error: '会话令牌无效或查询目标与会话不匹配' }, 403);
      return;
    }
    const groupId = Number(groupKey.slice('group:'.length));
    const groupMembersAllowed = deps.currentMode === 'closed-agent'
      ? allowed('group', groupId, cfg)
      : v2SessionAllowed(groupKey);
    if (!groupMembersAllowed) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
    if (agent && !v2ToolEnabled('getGroupMembers')) { sendJson({ ok: false, error: '工具未启用：qq_get_group_members' }, 403); return; }
    try {
      let response;
      try {
        response = await bot.request('get_group_member_list', { group_id: groupId });
      } catch (wsError) {
        // 与表情库同步同一条原则：WS 挂了不代表网关挂了，读接口走 HTTP 兜底。
        response = await onebotHttpAction('get_group_member_list', { group_id: groupId });
      }
      const payload = response && typeof response === 'object' && response.data !== undefined ? response.data : response;
      const raw = Array.isArray(payload) ? payload : (Array.isArray(payload?.data) ? payload.data : null);
      if (!raw) { sendJson({ ok: false, error: '网关返回的成员列表格式异常，已拒绝' }, 502); return; }
      const members = (fullList ? raw : raw.slice(0, limit)).map((m) => ({
        userId: m?.user_id != null ? String(m.user_id) : '',
        nickname: truncateText(String(m?.nickname ?? ''), 40),
        card: truncateText(String(m?.card ?? ''), 40),
        ...(m?.role ? { role: String(m.role) } : {})
      })).filter((m) => m.userId);
      sendJson({ ok: true, key: groupKey, count: raw.length, returned: members.length, truncated: !fullList && raw.length > limit, members });
    } catch (error) {
      log(`群成员查询失败 ${groupKey}: ${error?.message ?? error}`);
      sendJson({ ok: false, error: `获取群成员失败：${error?.message ?? error}` }, 500);
    }
  });
  // 群友外号表：文件级持久，不随会话重置清空（每轮唤醒由 memberAliasHintV2 注入）。

  on('POST', '/api/socialV2/alias', async ({ req, readBody, sendJson }) => {
    const body = await readBody();
    const aliasAgentToken = String(req.headers['x-agent-token'] ?? body.token ?? '').trim();
    const agent = isAgentCall(req) || Boolean(aliasAgentToken);
    const action = String(body.action || 'add').trim();
    if (!['list', 'add', 'remove', 'rename', 'lock', 'import'].includes(action)) {
      sendJson({ ok: false, error: '不支持此外号表操作' }, 400);
      return;
    }
    let agentGroup = '';
    let agentKey = '';
    if (agent) {
      if (deps.currentMode !== 'reserved2' || socialV2.paused || cfg.socialV2?.enabled === false) {
        sendJson({ ok: false, error: '当前未启用二代仿真外号工具' }, 403);
        return;
      }
      if (!aliasAgentToken || !isLiveAgentToken(aliasAgentToken)) { sendJson({ ok: false, error: '无效的会话令牌' }, 403); return; }
      agentKey = String(body.key ?? '').trim();
      if (!agentKey) { sendJson({ ok: false, error: '智能体调用必须带 key（group:群号 / private:QQ号）' }, 400); return; }
      if (!agentTokenOk(agentKey, aliasAgentToken)) { sendJson({ ok: false, error: '会话令牌与 key 不匹配' }, 403); return; }
      if (!v2SessionAllowed(agentKey)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
      if (!v2ToolEnabled('aliasRemember')) { sendJson({ ok: false, error: '工具未启用：qq_alias_remember' }, 403); return; }
      agentGroup = /^group:(\d{1,20})$/.exec(agentKey)?.[1] ?? '';
      if (['rename', 'lock', 'import'].includes(action)) {
        sendJson({ ok: false, error: '改名、锁定和导入由控制台管理' }, 403);
        return;
      }
      const owner = String(cfg.ownerQQ ?? '').trim();
      if (action !== 'list' && !agentGroup && (!owner || agentKey !== `private:${owner}`)) {
        sendJson({ ok: false, error: '全局外号只能由控制台或主人的私聊管理' }, 403);
        return;
      }
    }
    const hasGroupField = Object.prototype.hasOwnProperty.call(body, 'group');
    const group = agent ? agentGroup : String(body.group ?? '').trim();
    if (!/^\d{0,20}$/.test(group)) { sendJson({ ok: false, error: 'group 必须为空或纯数字群号' }, 400); return; }
    if (action === 'list') {
      sendJson({ ok: true, aliases: agent ? visibleMemberAliases(agentKey) : readMemberAliases() });
      return;
    }
    if (action === 'import') {
      const result = importMemberAliases(body.aliases);
      if (result.ok) log(`[外号] 导入 ${result.imported} 条（共 ${result.aliases.length} 条）`);
      sendJson(result, result.status ?? 200);
      return;
    }
    if (action === 'lock') {
      const lockName = String(body.name || '').trim();
      const want = body.locked !== false;
      const list = readMemberAliases().map((x) => {
        if (x.name !== lockName) return x;
        if (hasGroupField && String(x.group || '') !== group) return x;
        if (want) return { ...x, locked: true };
        const next = { ...x }; delete next.locked; return next;
      });
      const okSave = saveMemberAliases(list);
      if (okSave) log(`[外号] ${want ? '锁定' : '解锁'} ${lockName}（共 ${list.length} 条）`);
      sendJson(okSave ? { ok: true, aliases: list } : { ok: false, error: '写入失败' }, okSave ? 200 : 500);
      return;
    }
    if (action === 'remove') {
      const name = String(body.name || '').trim();
      const matches = (x) => x.name === name && (!(agent || hasGroupField) || String(x.group || '') === group);
      const aliases = readMemberAliases();
      if (agent && aliases.some((x) => matches(x) && x.locked === true)) {
        log(`[外号] 拒绝智能体删除锁定条目 ${sanitizeAliasText(name, 40)}`);
        sendJson({ ok: false, error: '这条外号被主人锁定，请到控制台修改' }, 403);
        return;
      }
      const list = aliases.filter((x) => !matches(x));
      const okSave = saveMemberAliases(list);
      if (!okSave) { sendJson({ ok: false, error: '写入失败' }, 500); return; }
      log(`[外号] ${agent ? '智能体删除' : '删除'} ${name}${group ? '（群 ' + group + '）' : ''}（剩 ${list.length} 条）`);
      sendJson(agent ? { ok: true } : { ok: true, total: list.length });
      return;
    }
    if (agent && !allowAliasWrite(agentKey)) {
      sendJson({ ok: false, error: '记外号太频繁了（每分钟 2 条、每小时 8 条），先缓缓' }, 429);
      return;
    }
    const result = upsertMemberAlias(body.name, body.alias, body.note, group, {
      agent,
      previousName: action === 'rename' ? String(body.previousName ?? '').trim() : null,
    });
    if (!result.ok) { sendJson({ ok: false, error: result.error }, result.status); return; }
    log(`[外号] ${agent ? '智能体记 ' : action === 'rename' ? '改名 ' : '保存 '}${result.entry.name} → ${result.entry.alias}${group ? '（群 ' + group + '）' : ''}（共 ${result.aliases.length} 条）`);
    sendJson(agent ? { ok: true, entry: result.entry } : { ok: true, total: result.aliases.length, aliases: result.aliases });
  });
}
