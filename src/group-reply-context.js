// 群回复上下文：群成员校验/群名片查询、引用消息解析与归属校验、引用目标解析、引用发送者收集。
// 自 src/bridge.js 原样抽出为工厂；网络、日志、消息段渲染、撤回判断、会话 key 与时钟均由调用方注入。
// 注入依赖：
//   bot                 OneBot/SnowLuma 客户端，仅用 getGroupMemberList / getGroupMemberInfo / getMessage
//   log                 日志函数（非法消息 id、引用解析异常）
//   messageWasRecalled  (key, ref) => boolean，撤回判断
//   segmentsToText      (segments, { resolveAtName, includeReply }) => string，引用原文渲染
//   convKey             (kind, convId) => `${kind}:${convId}`
//   now                 可选时钟，默认 Date.now（仅为离线测试注入虚拟时间）
// 不依赖任何 Node 内置模块，也不读写磁盘或网络。

export function createGroupReplyContext(deps = {}) {
  const { bot, log, messageWasRecalled, segmentsToText, convKey } = deps;
  // 时钟可注入（测试用虚拟时间）；默认与原实现一致取 Date.now()。
  const clock = typeof deps.now === 'function' ? deps.now : () => Date.now();

  // QQ 群成员名片/昵称缓存：@ 段解析用，避免每条消息都调一次 OneBot API。
  const groupMemberNameCache = new Map(); // `groupId:userId` -> { name, ts }
  const GROUP_MEMBER_NAME_TTL_MS = 5 * 60 * 1000;
  function pruneGroupMemberNameCache() {
    const now = clock();
    for (const [k, v] of groupMemberNameCache) {
      if (now - v.ts > GROUP_MEMBER_NAME_TTL_MS) groupMemberNameCache.delete(k);
    }
    if (groupMemberNameCache.size > 2000) {
      const keys = [...groupMemberNameCache.keys()].slice(0, groupMemberNameCache.size - 2000);
      for (const k of keys) groupMemberNameCache.delete(k);
    }
  }
  // 群成员集合缓存：用于「拍一拍目标必须是本群成员」的校验。
  // 不校验的话，群友只要让 AI 传一个任意 QQ 号，桥接就会向网关发 group_poke，
  // 等于把机器人账号变成任意 QQ 号的探测/骚扰工具（工具描述里承诺了白名单约束）。
  const groupMemberIdsCache = new Map(); // groupId -> { ids:Set<string>, ts }
  const GROUP_MEMBER_IDS_TTL_MS = 60 * 1000;
  async function assertGroupMember(groupId, userId) {
    const gid = String(groupId);
    const uid = String(userId);
    let cached = groupMemberIdsCache.get(gid);
    if (!cached || clock() - cached.ts > GROUP_MEMBER_IDS_TTL_MS) {
      let list;
      try {
        list = await bot.getGroupMemberList(Number(gid));
      } catch (error) {
        // 失败即拒绝（fail-closed）：宁可拍不出去，也不要绕过校验。
        return `无法获取群 ${gid} 的成员列表：${error?.message ?? error}`;
      }
      const members = Array.isArray(list) ? list : (list?.data ?? []);
      const ids = new Set(members.map((m) => String(m?.user_id ?? '')).filter(Boolean));
      if (!ids.size) return `群 ${gid} 的成员列表为空，无法校验拍一拍目标`;
      cached = { ids, ts: clock() };
      groupMemberIdsCache.set(gid, cached);
      if (groupMemberIdsCache.size > 50) {
        for (const [k, v] of groupMemberIdsCache) {
          if (clock() - v.ts > 10 * 60 * 1000) groupMemberIdsCache.delete(k);
        }
      }
    }
    return cached.ids.has(uid) ? null : `QQ ${uid} 不是群 ${gid} 的成员，已拒绝拍一拍`;
  }

  async function resolveGroupMemberName(groupId, userId) {
    const key = `${String(groupId)}:${String(userId)}`;
    const hit = groupMemberNameCache.get(key);
    if (hit && clock() - hit.ts < GROUP_MEMBER_NAME_TTL_MS) return hit.name;
    try {
      // 优先精确查询单个成员（快，适合单条 @）
      let name = null;
      try {
        const info = await bot.getGroupMemberInfo(Number(groupId), Number(userId));
        name = info?.card || info?.nickname || null;
      } catch {}
      if (name) {
        groupMemberNameCache.set(key, { name, ts: clock() });
        pruneGroupMemberNameCache();
        return name;
      }
      // 回退：拉一次整群成员列表并建立整组缓存（兼容未实现 get_group_member_info 的网关）
      const list = await bot.getGroupMemberList(Number(groupId));
      const members = Array.isArray(list) ? list : (list?.data ?? []);
      const fetchedAt = clock();
      for (const m of members) {
        const n = m?.card || m?.nickname || null;
        if (n) groupMemberNameCache.set(`${String(groupId)}:${String(m.user_id)}`, { name: n, ts: fetchedAt });
      }
      pruneGroupMemberNameCache();
      name = groupMemberNameCache.get(key)?.name ?? null;
      return name;
    } catch {
      return null;
    }
  }

  // QQ 引用/回复解析缓存：messageId -> { sender, text, ts }，避免每条引用都调一次 OneBot API。
  const replyInfoCache = new Map(); // 会话、消息 ID 和私聊机器人身份 -> { info, ts }
  const REPLY_INFO_TTL_MS = 10 * 60 * 1000;
  const REPLY_NEGATIVE_TTL_MS = 5 * 1000; // 失败/归属缺失只短缓存，避免一次瞬时抖动导致长时间解析失败
  // 进行中的引用解析登记：清缓存时一并作废，避免 await 结束后把旧正文/旧负结果返回或写回。
  const replyInfoTasks = new Map(); // conversationKey -> Set<{ invalidated: boolean }>
  function beginReplyInfoTask(conversationKey) {
    const task = { invalidated: false };
    let tasks = replyInfoTasks.get(conversationKey);
    if (!tasks) {
      tasks = new Set();
      replyInfoTasks.set(conversationKey, tasks);
    }
    tasks.add(task);
    return task;
  }
  function endReplyInfoTask(conversationKey, task) {
    const tasks = replyInfoTasks.get(conversationKey);
    if (!tasks) return;
    tasks.delete(task);
    if (!tasks.size) replyInfoTasks.delete(conversationKey);
  }
  function invalidateReplyInfoTasks(conversationKey) {
    const tasks = replyInfoTasks.get(conversationKey);
    if (tasks) for (const task of tasks) task.invalidated = true;
  }
  function pruneReplyInfoCache() {
    const now = clock();
    for (const [k, v] of replyInfoCache) {
      const ttl = v.info ? REPLY_INFO_TTL_MS : REPLY_NEGATIVE_TTL_MS;
      if (now - v.ts >= ttl) replyInfoCache.delete(k);
    }
    while (replyInfoCache.size > 1000) {
      const oldestKey = replyInfoCache.keys().next().value;
      if (oldestKey === undefined) break;
      replyInfoCache.delete(oldestKey);
    }
  }
  async function resolveReplyInfo(kind, convId, messageId, selfId = null) {
    const key = convKey(kind, convId);
    const ref = String(messageId);
    if (messageWasRecalled(key, ref)) return null;
    pruneReplyInfoCache();
    const conversationKey = `${String(kind)}:${String(convId)}`;
    // 私聊的归属判断依赖 selfId，账号切换时正、负缓存都要隔离。
    const identity = kind === 'private' && selfId != null ? ':self:' + String(selfId) : '';
    const cacheKey = conversationKey + ':' + ref + identity;
    const hit = replyInfoCache.get(cacheKey);
    if (hit && clock() - hit.ts < (hit.info ? REPLY_INFO_TTL_MS : REPLY_NEGATIVE_TTL_MS)) return hit.info;
    const task = beginReplyInfoTask(conversationKey);
    const invalidated = () => task.invalidated || messageWasRecalled(key, ref);
    // 仅在本轮解析未失效时写缓存；写前裁剪，保证并发写入也不超过上限。
    const remember = (value) => {
      if (invalidated()) return false;
      pruneReplyInfoCache();
      replyInfoCache.set(cacheKey, value);
      return true;
    };
    try {
      const numericId = Number(messageId);
      if (!Number.isSafeInteger(numericId)) {
        log(`引用消息 id 超出安全整数范围，拒绝解析: ${messageId}`);
        remember({ info: null, ts: clock() });
        return null;
      }
      const raw = await bot.getMessage(numericId);
      if (invalidated()) return null;
      if (!raw) {
        remember({ info: null, ts: clock() });
        return null;
      }
      // 消息归属校验：防止跨会话读取其他群/私聊消息。
      // 若网关返回的 raw 对象连归属字段都缺失，则视为无法确认归属，拒绝返回内容。
      if (kind === 'group') {
        const rawGroup = raw.group_id ?? raw.groupId;
        if (rawGroup == null) {
          remember({ info: null, ts: clock() });
          return null;
        }
        if (String(rawGroup) !== String(convId)) {
          remember({ info: null, ts: clock() });
          return null;
        }
      } else {
        const rawUser = raw.user_id ?? raw.userId ?? raw.sender?.user_id;
        const rawGroup = raw.group_id ?? raw.groupId;
        // 私聊消息必须同时满足：没有群归属，且发送者匹配。防止用群消息 id 跨会话读取。
        if (rawGroup != null) {
          remember({ info: null, ts: clock() });
          return null;
        }
        if (rawUser == null) {
          remember({ info: null, ts: clock() });
          return null;
        }
        if (String(rawUser) !== String(convId) && !(selfId != null && String(rawUser) === String(selfId))) {
          remember({ info: null, ts: clock() });
          return null;
        }
      }
      const sender = raw.sender?.card || raw.sender?.nickname || String(raw.sender?.user_id ?? raw.user_id ?? '未知');
      const text = await segmentsToText(raw.message ?? [], {
        resolveAtName: kind === 'group' ? (qq) => resolveGroupMemberName(convId, qq) : null,
        includeReply: false
      });
      if (invalidated()) return null;
      const senderUserId = raw.sender?.user_id ?? raw.user_id ?? null;
      const info = {
        sender: String(sender ?? ''),
        text: String(text ?? '').slice(0, 200),
        userId: senderUserId != null ? String(senderUserId) : null
      };
      if (!remember({ info, ts: clock() })) return null;
      return info;
    } catch (error) {
      log('解析引用消息失败:', error?.message ?? error);
      remember({ info: null, ts: clock() });
      return null;
    } finally {
      endReplyInfoTask(conversationKey, task);
    }
  }

  // 发送引用时解析目标：支持真实 QQ message_id，也支持 recentMessages 里的 seq（自动映射到真实 messageId）。
  async function resolveReplyTargetV2(st, kind, convId, ref) {
    const refStr = String(ref ?? '').trim();
    if (!refStr) return null;
    const found = Array.isArray(st?.recentMessages) ? st.recentMessages.find((m) => m && String(m.seq) === refStr) : null;
    if (found?.recalled) return null;
    const key = convKey(kind, convId);
    const conversationKey = `${String(kind)}:${String(convId)}`;
    const task = beginReplyInfoTask(conversationKey);
    const invalidated = () => task.invalidated;
    const localFallback = (realId) => ({
      sender: String(found.sender || ''),
      text: String(found.text || found.plain || '').slice(0, 200),
      userId: found.isSelf ? null : found.userId ?? null,
      messageId: realId,
      seq: found.seq
    });
    try {
      // 若 ref 命中本地 seq，且本地存有真实 messageId，优先按 seq 映射，避免与真实 id 冲突。
      if (found && found.messageId && String(found.messageId) !== refStr) {
        const realId = String(found.messageId);
        const realInfo = await resolveReplyInfo(kind, convId, realId);
        if (invalidated() || found?.recalled || messageWasRecalled(key, realId)) return null;
        return {
          info: realInfo || localFallback(realId),
          messageId: realId
        };
      }
      let info = await resolveReplyInfo(kind, convId, refStr);
      if (info) {
        if (invalidated() || found?.recalled || messageWasRecalled(key, refStr)) return null;
        return { info, messageId: refStr };
      }
      if (invalidated() || found?.recalled) return null;
      if (found && found.messageId) {
        const realId = String(found.messageId);
        if (messageWasRecalled(key, realId)) return null;
        const realInfo = await resolveReplyInfo(kind, convId, realId);
        if (invalidated() || found?.recalled || messageWasRecalled(key, realId)) return null;
        return {
          info: realInfo || localFallback(realId),
          messageId: realId
        };
      }
      return null;
    } finally {
      endReplyInfoTask(conversationKey, task);
    }
  }

  async function quotedSenderIds(message, resolveReply) {
    const senders = new Set();
    for (const seg of Array.isArray(message) ? message : []) {
      if (seg?.type === 'reply' && seg.data?.id != null) {
        const info = await resolveReply(String(seg.data.id));
        if (info?.userId) senders.add(String(info.userId));
      }
    }
    return senders;
  }

  // 按会话清理引用缓存（撤回等场景），覆盖该会话的所有机器人身份。
  // 接受 `group:123` 这种会话 key，也接受 (kind, convId) 两个参数；只删该会话前缀，不会误伤同前缀的其他会话。
  function clearReplyInfoForConversation(kindOrConversationKey, maybeConvId) {
    const conversationKey = maybeConvId === undefined
      ? String(kindOrConversationKey ?? '')
      : `${String(kindOrConversationKey)}:${String(maybeConvId)}`;
    if (!conversationKey) return 0;
    invalidateReplyInfoTasks(conversationKey);
    const prefix = `${conversationKey}:`;
    let removed = 0;
    for (const cached of replyInfoCache.keys()) {
      if (String(cached).startsWith(prefix)) {
        replyInfoCache.delete(cached);
        removed += 1;
      }
    }
    return removed;
  }

  return {
    groupMemberNameCache,
    groupMemberIdsCache,
    replyInfoCache,
    pruneGroupMemberNameCache,
    assertGroupMember,
    resolveGroupMemberName,
    pruneReplyInfoCache,
    resolveReplyInfo,
    resolveReplyTargetV2,
    quotedSenderIds,
    clearReplyInfoForConversation,
  };
}
