import { chatLatency } from './chat-observer.js';
import { runChat, historyIndex, historyBatch } from './chat-core.js';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { groupLinks, inferLikelyAddressee } from './group-context.js';
import { refreshTopicMentions } from './group-memory.js';
import { truncateText, truncateTextTail } from './md-to-plain.js';
import { compactModelMessage, describeAge } from './qq-model-view.js';
import { sanitizeForwardId } from './forward.js';
import { looksLikeUnfinished } from './v2-wait.js';

// 从普通未读缓冲挤出的消息另存正文；recentMessages 也会滚动淘汰，不能只存序号。
function rememberEvictedUnreadV2(st, evicted) {
  const unread = evicted.filter((m) => Number.isSafeInteger(m?.seq) && m.seq > (st.lastReadThroughSeq || 0) && !st.modelSeenSeqs?.has(m.seq));
  if (unread.length) st.pendingCatchup = [...(st.pendingCatchup || []), ...unread].slice(-200);
}

export function unreadMessagesV2(st) {
  return [...(st.pendingCatchup || []), ...st.unread];
}

export function unreadCountV2(st) {
  return st.unread.length + (st.pendingCatchup?.length || 0);
}
// Skip entries no longer retained, but never jump across an unseen buffered message.
export function readThroughSeqV2(st, additional = []) {
  const seen = Array.isArray(additional) && !additional.length && st.modelSeenSeqs instanceof Set
    ? st.modelSeenSeqs : new Set(st.modelSeenSeqs || []);
  for (const msg of additional) if (Number.isSafeInteger(msg?.seq) && msg.seq > 0) seen.add(msg.seq);
  const lastUnread = Number.isSafeInteger(st.lastUnreadSeq) ? st.lastUnreadSeq : 0;
  const confirmed = Number.isSafeInteger(st.lastReadThroughSeq) ? st.lastReadThroughSeq : 0;
  const unread = st.pendingCatchup?.length ? unreadMessagesV2(st) : st.unread;
  return runChat('receipts', () => {
    const data = [lastUnread, confirmed, seen.size];
    for (const seq of seen) data.push(Number.isSafeInteger(seq) && seq > 0 ? seq : 0);
    for (const m of unread) data.push(Number.isSafeInteger(m?.seq) && m.seq > 0 ? m.seq : 0);
    return data;
  }, () => {
    let through = lastUnread;
    for (const m of unread) {
      const seq = m?.seq;
      if (Number.isSafeInteger(seq) && seq > confirmed && !seen.has(seq)) through = Math.min(through, seq - 1);
    }
    return [Math.max(confirmed, through)];
  })[0];
}

export function noteModelMessagesV2(st, messages) {
  // Bound receipts by the actual unread buffer; historical/self messages need no receipt.
  const unread = new Set(unreadMessagesV2(st).map((m) => m.seq));
  st.modelSeenSeqs = new Set([...st.modelSeenSeqs || []].filter((seq) => unread.has(seq)));
  for (const msg of messages) {
    if (Number.isSafeInteger(msg?.seq) && msg.seq > 0 && unread.has(msg.seq)) st.modelSeenSeqs.add(msg.seq);
  }
  return readThroughSeqV2(st);
}

export function acknowledgeMessagesV2(st, throughSeq) {
  const before = unreadCountV2(st);
  if (throughSeq === null) {
    // The operator can explicitly clear the entire backlog.
    st.unread = [];
    st.pendingCatchup = [];
    st.lastReadThroughSeq = st.lastUnreadSeq;
  } else {
    st.unread = st.unread.filter((m) => !Number.isSafeInteger(m.seq) || m.seq > throughSeq);
    st.pendingCatchup = (st.pendingCatchup || []).filter((m) => m.seq > throughSeq);
    st.lastReadThroughSeq = Math.max(st.lastReadThroughSeq || 0, throughSeq);
  }
  // 2026-11-10 修复：标读也代表「这条我已经处理过了」，把投递水位一起推进。
  // 否则快照里读到的消息从未被「投递」，会被补发判定反复补唤醒，死循环叫同一条。
  const acked = Number(st.lastReadThroughSeq || 0);
  if (acked > Number(st.maxDeliveredSeq || 0)) st.maxDeliveredSeq = acked;
  noteModelMessagesV2(st, []);
  return before - unreadCountV2(st);
}

export function findV2MessageBySeq(st, seq) {
  if (!st || !Number.isSafeInteger(seq)) return null;
  for (const list of [st.unread, st.pendingCatchup, st.recentMessages]) {
    if (!Array.isArray(list) || !list.length) continue;
    const index = historyIndex(list, seq);
    if (index >= 0) return list[index];
  }
  return null;
}

export function createGroupHistory({
  cfg, getSocialV2State, saveSocialV2State, v2ToolEnabled, log,
  conversationKey, incomingRef, seenMessageIds, seenForwardIds, prefetchForward,
  looksLikeVideo, sanitizeMediaSummary, redactKnownTokensOnly, onSelfSpoke
}) {
  // 【2026-11-14 修·唤醒自激】回合结束时，把「已经进过提示词」的消息确认为已读。
  // 背景：清未读只靠模型主动调 qq_mark_read，而 preset 并不强制；实测她几十个回合
  // 一次都没调 → lastReadThroughSeq 钉死 → 快照窗口被最旧那批占死 →
  // 待补看永远非空 → 每 10 秒自激一轮。水位只能推进到连续展示过的位置。
  function autoAckDisplayedV2(st, key) {
    if (!st?.modelSeenSeqs?.size) return 0;
    const through = readThroughSeqV2(st);
    const current = Number(st.lastReadThroughSeq) || 0;
    if (through <= current) return 0;
    const count = acknowledgeMessagesV2(st, through);
    st.catchupLastAckSeq = through;
    st.catchupStallCount = 0;
    saveSocialV2State();
    log(`[reserved2] ${key} 收尾自动确认已读：水位 ${current} → ${through}（${count} 条）`);
    return through;
  }

  function formatParticipationV2(st) {
    if (!st) return '';
    const now = Date.now();
    const hour = 60 * 60 * 1000;
    const fiveMin = 5 * 60 * 1000;
    const recent = Array.isArray(st.recentMessages) ? st.recentMessages : [];
    const aiCount = recent.filter((m) => m && m.isSelf && now - (Number(m.time) || 0) < hour).length;
    const otherCount = recent.filter((m) => m && !m.isSelf && now - (Number(m.time) || 0) < hour).length;
    if (!aiCount && !otherCount) return '';
    const fiveMinOthers = recent.filter((m) => m && !m.isSelf && now - (Number(m.time) || 0) < fiveMin);
    const activeSenders = new Set(fiveMinOthers.map((m) => m && (m.sender || m.user_id || '?'))).size;
    const directUnread = st.unread?.some(m => (!m?.recalled && (m?.address === 'self' || m?.address === 'name' || (!m?.address && m?.quoteTargetIsSelf)))
      && !st.modelSeenSeqs?.has(m.seq));
    const lastAiGap = now - (Number(st.lastAiReplyAt) || 0);
    const recentAi2m = recent.filter((m) => m && m.isSelf && now - (Number(m.time) || 0) < 2 * 60 * 1000).length;
    let hint = '';
    if (directUnread) {
      hint = '有人直接找你，优先回应；其余热闹可以挑着参与。';
    } else if (recentAi2m >= 2) {
      hint = '你刚刚已经连回过好几次了，这轮可以先听。';
    } else if (lastAiGap < 120000) {
      hint = '你刚说过话，先听一会儿；有能接住的话再自然接，不用硬等点名。';
    } else if (aiCount >= 5) {
      hint = '你最近发言偏多，这轮可以少说，但遇到真正想说的仍主动说。';
    } else if (fiveMinOthers.length >= 10 || (fiveMinOthers.length >= 6 && activeSenders >= 3)) {
      hint = `群聊正热（近5分钟${fiveMinOthers.length}条${activeSenders ? `/${activeSenders}人` : ''}在聊），不用逐条关注；听清话题再决定是否参与。`;
    } else if (otherCount >= 10 && aiCount === 0) {
      hint = '群聊很热闹但没叫你，可以插一句有趣的，或只看不说。';
    } else if (otherCount < 3 && aiCount > 0) {
      hint = '群聊有点冷，不要一个人撑场；但有想法时仍可主动抛一句。';
    } else if (aiCount <= 1 && otherCount >= 10) {
      hint = '有想接的话题可以简短参与。';
    }
    const burstText = fiveMinOthers.length ? `；近5分钟群聊 ${fiveMinOthers.length} 条${activeSenders ? `/${activeSenders}人` : ''}` : '';
    return `【参与度参考】你最近 1 小时发言 ${aiCount} 次，群友发言 ${otherCount} 条${burstText}。${hint}`;
  }

  function suggestQuietMsV2(st) {
    const defaultMs = Number(cfg.socialV2?.wait?.defaultQuietMs) || 8000;
    if (!st) return defaultMs;
    const recent = Array.isArray(st.recentMessages) ? st.recentMessages : [];
    const last = [...recent].reverse().find((m) => m && !m.isSelf);
    if (!last) return defaultMs;
    const text = String(last.tail || last.plain || last.text || '').trim();
    if (looksLikeUnfinished(text)) return 12000;
    const burst = recent.filter((m) => m && !m.isSelf && Date.now() - Number(m.time || 0) < 15000).length;
    if (burst >= 3) return 12000;
    return defaultMs;
  }

  function rememberIncoming(st, msg) {
    const recentLimit = Number(cfg.socialV2?.context?.recentLimit) || 100;
    const unreadLimit = Number(cfg.socialV2?.context?.unreadLimit) || 200;
    st.lastUnreadSeq = msg.seq;
    st.lastIncomingAt = Date.now();
    st.preSleepWaitSatisfiedAt = 0;
    st.preSleepWaitObservedAt = 0;
    st.preSleepWaitAccumMs = 0;
    st.recentMessages.push(msg);
    if (st.recentMessages.length > recentLimit) st.recentMessages.splice(0, st.recentMessages.length - recentLimit);
    st.unread.push(msg);
    if (st.unread.length > unreadLimit) rememberEvictedUnreadV2(st, st.unread.splice(0, st.unread.length - unreadLimit));
  }

  function appendSocialV2Message(key, sender, textContent, plainContent, quoteTargetIsSelf, isOwner, messageId, media = [], userId = null, forwardIds = [], targetsOwner = false, address = null, replyId = null, correction = false, mentionedUserIds = []) {
    const st = getSocialV2State(key);
    // ── messageId 去重（幂等入库）────────────────────────────────────────────
    //
    // 上游健康检查、WS 重连、OneBot 网关重试都可能把**同一条**消息再投一次。
    // 不去重时同一条会被入库两次：模型看到重复消息，`unread` 长度虚高，
    // 已读水位（`lastUnreadSeq`）多走一格 —— 而水位一旦被推高就再也回不去，
    // 表现为"这条消息明明看过却算未读"或反之。
    //
    // 只对**有 messageId** 的消息去重（拍一拍等合成的条目 messageId 为 null，
    // 它们本来就可能连续多条内容相同，不能按内容去重）。
    // 用有界 LRU（保留最近 500 个 id）而不是无限 Set，避免长期运行无界增长。
    const msgId = messageId != null && String(messageId) !== '' ? String(messageId) : null;
    const ref = incomingRef(conversationKey(key), msgId);
    if (seenMessageIds.has(ref)) return false;
    seenMessageIds.remember(ref);
    // 存储层的归一化**不能只留 kind/file/url/faceId**：reserved2 的图片/表情工具
    // （findMessageMedia → fetchOneBotImage / fetchMediaData）只从这里的产物取字段。
    // 丢了 emojiId/subType，fetchOneBotImage 的 isSticker 判定为假 ⇒ 市场/收藏表情会先走
    // 必然失败的 get_image、且 emoji_id 推出的 CDN 兜底整条失效（见 extractMediaFromSegments
    // 与「部分表情 20 秒超时」的根因）；丢了 summary，模型只看到「[图片1]」而不是「[表情:给你糖吃]」；
    // kind 被拍平还会让 mface（市场表情）被当成普通图片；视频被拍平成 image 后
    // 会走 acceptImageBuffer（只认 PNG/JPEG/GIF/WebP）⇒ 模型永远「获取失败」看不到视频。
    const safeMedia = Array.isArray(media) ? media.map((m) => {
      const kind = m?.kind === 'face'
        ? 'face'
        : (m?.kind === 'sticker'
          ? 'sticker'
          : ((m?.kind === 'video' || looksLikeVideo(m?.file, m?.url)) ? 'video' : 'image'));
      const item = { kind };
      if (m?.file) item.file = String(m.file);
      if (m?.url) item.url = String(m.url);
      if (m?.name) item.name = String(m.name);
      if (m?.faceId) item.faceId = String(m.faceId);
      if (m?.emojiId) item.emojiId = String(m.emojiId);
      if (m?.summary) item.summary = sanitizeMediaSummary(m.summary);
      if (m?.subType) item.subType = String(m.subType);
      return item;
    }).filter((m) => (m.kind === 'face' ? !!m.faceId : !!(m.file || m.url || m.emojiId))) : [];
    const safeForwardIds = (Array.isArray(forwardIds) ? forwardIds : []).map(sanitizeForwardId).filter(Boolean);
    if (safeForwardIds.length) {
      let set = seenForwardIds.get(key);
      if (!set) {
        set = new Set();
        seenForwardIds.set(key, set);
      }
      for (const fid of safeForwardIds) set.add(fid);
      // 有界：最多保留 1000 个最近见过的 forward id
      if (set.size > 1000) {
        for (const old of set) {
          set.delete(old);
          if (set.size <= 1000) break;
        }
      }
    }
    // 只提示同一发言人的近邻消息，保持原顺序和独立的 seq、引用、已读水位。
    const links = key.startsWith('group:') ? groupLinks(st.recentMessages, {
      replyId, userId, address: address || (quoteTargetIsSelf ? 'self' : null),
      plain: String(plainContent ?? textContent), now: Date.now()
    }) : {};
    const msg = {
      seq: (st.lastUnreadSeq || 0) + 1,
      messageId: msgId,
      ...(address ? { address } : {}),
      ...(correction ? { correction: true } : {}),
      ...links,
      sender,
      userId: userId != null ? String(userId) : null,
      text: truncateText(String(textContent), 200),
      plain: truncateText(String(plainContent ?? textContent), 200),
      tail: truncateTextTail(String(plainContent ?? textContent), 200),
      quoteTargetIsSelf: !!quoteTargetIsSelf,
      ...(mentionedUserIds.length ? { mentionedUserIds } : {}),
      ...(targetsOwner ? { targetsOwner: true } : {}),
      isOwner: !!isOwner,
      ownerLabel: isOwner ? '爸爸（主人）' : '',
      isSelf: false,
      media: safeMedia,
      hasMedia: safeMedia.length > 0,
      forwardIds: safeForwardIds,
      hasForward: safeForwardIds.length > 0,
      time: Date.now()
    };
    rememberIncoming(st, msg);
    chatLatency.mark(key, msg.seq, 'incoming');
    // 合并转发：后台先把聊天记录正文/图片拉下来，唤醒时 0 延迟可用。
    if (safeForwardIds.length > 0) prefetchForward(safeForwardIds);
    refreshTopicMentions(st, String(plainContent ?? textContent ?? ''));
    saveSocialV2State();
    return msg;
  }

  // 二代拍一拍事件写入最近/未读消息流，让 AI 能看到“谁拍了拍谁/拍了拍我”。
  function appendSocialV2Poke(key, { sender, userId, targetId, targetIsSelf, isOwner = false, groupId = null, action = '', suffix = '' }) {
    const st = getSocialV2State(key);
    const actor = String(sender || userId || '未知');
    const target = targetIsSelf ? '你' : (String(targetId || '未知'));
    const actionText = action ? String(action) : '拍了拍';
    const suffixText = suffix ? ` ${String(suffix)}` : '';
    const text = `[拍一拍] ${actor} ${actionText} ${target}${suffixText}`.slice(0, 200);
    const msg = {
      seq: (st.lastUnreadSeq || 0) + 1,
      messageId: null,
      sender: actor,
      userId: userId != null ? String(userId) : null,
      text,
      plain: text,
      tail: text,
      kind: 'poke',
      quoteTargetIsSelf: !!targetIsSelf,
      isOwner: !!isOwner,
      ownerLabel: isOwner ? '爸爸（主人）' : '',
      isSelf: false,
      media: [],
      hasMedia: false,
      forwardIds: [],
      hasForward: false,
      poke: { targetId: targetId != null ? String(targetId) : null, targetIsSelf: !!targetIsSelf, groupId: groupId != null ? String(groupId) : null },
      time: Date.now()
    };
    rememberIncoming(st, msg);
    saveSocialV2State();
    return msg;
  }

  let pendingSendSave;
  function saveSentState() {
    // 只重试本地保存，QQ 已受理的消息不再投递。
    if (saveSocialV2State() === false) saveSocialV2State();
  }

  function recordSentMessagesV2(key, messages, { actionAt, shareSave = false } = {}) {
    const st = getSocialV2State(key);
    const now = Date.now();
    const recentLimit = Number(cfg.socialV2?.context?.recentLimit) || 100;
    const list = Array.isArray(messages) ? messages : [];
    let spoke = false;
    for (let i = 0; i < list.length; i++) {
      // 兼容两种入参：老调用方传纯文本数组；sendMessagesV2 现在传 { text, messageId }，
      // 有了 messageId 才能撤回（这也是本次加撤回时发现的老缺口）。
      const item = list[i];
      const rawText = (item && typeof item === 'object') ? item.text : item;
      const text = redactKnownTokensOnly(String(rawText ?? '')).slice(0, 200);
      if (String(text).trim()) spoke = true;
      const messageId = (item && typeof item === 'object' && item.messageId != null) ? String(item.messageId) : null;
      st.recentMessages.push({
        messageId,
        ...(item?.inReplyToSeq ? { inReplyToSeq: item.inReplyToSeq } : {}),
        sender: '我',
        text,
        plain: text,
        quoteTargetIsSelf: false,
        isOwner: false,
        ownerLabel: '',
        isSelf: true,
        time: Number.isFinite(item?.confirmedAt) ? item.confirmedAt : now
      });
    }
    if (st.recentMessages.length > recentLimit) st.recentMessages.splice(0, st.recentMessages.length - recentLimit);
    // 实际发言才启动「说完没人接」的冷落计时。
    if (spoke) onSelfSpoke(key, now);
    // AI 实际发言/参与了，说明这轮选择“继续回复”，沉睡前观察状态作废；下次想睡需重新走 5 分钟等待。
    st.preSleepWaitSatisfiedAt = 0;
    st.preSleepWaitObservedAt = 0;
    st.preSleepWaitAccumMs = 0;
    if (actionAt == null) {
      saveSocialV2State();
      return;
    }
    st.lastAiReplyAt = actionAt;
    st.lastActionAt = actionAt;
    st.wakeConfig.noActionCount = 0;
    if (!shareSave) return saveSentState();

    // 历史与额度立即可见。同一轮内完成的文字投递共用一份全量快照，各请求等写入后再响应。
    pendingSendSave ??= nextTurn().then(() => {
      pendingSendSave = undefined;
      saveSentState();
    });
    return pendingSendSave;
  }

  function requestedReadThroughSeqV2(st, body, isAgent) {
    if (!Object.prototype.hasOwnProperty.call(body, 'throughSeq')) return isAgent ? readThroughSeqV2(st) : null;
    const seq = body.throughSeq;
    const max = isAgent ? readThroughSeqV2(st) : st.lastUnreadSeq;
    const ceiling = Math.min(max, st.lastUnreadSeq);
    // 【2026-11-13】超过「已展示连续水位」但没超过最后一条：夹取，不再拒绝。
    // 她的意图就是「标已读」，夹取后 ceiling 之后的消息仍在未读队列里（acknowledgeMessagesV2
    // 只删 <= ceiling 的），一条都不会漏；原来直接 400，她得先读 unread 拿正确水位再试一次，
    // 实测白烧两轮（13:00:18 / 13:00:25 两次 904 被拒，第三次改 881 才成功）。
    if (Number.isSafeInteger(seq) && seq >= 0 && seq > ceiling && seq <= st.lastUnreadSeq) {
      const applied = Number.isSafeInteger(ceiling) && ceiling >= 0 ? ceiling : 0;
      st.readClampNote = { requested: seq, applied, kept: Math.max(0, seq - applied) };
      log(`[reserved2] mark_read 水位夹取：请求 ${seq} → 按安全水位 ${applied} 标记（其后 ${seq - applied} 条仍留未读）`);
      return applied;
    }
    if (!Number.isSafeInteger(seq) || seq < 0 || seq > max || seq > st.lastUnreadSeq) {
      // 真正非法的值（非安全整数 / 负数 / 超过最后一条）仍然拒绝：这条是安全不变式——「没展示过的消息不许被确认已读」
      // （智能体只能清掉它真看见的东西；控制台浏览抬高水位后，智能体也必须重读一次）。
      // 但错误里直接带上当前安全水位 + 下一步，省掉"报错→再读 unread→再试"的往返，
      // 实测这类拒绝出现过 4 次，每次都白烧一轮。
      const ceilingOk = Number.isSafeInteger(ceiling) && ceiling >= 0;
      const error = new Error('throughSeq 必须是不超过已展示连续消息水位的非负安全整数；请先读取未读消息并使用返回的 readThroughSeq'
        + (ceilingOk ? `（当前安全水位 readThroughSeq=${ceiling}，立刻用 throughSeq=${ceiling} 重试）` : ''));
      if (ceilingOk) error.readThroughSeq = ceiling;
      error.statusCode = 400;
      error.details = Number.isSafeInteger(ceiling) && ceiling >= 0
        ? { readThroughSeq: ceiling, nextAction: { tool: 'qq_mark_read', args: { throughSeq: ceiling } } }
        : undefined;
      throw error;
    }
    return seq;
  }

  // ── 时间观念（沉睡后醒来最容易犯的错） ────────────────────────────────────
  //
  // 现象（操作者报告 + 会话实证）：AI 沉睡很久后被唤醒，看到一小时前的话仍然当成"刚发的"去接，
  // 甚至抢进早已散场的话题。根因有两层：
  //   ① 模型看到的时间是裸 epoch（`time: 1792294529471`），它根本算不出"这是 38 分钟前"
  //      → 已由 qq-model-view.js 换成 `at`/`ago`；
  //   ② 提示词里**没有任何一条规则**告诉它"旧消息不该按实时对话接"。
  // 这里补第二层：把「现在 / 最新一条多旧 / 唤醒原因那条多旧」算好直接写进去，并给分档规则。
  // 阈值可调（config.json 的 socialV2.wake.staleChatMinutes / staleSilentMinutes）。
  const pad2 = (n) => (n < 10 ? `0${n}` : String(n));

  /** 本地 HH:MM（与消息 at 字段同一口径）。 */
  function localClockText(ms) {
    const d = new Date(Number(ms));
    if (!Number.isFinite(d.getTime())) return '';
    return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }

  function timeSenseCfg() {
    const wake = cfg.socialV2?.wake ?? {};
    const boundedMin = (value, fallback, min, max) => {
      const n = Number(value);
      return Number.isFinite(n) && n >= min ? Math.min(max, Math.round(n)) : fallback;
    };
    const chatMin = boundedMin(wake.staleChatMinutes, 10, 1, 600);
    // 「默认不回」必须不早于「不算实时对话」，否则两档规则会互相打架。
    const silentMin = Math.max(chatMin, boundedMin(wake.staleSilentMinutes, 120, 5, 2880));
    return { chatMin, silentMin };
  }

  function buildTimeSenseLine(st) {
    const now = Date.now();
    const newest = [...(Array.isArray(st.unread) ? st.unread : [])].reverse().find((m) => m && !m.isSelf)
      || [...(Array.isArray(st.recentMessages) ? st.recentMessages : [])].reverse().find((m) => m && !m.isSelf)
      || null;
    if (!newest) return '';
    const ageText = describeAge(newest.time, now);
    if (!ageText) return '';
    const { chatMin, silentMin } = timeSenseCfg();
    const sender = String(newest.sender || '未知');
    const ageMin = Math.max(0, Math.floor((now - Number(newest.time)) / 60000));
    const staleNow = ageMin >= chatMin;
    const tooOld = ageMin >= silentMin;
    const lines = [
      `【时间感：先看消息多旧，再决定怎么开口】现在 ${localClockText(now)}；最新一条来自「${sender}」，是 ${ageText} 之前发的（${localClockText(newest.time)}）。`,
      '- 消息里的 at 是本地时间、ago 是距现在多久；开口前先确认最新那条的 ago，不要凭感觉当成"刚刚"。',
      `- ${chatMin} 分钟以内：正常接，当实时对话。`
    ];
    // 中间档只在两档阈值真的分开时才写：silentMin === chatMin 时写「60～60 分钟」是自相矛盾的废话。
    if (silentMin > chatMin) {
      lines.push(`- ${chatMin}～${silentMin} 分钟：可以接，但别用"刚""哈哈哈刚看到"这类实时语气；先确认这个话题还在不在、对方还在不在。`);
    }
    lines.push(`- 超过 ${silentMin} 分钟：默认不回，直接 qq_mark_read 收尾；只有当那条明确是找你/提问你、而且回答现在仍然有用时才回，并且开头要带时间感（"这条我才看到""过了挺久才看到"）。`);
    if (staleNow) {
      lines.push(`⚠️ 本次属于「旧账」：最新消息已经是 ${ageText} 前，${tooOld ? `超过 ${silentMin} 分钟` : `超过 ${chatMin} 分钟`}。不要用秒回语气，也不要把别人的旧话题当现在的事接。`);
    }
    return `${lines.join('\n')}\n\n`;
  }

  function buildWakeSnapshotV2(key, reason = '') {
    const context = cfg.socialV2?.context ?? {};
    if (context.inlineWakeMessages === false || (!v2ToolEnabled('getUnread') && !v2ToolEnabled('getRecent'))) return null;
    const st = getSocialV2State(key);
    const bounded = (name, fallback, min, max) => {
      const value = Number(context[name] ?? fallback);
      return Number.isFinite(value) ? Math.min(max, Math.max(min, Math.round(value))) : fallback;
    };
    const maxChars = bounded('wakeMaxChars', 12000, 500, 20000);
    const maxUnread = bounded('wakeMessageLimit', 20, 1, 100);
    const maxRecent = bounded('wakeRecentLimit', 4, 0, 20);
    // 一次快照只取一次 now：同一批消息的 ago 必须彼此可比。
    const now = Date.now();
    const unread = unreadMessagesV2(st);
    const newestIncoming = [...unread].reverse()
      .find((m) => m && !m.isSelf) || null;
    const newestAgo = newestIncoming ? describeAge(newestIncoming.time, now) : '';
    const isCatchupSnapshot = /^catchup(?:$|:)/.test(reason);
    const catchupBatch = isCatchupSnapshot
      ? unread.filter((m) => !st.modelSeenSeqs?.has(m.seq)).slice(0, Math.min(20, maxUnread))
      : null;
    const displayedNewestIncoming = (catchupBatch ?? unread.slice(-maxUnread)).slice().reverse()
      .find((m) => m && !m.isSelf) || null;
    const packet = {
      messages: [],
      recent: [],
      // now / newestAgo 让模型不必自己换算：最新一条多旧，直接写在快照头上。
      now: localClockText(now),
      ...(newestAgo ? { newestAgo } : {}),
      ...(isCatchupSnapshot ? {
        catchup: true,
        displayedSeqRange: catchupBatch?.length
          ? [catchupBatch[0].seq, catchupBatch.at(-1).seq] : [],
        displayedNewestAgo: displayedNewestIncoming ? describeAge(displayedNewestIncoming.time, now) : ''
      } : {}),
      unreadCount: unread.length,
      includedUnreadCount: 0,
      readThroughSeq: readThroughSeqV2(st),
      partial: unread.length > 0
    };
    const tryAdd = (field, msg) => {
      const previousThrough = packet.readThroughSeq;
      packet[field].push(compactModelMessage(msg, { now }));
      packet.includedUnreadCount = packet.messages.length;
      packet.readThroughSeq = readThroughSeqV2(st, [...packet.messages, ...packet.recent]);
      packet.partial = packet.messages.length < unread.length;
      if (JSON.stringify(packet).length <= maxChars) return true;
      packet[field].pop();
      packet.includedUnreadCount = packet.messages.length;
      packet.readThroughSeq = previousThrough;
      packet.partial = packet.messages.length < unread.length;
      return false;
    };
    if (v2ToolEnabled('getUnread')) {
      const isCatchup = /^catchup(?:$|:)/.test(reason);
      const batch = isCatchup ? catchupBatch
        : unread.slice(-maxUnread);
      for (const msg of batch) if (!tryAdd('messages', msg)) break;
    }
    if (isCatchupSnapshot) {
      const shownIncoming = packet.messages.slice().reverse().find((m) => m && !m.isSelf) || null;
      packet.displayedSeqRange = packet.messages.length
        ? [packet.messages[0].seq, packet.messages.at(-1).seq] : [];
      packet.displayedNewestAgo = shownIncoming ? describeAge(shownIncoming.time ?? unread.find(m => m.seq === shownIncoming.seq)?.time, now) : '';
    }
    if (v2ToolEnabled('getRecent') && maxRecent > 0) {
      const unreadSeqs = new Set(unread.map((m) => m.seq));
      const recent = st.recentMessages.filter((m) => !Number.isSafeInteger(m.seq) || !unreadSeqs.has(m.seq)).slice(-maxRecent);
      for (const msg of recent.reverse()) if (!tryAdd('recent', msg)) break;
      packet.recent.reverse();
    }
    // 【2026-11-13】之前超出的未读直接蒸发：实测积压 47 条时快照只给 20 条，
    // 剩下 27 条她完全是盲的，被问起来只能装傻。现在显式告诉她「还漏了多少、主要是谁在说」，
    // 并给出取全量的入口（afterSeq 就是当前展示水位）。
    const omitted = unread.length - packet.messages.length;
    if (omitted > 0) {
      const displayed = new Set(packet.messages.map((m) => m.seq));
      const rest = unread.filter((m) => !displayed.has(m.seq));
      const counts = new Map();
      for (const m of rest) {
        const name = String(m?.sender || m?.card || m?.nickname || m?.name || '群友').trim() || '群友';
        counts.set(name, (counts.get(name) || 0) + 1);
      }
      const topTalkers = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3)
        .map(([n, c]) => n + '×' + c).join('、');
      packet.omittedUnreadCount = omitted;
      packet.omittedHint = '另有 ' + omitted + ' 条未读没放进这份快照'
        + (topTalkers ? '（主要在说：' + topTalkers + '）' : '')
        + '。要补看就调 qq_get_unread_messages(afterSeq=' + packet.readThroughSeq + ')，别假装全看过了。';
    }
    // 把「未点名但明显在接别人话」的推断写进模型实际看到的那条消息里。
    // 主人在群里问 Eimy 的追问也会带 isOwner:true，模型容易当成在问自己；
    // 这里补一个结构化收件人提示，和 isOwner（只代表发言人）分开。
    const ordered = Array.isArray(st.recentMessages) ? st.recentMessages : [];
    if (ordered.length) {
      for (const field of ['messages', 'recent']) {
        const views = packet[field].filter(view => view && !view.isSelf);
        if (!views.length) continue;
        const positions = historyBatch(ordered, views.map(view => view.seq));
        for (const [i, view] of views.entries()) {
          const raw = ordered[positions[i] - 1] || view;
          const hint = inferLikelyAddressee(ordered, raw, { now });
          if (!hint) continue;
          view.likelyAddressee = hint.name;
          view.addresseeNote = '此条没 @ 你或引用你：' + (raw.sender || '对方') + ' 在 seq' + hint.viaSeq
            + ' 跟 ' + hint.name + ' 说话，' + hint.name + ' 回了 ' + hint.replies
            + ' 条，本条大概率仍是对 ' + hint.name + ' 说，不是问你；isOwner:true 只代表发言人身份。';
        }
      }
    }
    return packet;
  }

  return {
    appendSocialV2Message, appendSocialV2Poke, recordSentMessagesV2, formatParticipationV2,
    suggestQuietMsV2, autoAckDisplayedV2, requestedReadThroughSeqV2, buildWakeSnapshotV2, buildTimeSenseLine
  };
}
