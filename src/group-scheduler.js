import { initiativeFactor } from './chat-initiative.js';
import { chatBatchMs } from './chat-timing.js';
import * as groupWakePolicy from './group-wake.js';
import { ensureMemoryBucket as memoryBucketOf } from './group-memory.js';
import { unreadMessagesV2, readThroughSeqV2 } from './group-history.js';

const { wakeReasonWithSeq, wakeReasonBase, isDirectedWakeReason, isTimerWakeReason, wakeReasonSeq, wakePriority: wakePriorityV2 } = groupWakePolicy;

// 保留互聊正文和已读水位，只有这些消息时不单独占用一次唤醒。
function contextOnly(m) {
  return m.recalled || m.address === 'declined' ||
    (!m.quoteTargetIsSelf && (m.address === 'other' || m.address === 'discussion'));
}

/** 主动检查的调度间隔：保留默认 30~90 分钟、最小 60 秒，并读取调用时的热更配置。 */
export function computeProactiveCheckDelayV2({ proactive = {}, random = Math.random, boundedTimerDelay } = {}) {
  const min = boundedTimerDelay(Number(proactive.checkIntervalMinMs) || 1800000, 1800000, 60000);
  const max = boundedTimerDelay(Number(proactive.checkIntervalMaxMs) || 5400000, 5400000, min);
  return boundedTimerDelay(Math.floor(min + random() * (max - min)), min, 60000);
}

/** 主动搭话的当前概率与空闲判定：保留默认概率 0.4、15 分钟空闲门槛及各项衰减因子。 */
export function computeProactiveCheckChanceV2({
  proactive = {}, st, key, now = Date.now(), emotionInitiative = () => 0.5
} = {}) {
  const idleThreshold = Number(proactive.idleThresholdMs) || 15 * 60 * 1000;
  const idle = now - (st.lastIncomingAt || 0);
  const probBase = Number(proactive.probability);
  let prob = Math.min(1, Math.max(0, Number.isFinite(probBase) ? probBase : 0.4));
  // 两槽的「想说但没说」都算：主动搭话没有指定槽，哪一槽憋着话都说明她想开口。
  const pendingThoughts = ['owner', 'guest'].reduce((n, scopeName) => {
    const list = memoryBucketOf(st, scopeName).pendingThoughts;
    return n + (Array.isArray(list) ? list.filter((t) => t && (!t.expiresAt || now < Number(t.expiresAt))).length : 0);
  }, 0);
  // 仅调节原有主动窗口，不新增触发器或绕过冷却。
  prob = Math.min(1, prob * (0.5 + emotionInitiative(key, st.recentMessages?.findLast((m) => !m.isSelf && !m.recalled)?.userId)));
  if (pendingThoughts > 0) prob = Math.min(1, prob * 1.4);
  if (st.lastAiReplyAt && now - Number(st.lastAiReplyAt) < 30 * 60 * 1000) prob *= 0.5;
  const hour = new Date(now).getHours();
  if (hour >= 23 || hour < 8) prob *= 0.3;
  const recent = Array.isArray(st.recentMessages) ? st.recentMessages : [];
  const aiCount = recent.filter((m) => m && m.isSelf && now - Number(m.time || 0) < 60 * 60 * 1000).length;
  if (aiCount >= 5) prob *= 0.3;
  prob *= initiativeFactor(recent, { now, kind: key.startsWith('group:') ? 'group' : 'private' });
  return { prob, idle, idleThreshold };
}

export function createGroupScheduler({
  emotionInitiative = () => 0.5,
  cfg, socialV2, getMode, getSocialV2State, saveSocialV2State, ensureWakeableV2,
  isSessionAllowedInCurrentMode, v2ToolEnabled, isConversationBusyV2, busyReasonV2, scopeOwnerFor,
  beforeWake, sendWakePromptV2, boundedTimerDelay, log, setTimeout, clearTimeout, random = Math.random
}) {
  // 唤醒重试计时器：key|reason → timer，防同一条唤醒被反复重投（见 15540 附近）。
  const wakeRetryTimers = new Map();
  // 每个会话当前那把「待唤醒定时器」的重排函数（滑动批量窗口用）。
  // 不能用函数内 const：合并分支在同一次调用的早退路径上就引用它，那时它还在 TDZ 里。
  const pendingWakeArmers = new WeakMap();
  function cancelReplyCheckV2(key) {
    const st = socialV2.conversations.get(key);
    if (!st || !st.replyCheckTimer) return;
    clearTimeout(st.replyCheckTimer);
    st.replyCheckTimer = null;
  }

  function scheduleReplyCheckV2(key) {
    if (cfg.socialV2?.enabled === false) return;
    if (socialV2.paused || getMode() !== 'reserved2') return;
    const st = getSocialV2State(key);
    // 已有真实唤醒/有限睡眠/回复检查在排队时不再重复安排，避免 AI 被连环唤醒。
    if (st.pendingWakeTimer || st.sleepTimer || st.replyCheckTimer) return;
    // 只有「对方在我们最后一条发言之后又说了话」才值得回来检查是否有人回复。
    // 旧逻辑：本回合只要发过消息就无条件排一次回复检查；回复检查唤醒后模型再发一条，又会排下一次，
    // 结果是没人理也一直被唤醒（"一直请求回复"）。没有新的对方发言就不再排。
    const recentAll = Array.isArray(st.recentMessages) ? st.recentMessages : [];
    const lastSelfAt = recentAll.reduce((mx, m) => (m && m.isSelf ? Math.max(mx, Number(m.time) || 0) : mx), 0);
    const lastInboundAt = recentAll.reduce((mx, m) => (m && !m.isSelf && !contextOnly(m) ? Math.max(mx, Number(m.time) || 0) : mx), 0);
    if (!(lastInboundAt > lastSelfAt)) return;
    let delay = boundedTimerDelay(Number(cfg.socialV2?.autoReplyCheckMs) || 30000, 30000, 1000);
    const recent = Array.isArray(st.recentMessages) ? st.recentMessages : [];
    const recentSelf = recent.filter((m) => m && m.isSelf && Date.now() - Number(m.time || 0) < 15000);
    const askedQuestion = recentSelf.some((m) => /[?？吗呢怎么有没有能不能]/.test(String(m.text || m.plain || '')));
    if (askedQuestion) delay = Math.round(delay * 1.5);
    if (recentSelf.length >= 3) delay = Math.round(delay * 1.3);
    delay = boundedTimerDelay(delay, 30000, 1000);
    st.replyCheckTimer = setTimeout(() => {
      st.replyCheckTimer = null;
      void sendWakePromptV2(key, 'replyCheck').catch((error) => log(`[reserved2] replyCheck 唤醒异常 ${key}:`, error?.message ?? error));
    }, delay);
    st.replyCheckTimer.unref?.();
    log(`[reserved2] 已安排回复检查唤醒 ${key}，${Math.round(delay / 1000)}s 后检查`);
  }

  function deferBusyWakeV2(key, st, reason, seq, owner, scope) {
    const base = String(reason).replace(/@seq\d+$/, '');
    if (!Array.isArray(st.pendingWakeReasons)) st.pendingWakeReasons = [];
    const lane = owner === true ? 'owner' : 'guest';
    const incomingSeq = Number.isSafeInteger(seq) && seq > 0 ? seq : 0;
    const pending = st.pendingWakeReasons
      .map((item, index) => ({ item, index }))
      .filter(({ item }) => (item?.owner === true ? 'owner' : 'guest') === lane)
      .at(-1);
    let changed = false;
    if (!pending) {
      st.pendingWakeReasons.push({ reason: base, seq: incomingSeq, owner });
      changed = true;
      log(`[reserved2] 会话繁忙，合并槽位 ${key}（${wakeReasonWithSeq(base, incomingSeq)}，槽=${scope}）`);
    } else {
      const current = pending.item;
      const currentSeq = Number(current.seq) || 0;
      const currentPriority = wakePriorityV2(String(current.reason ?? ''));
      const incomingPriority = wakePriorityV2(base);
      if (incomingSeq <= currentSeq && incomingPriority <= currentPriority) {
        log(`[reserved2] 丢弃重复唤醒 ${key}（槽=${lane}，保留 seq=${currentSeq}）`);
      } else if (incomingPriority < currentPriority) {
        if (incomingSeq > currentSeq) {
          current.seq = incomingSeq;
          current.coalesced = true;
          changed = true;
        }
        log(`[reserved2] 合并最新消息但保留高优先级唤醒 ${key}（槽=${lane}，seq=${incomingSeq}）`);
      } else {
        current.reason = base;
        current.seq = Math.max(currentSeq, incomingSeq);
        current.owner = owner;
        current.coalesced = true;
        changed = true;
        log(`[reserved2] 合并到最新唤醒 ${key}（槽=${lane}，${wakeReasonWithSeq(base, current.seq)}）`);
      }
    }
    if (st.pendingWakeReasons.length > 4) {
      st.pendingWakeReasons.splice(0, st.pendingWakeReasons.length - 4);
      changed = true;
    }
    if (changed) saveSocialV2State();
    return 'queued';
  }

  function scheduleWakeV2(key, reason, trigger = null) {
    if (cfg.socialV2?.enabled === false) return;
    if (socialV2.paused) return;
    if (!isSessionAllowedInCurrentMode(key)) {
      log(`[reserved2] 跳过计划唤醒 ${key}（${reason}）：会话已不在当前模式允许范围内`);
      return;
    }
    const st = getSocialV2State(key);
    // 触发这一轮的那条消息：seq 让她知道「这条是多久前发的」，owner 决定该进管理员槽还是群友槽。
    // 两个都必须随唤醒一路带下去，绝不能在投递时再反查（见 scopeOwnerFor 顶部注释）。
    const triggerSeq = Number.isSafeInteger(trigger?.seq) && trigger.seq > 0 ? trigger.seq : (Number(st.lastUnreadSeq) || 0);
    const triggerOwner = typeof trigger?.owner === 'boolean' ? trigger.owner : undefined;
    const directedGroup = key.startsWith('group:') && isDirectedWakeReason(reason);
    const message = triggerSeq ? st.recentMessages?.findLast(m => m.seq === triggerSeq && !m.recalled && !m.isSelf) : null;
    const queueBatchMs = groupWakePolicy.batchWindowMsOf(st.wakeConfig);
    // 裁剪意图需要给媒体队列留出合并时间，沿用原定向窗口。
    const adaptiveMs = wakeReasonBase(reason) === 'videoClip' ? queueBatchMs
      : chatBatchMs({ key, reason, message, baseMs: queueBatchMs, recent: st.recentMessages ?? [], now: Date.now() });
    const directedBatchMs = Math.min(adaptiveMs, groupWakePolicy.DIRECTED_BATCH_MS);
    if (st.pendingWakeTimer) {
      let pendingChanged = false;
      // 合并窗口内已有待发送唤醒：按优先级升级最终原因，避免先概率后 @ 却仍按概率唤醒。
      const cur = st.pendingWakeReason || reason;
      const pendingDirectedGroup = key.startsWith('group:') && isDirectedWakeReason(cur);
      // 升级规则（点名优先于优先级，同档时主人赢）在 src/group-wake.js，窗口语义留在这里。
      if (groupWakePolicy.shouldUpgradePendingWake({
        pendingReason: cur,
        newReason: reason,
        pendingDirected: pendingDirectedGroup,
        directed: directedGroup,
        pendingOwner: st.pendingWakeTrigger?.owner === true,
        owner: triggerOwner === true
      })) {
        st.pendingWakeReason = reason;
        st.pendingWakeTrigger = { seq: triggerSeq, owner: triggerOwner };
        pendingChanged = true;
        log(`[reserved2] 合并窗口内升级唤醒原因 ${key}: ${cur} -> ${reason}`);
      }
      // 【滑动批量窗口】2026-11-01：以前合并只升级原因、不延长定时器 —— 群里节奏一快，
      // 她就被第一条消息叫醒，等生成完回来话题已经翻页，表现就是「看错话、回错话」。
      // 现在窗口内每来一条就往后滑 2 秒，总时长封顶 min(3 倍基础窗口, 基础+12s)，
      // 让她在最热闹的时候别抢跑，等这一波稍微落定再开口。
      try {
        const arm = pendingWakeArmers.get(st);
        if (st.pendingWakeTimer && typeof arm === 'function') {
          // 群里持续来消息时，点名也要尽快交给模型。保留原先更早的投递时点。
          if (key.startsWith('group:') && isDirectedWakeReason(st.pendingWakeReason)) {
            if (directedGroup && st.pendingWakeDueAt > Date.now() + directedBatchMs) {
              arm(directedBatchMs);
              pendingChanged = true;
            }
            if (pendingChanged) saveSocialV2State();
            return;
          }
          // 私聊补充按最后一句的完整度收束，避免每句都多等两秒。
          if (reason === 'private' && st.pendingWakeReason === 'private' && message) {
            const remaining = st.pendingWakeStartedAt + Math.min(2 * queueBatchMs, 6500) - Date.now();
            st.pendingWakeTrigger = { seq: triggerSeq, owner: triggerOwner };
            arm(Math.max(1, Math.min(remaining, adaptiveMs)));
            saveSocialV2State();
            return;
          }
          // 滑动窗口的封顶公式在 group-wake.js：每来一条 +2 秒，总长封顶 min(3×基础, 基础+12s)。
          const slide = groupWakePolicy.slideBatchDelayMs({
            baseMs: groupWakePolicy.batchWindowMsOf(st.wakeConfig),
            initialMs: st.pendingWakeInitialMs || 0,
            extends: st.pendingWakeExtends || 0,
            elapsedMs: Math.max(0, Date.now() - (st.pendingWakeStartedAt || Date.now()))
          });
          st.pendingWakeExtends = slide.extends;
          arm(slide.delayMs);
          pendingChanged = true;
          log(`[reserved2] 批量窗口滑动 ${key}：${Math.round(slide.delayMs / 1000)}s`);
        }
      } catch (e) { log(`[reserved2] 批量窗口滑动失败 ${key}：${(e && e.message) || e}`); }
      if (pendingChanged) saveSocialV2State();
      return;
    }
    // 这一枪该进哪个槽：先用入站带下来的 owner，没有再用 reason 里的 @seq 反查。
    const schedScope = (typeof triggerOwner === 'boolean' ? triggerOwner : scopeOwnerFor(key, reason)) ? 'owner' : 'guest';
    if (isConversationBusyV2(key, st, schedScope)) {
      if ((directedGroup || (reason === 'private' && message && adaptiveMs <= 1400)) && cfg.socialV2?.steerWhileBusy !== false) {
        void sendWakePromptV2(key, wakeReasonWithSeq(reason, triggerSeq), { forcedOwner: triggerOwner, seq: triggerSeq }).catch(error => {
          log(`[插话] ${key} 唤醒失败: ${error?.message ?? error}`);
        });
      } else {
        deferBusyWakeV2(key, st, reason, triggerSeq, triggerOwner, schedScope);
      }
      return;
    }
    cancelReplyCheckV2(key); // 真实唤醒已接管，取消普通回复检查，避免 30s 后再补一刀
    if (st.sleepTimer) {
      clearTimeout(st.sleepTimer);
      st.sleepTimer = null;
    }
    st.pendingWakeReason = reason;
    st.pendingWakeTrigger = { seq: triggerSeq, owner: triggerOwner };
    // trigger.delayMs 允许调用方覆盖批量窗口（补看退避用），仍受 1s~1h 边界约束。
    const requestedDelay = Number(trigger?.delayMs);
    const configuredBatchMs = Number.isFinite(requestedDelay) && requestedDelay > 0
      ? groupWakePolicy.boundedDelayMs(requestedDelay, queueBatchMs, groupWakePolicy.BATCH_MIN_MS)
      : adaptiveMs;
    // 群里的点名不能被批量窗口拖住：点名类唤醒最多等 2 秒。
    const batchMs = groupWakePolicy.directedBatchMs(configuredBatchMs, directedGroup);
    st.pendingWakeStartedAt = Date.now();
    st.pendingWakeInitialMs = batchMs;
    st.pendingWakeExtends = 0;
    const firePendingWake = () => {
      st.pendingWakeTimer = null;
      pendingWakeArmers.delete(st);
      const finalReason = st.pendingWakeReason || reason;
      const trig = st.pendingWakeTrigger || null;
      st.pendingWakeReason = null;
      st.pendingWakeTrigger = null;
      const withSeq = wakeReasonWithSeq(finalReason, trig?.seq);
      void sendWakePromptV2(key, withSeq, { forcedOwner: trig?.owner }).catch((error) => {
      log(`[reserved2] 计划唤醒异常 ${key}:`, error?.message ?? error);
      // 【补偿重试】2026-11-01：异常不能把这一枪永久吞掉。那天 NL bug 让群里一条 @ 永远没人接，
      // 重启后也不会自动补——唤醒是事件驱动，没有持久队列，投不出去就彻底没了。
      // 这里只补一次、15 秒后重投，且按 key|reason 去重，异常风暴下也不会滚雪球。
      try {
        const stamp = `${key}|${withSeq}`;
        if (wakeRetryTimers.has(stamp)) return;
        const timer = setTimeout(() => {
          wakeRetryTimers.delete(stamp);
          if (getMode() !== 'reserved2' || socialV2.paused) return;
          log(`[reserved2] 唤醒补偿重试 ${key}（${withSeq}）`);
          void sendWakePromptV2(key, withSeq, { forcedOwner: trig?.owner }).catch((error2) => {
            log(`[reserved2] 唤醒补偿失败 ${key}:`, error2?.message ?? error2);
          });
        }, 15000);
        timer?.unref?.();
        wakeRetryTimers.set(stamp, timer);
      } catch { /* 补偿失败不影响主流程 */ }
    });
    };
    const armPendingWake = (ms) => {
      if (st.pendingWakeTimer) clearTimeout(st.pendingWakeTimer);
      st.pendingWakeDueAt = Date.now() + ms;
      st.pendingWakeTimer = setTimeout(firePendingWake, ms);
      // 与其它 per-conversation 定时器保持一致：别让一个待唤醒定时器把进程钉住不退出。
      st.pendingWakeTimer.unref?.();
      return ms;
    };
    pendingWakeArmers.set(st, armPendingWake);
    armPendingWake(batchMs);
    saveSocialV2State();
    log(`[reserved2] 计划唤醒 ${key}（${reason}），${Math.round(batchMs / 1000)}s 后发送`);
  }

  /**
   * 回合结束后补发「繁忙期间暂存」的唤醒原因。
   *
   * 两类原因必须分开处理：
   *   · 点名类（@/名字/私聊/拍一拍）必须补发：标读只证明看过，不代表回应过；
   *     普通关键词/提问/概率类仍只在 unread 包含对应 seq 时补发；
   *   · 定时器类（timeout/replyCheck/proactiveCheck/bootstrap/admin）与未读水位无关：
   *     那一轮很可能已经把未读全部标读，用 unread 判断会让「到点唤醒」被静默吞掉 ——
   *     timeout 时 sleepTimer 已被清空，结果是会话停在「sleepUntil 已过期、无任何定时器」。
   */
  function replayPendingWakeReasonsV2(key) {
    const st = getSocialV2State(key);
    if (!Array.isArray(st.pendingWakeReasons) || !st.pendingWakeReasons.length) return null;
    const item = st.pendingWakeReasons.shift();
    if (!item || typeof item !== 'object') return st.pendingWakeReasons.length ? replayPendingWakeReasonsV2(key) : null;
    if (isTimerWakeReason(item.reason)) {
      if (wakeReasonBase(item.reason) === 'timeout') {
        log(`[reserved2] ${key} 补收繁忙期间到期的潜水定时器`);
        setupSleepTimerV2(key);
      } else if (wakeReasonBase(item.reason) === 'replyCheck') {
        log(`[reserved2] ${key} 补排繁忙期间的回复检查`);
        scheduleReplyCheckV2(key);
      } else if (wakeReasonBase(item.reason) === 'proactiveCheck') {
        // 主动机会有周期性重排，错过一次可接受（也不该在回合结束时立刻补一刀）。
        log(`[reserved2] ${key} 繁忙期间的主动机会已过期，跳过补发`);
      } else {
        log(`[reserved2] ${key} 补发繁忙期间积压的唤醒：${item.reason}`);
        scheduleWakeV2(key, item.reason, { seq: item.seq, owner: item.owner });
      }
      return { reason: item.reason, action: 'timer' };
    }
    // 【2026-11-10 漏看修复】原来这里看的是「unread 里还有没有 ≥ 这条 seq 的消息」，
    // 但回合结束时常常已经把未读全部标读（readThroughSeq 推过去），于是这条被判成
    // 「已被当前回合处理」直接跳过 —— 实际她根本没看见。改用真正投递水位判断：
    // 只有「这条比已投递的最新唤醒还新」才说明它是回合期间新到的、没进过她眼里。
    const stillRelevant = Number(item.seq) > Number(st.maxDeliveredSeq || 0);
    const directed = isDirectedWakeReason(item.reason);
    // 【2026-11-10 重复唤醒修复】定向唤醒（私聊/点名）原来无条件补发，标读拦不住它：
    // 同一条旧私聊会被反复 shift→scheduleWake→又入队，几分钟内连叫好几轮。
    // 现在记一份「已经补发过的 seq」，同一条只补一次。
    const replayed = Array.isArray(st.replayedWakeSeqs) ? st.replayedWakeSeqs.map(Number) : [];
    const alreadyReplayed = replayed.includes(Number(item.seq));
    // 【2026-11-10 再收一层】光防「重复补发」不够：一条早就投递过、甚至已经标读的旧消息，
    // 第一次补发照样会把她叫醒。seq 落在「已投递水位」或「已读水位」之下就算处理过。
    const seqNum = Number(item.seq) || 0;
    // 【2026-11-12 修·漏读】原来这里用 lastReadThroughSeq 判「处理过」。
    // 但 mark_read 不带 throughSeq 的 legacy 分支会把 lastReadThroughSeq 推到 lastUnreadSeq，
    // 于是轮中新到、她压根没见过的消息（尤其是 @）被误判成「已处理」直接跳过。
    // 判据改成两件事：这条她真的在提示词里见过（modelSeenSeqs），或者它不超过已投递的唤醒水位。
    const seenSet = st.modelSeenSeqs instanceof Set ? st.modelSeenSeqs : new Set(st.modelSeenSeqs || []);
    const alreadyHandled = seqNum > 0 && (seenSet.has(seqNum) || seqNum <= Number(st.maxDeliveredSeq || 0));
    if (!alreadyHandled && (stillRelevant || (directed && !alreadyReplayed))) {
      if (!alreadyReplayed) {
        st.replayedWakeSeqs = [...replayed, Number(item.seq)].slice(-40);
      }
      log(`[reserved2] ${key} 补发繁忙期间积压的唤醒：${item.reason}@seq${item.seq}`);
      scheduleWakeV2(key, item.reason, { seq: item.seq, owner: item.owner });
      return { reason: item.reason, action: 'replayed' };
    }
    log(`[reserved2] ${key} 繁忙期间唤醒 ${item.reason}@seq${item.seq} 已被当前回合处理，跳过补发`);
    if (st.pendingWakeReasons.length) return replayPendingWakeReasonsV2(key);
    return { reason: item.reason, action: 'skipped' };
  }

  /**
   * 回合结束后补看「这一轮跑的过程中新到、模型完全没机会看到」的消息。
   *
   * 现象（爸爸 2026-11-01 报告）：她画一张图要 40~120 秒，回来就「看不到下面的信息」，
   * 要么接着旧话题往下说，要么干脆没反应。
   *
   * 根因有两层，缺一不可：
   *   ① 繁忙期间只有**满足唤醒条件**的那几条会进 pendingWakeReasons
   *      （replayPendingWakeReasonsV2 只处理这一批），普通发言只是躺在 unread 里；
   *   ② 模型收尾时按规范要调 qq_mark_read，一标读那些消息就再也浮不上来了。
   * 于是她要等到下一次唤醒（可能是几十分钟后的 timeout）才「看见」，而那时话题早散了。
   *
   * 修法：只要未读缓冲里还有「没在提示词里展示过」的消息，就排一次短延迟的补看唤醒
   * （reason='catchup'）。它不是新的唤醒源——补看回合会把展示过的标 seen、把确认过的
   * 推进水位，剩下的继续递减，不会自激。
   */
  function scheduleCatchupWakeV2(key) {
    // 快照截断修复后不再需要 startSeq：判据改成「未读缓冲里没展示过的都算」。
    if (cfg.socialV2?.enabled === false || socialV2.paused) return null;
    if (getMode() !== 'reserved2') return null;
    if (!isSessionAllowedInCurrentMode(key)) return null;
    const st = getSocialV2State(key);
    const seqs = new Set();
    // 【2026-11-10 漏看修复】旧逻辑只补「比 startSeq 新的」，可快照有 wakeMessageLimit/wakeMaxChars
    // 上限，截断后剩下的那些 seq 比 startSeq 小、却从没进过她的提示词 —— 它们永远不会被补。
    // 判据改成「还在 unread 里 + 在已确认水位之后 + 没在 modelSeenSeqs 里」：
    // 快照装下的会被标 seen，装不下的下一轮继续补，直到标读或清空。
    if (!v2ToolEnabled('getUnread')) return null;
    const buffered = unreadMessagesV2(st);
    const seen = st.modelSeenSeqs instanceof Set ? st.modelSeenSeqs : new Set(st.modelSeenSeqs || []);
    const acked = readThroughSeqV2(st);
    for (const m of buffered) {
      if (!m || !Number.isSafeInteger(m.seq) || m.seq <= 0) continue;
      if (m.seq <= acked) continue;
      if (seen.has(m.seq)) continue;
      seqs.add(m.seq);
    }
    if (!seqs.size || (key.startsWith('group:') && !buffered.some(m => m && seqs.has(m.seq) && !contextOnly(m)))) {
      if (st.catchupNeeded) { st.catchupNeeded = false; saveSocialV2State(); }
      return null;
    }
    // Older unseen messages go first so the contiguous read cursor can advance.
    const ordered = [...seqs].sort((a, b) => a - b);
    const capped = ordered.slice(0, 20);
    const wasRequested = st.catchupNeeded;
    st.catchupNeeded = true;
    const lastSeq = Math.max(...capped);
    if (ordered.length > capped.length) log(`[reserved2] ${key} 待补看 ${ordered.length} 条，本轮先补最早 20 条`);
    log(`[reserved2] ${key} 本回合期间新到 ${capped.length} 条未展示消息（到 seq${lastSeq}），排一次补看唤醒`);
    // 【2026-11-13 修·catchup 死循环】水位没推进时不能按 10 秒的批量窗口重排：
    // 她醒来 10 秒就结束（没调 wait/mark_read）→ 水位不动 → 判未收尾被重置 → 立刻再排，
    // 于是每 10 秒一轮空转，永远来不及调用等待工具。连续未推进就指数退避 1/3/10/30 分钟。
    const ackedNow = readThroughSeqV2(st);
    const stalledBefore = wasRequested && ackedNow <= (Number(st.catchupLastAckSeq) || 0);
    st.catchupLastAckSeq = ackedNow;
    const stall = stalledBefore ? Math.min(4, (Number(st.catchupStallCount) || 0) + 1) : 0;
    st.catchupStallCount = stall;
    // 【2026-11-14 修·退避不落盘】上面那处 saveSocialV2State() 发生在这三个字段赋值之前，
    // 结果 catchupLastAckSeq / catchupStallCount 从来没写进 social-v2.json（实测恒为 None），
    // 重启即归零、退避失效，11-13 的防死循环修复等于空转。这里补一次落盘。
    saveSocialV2State();
    const backoffTable = [0, 60000, 180000, 600000, 1800000];
    // 【2026-11-14 六次修】她还没看过的消息不能按「她没读」来惩罚：退避最长 1 分钟，
    // 免得 3/10/30 分钟的退避把新消息一直压着（实测 15:25:44 就退避了 1 分钟）。
    const hasUnshownForBackoff = (Number(st.lastUnreadSeq) || 0) > ackedNow;
    const backoffMs = hasUnshownForBackoff
      ? Math.min(60000, backoffTable[stall] || 0)
      : (backoffTable[stall] || 0);
    if (backoffMs > 0) {
      log(`[reserved2] ${key} 补看连续 ${stall} 次未推进水位（${ackedNow}），退避 ${Math.round(backoffMs / 60000)} 分钟后重排`);
    }
    // A rejected/skipped wake can be scheduled again by the social tick.
    st.catchupRetryAt = Date.now() + Math.max(60000, backoffMs);
    scheduleWakeV2(key, 'catchup', { seq: lastSeq, delayMs: backoffMs || undefined });
    return { count: capped.length, seq: lastSeq };
  }

  function setupSleepTimerV2(key) {
    const existing = socialV2.conversations.get(key);
    if (existing?.sleepTimer) {
      clearTimeout(existing.sleepTimer);
      existing.sleepTimer = null;
    }
    if (cfg.socialV2?.enabled === false || !isSessionAllowedInCurrentMode(key)) return;
    const st = getSocialV2State(key);
    cancelReplyCheckV2(key);
    if (socialV2.paused) return;
    const wc = st.wakeConfig;
    if (!wc || wc.infinite || !wc.sleepUntil) return;
    const until = Date.parse(wc.sleepUntil);
    if (!Number.isFinite(until)) return;
    const delay = until - Date.now();
    if (delay <= 0) {
      void sendWakePromptV2(key, 'timeout').catch((error) => log(`[reserved2] 睡眠到期唤醒异常 ${key}:`, error?.message ?? error));
      return;
    }
    // Node setTimeout 超过 2^31-1ms 会按 1ms 触发；远未来定时器先等一小段后重新续期，
    // 而不是提前唤醒。这里刻意用 100 秒级的小步长（而不是 24 天的上限）：
    // 每次续期都会用 Date.now() 重新算剩余时间，系统时钟被校正/跳变时能很快纠正过来。
    const MAX_TIMEOUT_MS = 100009;
    if (delay > MAX_TIMEOUT_MS) {
      st.sleepTimer = setTimeout(() => {
        st.sleepTimer = null;
        setupSleepTimerV2(key);
      }, MAX_TIMEOUT_MS);
      st.sleepTimer.unref?.();
      log(`[reserved2] 设置远未来有限潜水定时器 ${key}，首段 ${Math.round(MAX_TIMEOUT_MS / 1000)} 秒后续期`);
      return;
    }
    st.sleepTimer = setTimeout(() => {
      st.sleepTimer = null;
      void sendWakePromptV2(key, 'timeout').catch((error) => log(`[reserved2] 睡眠到期唤醒异常 ${key}:`, error?.message ?? error));
    }, delay);
    st.sleepTimer.unref?.();
    log(`[reserved2] 设置有限潜水定时器 ${key}，剩余 ${Math.round(delay / 1000)}s`);
  }

  function scheduleProactiveCheckV2(key) {
    if (cfg.socialV2?.proactive?.enabled === false) return;
    if (socialV2.paused || getMode() !== 'reserved2') return;
    if (!isSessionAllowedInCurrentMode(key)) return;
    const st = getSocialV2State(key);
    if (st.proactiveTimer) return;
    const delay = computeProactiveCheckDelayV2({
      proactive: cfg.socialV2?.proactive ?? {},
      random,
      boundedTimerDelay
    });
    let timer;
    timer = setTimeout(() => {
      // 旧定时器/已取消的定时器不能清掉后来新排的定时器，也不能借回调复活已删除或已替换的会话。
      if (st.proactiveTimer !== timer) return;
      st.proactiveTimer = null;
      if (!socialV2.conversations || socialV2.conversations.get(key) !== st) return;
      // 定时器到点时重新检查开关、暂停、模式与权限；热更关闭后不再触发也不再续排。
      if (cfg.socialV2?.proactive?.enabled === false) return;
      if (socialV2.paused || getMode() !== 'reserved2') return;
      if (!isSessionAllowedInCurrentMode(key)) return;
      ensureWakeableV2(st, { key });
      if (!socialV2.conversations || socialV2.conversations.get(key) !== st) return;
      const { prob, idle, idleThreshold } = computeProactiveCheckChanceV2({
        proactive: cfg.socialV2?.proactive ?? {},
        st,
        key,
        now: Date.now(),
        emotionInitiative
      });
      if (idle >= idleThreshold && random() < prob && !isConversationBusyV2(key, st, scopeOwnerFor(key, 'proactiveCheck') ? 'owner' : 'guest')) {
        void sendWakePromptV2(key, 'proactiveCheck').catch((error) => log(`[reserved2] proactive 唤醒异常 ${key}:`, error?.message ?? error));
      }
      scheduleProactiveCheckV2(key);
    }, delay);
    st.proactiveTimer = timer;
    st.proactiveTimer.unref?.();
    log(`[reserved2] 已安排主动机会检查 ${key}，约 ${Math.round(delay / 60000)}min 后`);
  }

  function beginWakeV2(key, st, reason, opts, earlyScopeOwner) {
    const earlyScope = earlyScopeOwner ? 'owner' : 'guest';
    // 唤醒频率硬限制：超限则**延后重试**，不能直接丢弃。直接 return 的后果：
    //   · timeout 唤醒时 setupSleepTimerV2 已经清空 sleepTimer，丢弃后这个会话会停在
    //     「infinite=false、sleepUntil 已过期、没有任何定时器」的静默态，除非重启或
    //     主动机会兜底（默认 30~90 分钟）才可能恢复；
    //   · @/提问被丢弃则要等下一条消息才可能再唤醒。
    // 重试仍然遵守限频（等到窗口腾出位置），只是把「这一枪」补回来。
    const now = Date.now();
    // 【2026-11-13 修·@ 被限流压住】定向唤醒（@/名字/拍一拍/私聊）是「有人明确找她」，
    // 不能跟 catchup/probability 这些旁路唤醒抢同一个额度桶。实测 17:43-17:45：

    // 群聊一小时聊满 20 次后，atMention 被连续 8 次挡回，被 @ 了两分钟一声不吭。
    // 现在两个桶分开计：定向走 maxDirected*，普通仍按 maxWake*。
    const directedWake = isDirectedWakeReason(reason);
    let maxPerMinute = directedWake
      ? (Number(cfg.socialV2?.wake?.maxDirectedPerMinute) || 10)
      : (Number(cfg.socialV2?.wake?.maxWakePerMinute) || 0);
    const maxPerHour = directedWake
      ? (Number(cfg.socialV2?.wake?.maxDirectedPerHour) || 60)
      : (Number(cfg.socialV2?.wake?.maxWakePerHour) || 0);
    if (!Array.isArray(st.directedWakeTimes)) st.directedWakeTimes = [];
    const wakeTimesForLimit = directedWake ? st.directedWakeTimes : (st.wakeTimes || []);
    // 高频追问不能用完整分钟的点名额度。只对同人连续追问预留最后一个名额。
    if (maxPerMinute >= 3 && wakeReasonBase(reason) === 'followup') {
      const seq = wakeReasonSeq(reason);
      const target = st.recentMessages?.find(m => m.seq === seq);
      if (target?.userId && st.recentMessages.some(m => m.seq < seq && !m.recalled && !m.isSelf &&
          m.userId === target.userId && now - m.time < 60000)) maxPerMinute--;
    }
    const recentMinute = wakeTimesForLimit.filter((t) => now - t < 60000).length;
    const recentHour = wakeTimesForLimit.filter((t) => now - t < 3600000).length;
    // 【2026-11-13】控制台/管理员手动唤醒（reason=admin）是人工干预，不该被自动唤醒的
    // 配额挡住：刚才「让她把群里没回的消息回了」就卡在 catchup 额度满、被延后重试。
    const manualWake = /^admin\b/i.test(String(reason ?? ''));
    if (!manualWake && ((maxPerMinute > 0 && recentMinute >= maxPerMinute) || (maxPerHour > 0 && recentHour >= maxPerHour))) {
      if (opts.requireDelivery) return { status: 'skipped' };
      let retryAfterMs = 0;
      if (maxPerMinute > 0 && recentMinute >= maxPerMinute) {
        const times = wakeTimesForLimit.filter((t) => now - t < 60000).sort((a, b) => a - b);
        if (times.length) retryAfterMs = Math.max(retryAfterMs, 60000 - (now - times[0]) + 500);
      }
      if (maxPerHour > 0 && recentHour >= maxPerHour) {
        const times = wakeTimesForLimit.filter((t) => now - t < 3600000).sort((a, b) => a - b);
        if (times.length) retryAfterMs = Math.max(retryAfterMs, 3600000 - (now - times[0]) + 500);
      }
      // 每次只等一小段（最长 60s）：小时级限频不会一次性睡满一小时而错过中途可用的窗口。
      const waitMs = Math.min(60000, Math.max(1000, Math.round(retryAfterMs) || 5000));
      const bucket = directedWake ? 'directed' : 'ordinary';
      const lane = `${bucket}:${earlyScope}`;
      const retries = st.rateLimitRetries ??= new Map();
      const prev = retries.get(lane);
      const seq = wakeReasonSeq(reason);
      // 各槽、各额度桶独立等候；同一槽合并时优先保留更明确、更新的触发。
      if (!prev || wakePriorityV2(reason) >= wakePriorityV2(prev.reason) && seq >= prev.seq) {
        if (prev) clearTimeout(prev.timer);
        const due = Math.min(prev?.due ?? Infinity, now + waitMs);
        const item = { reason, seq, due, timer: null, owner: earlyScopeOwner === true };
        item.timer = setTimeout(() => {
          if (retries.get(lane) !== item) return;
          retries.delete(lane);
          if (!isTimerWakeReason(reason) && !isDirectedWakeReason(reason) && !st.unread?.length) return;
          if (!isTimerWakeReason(reason) && seq > 0 && st.modelSeenSeqs?.has?.(seq)) return;
          void sendWakePromptV2(key, reason, { ...opts, forcedOwner: earlyScopeOwner }).catch((error) => log(`[reserved2] 限频重试唤醒异常 ${key}:`, error?.message ?? error));
        }, Math.max(1, due - now));
        item.timer.unref?.();
        retries.set(lane, item);
        saveSocialV2State();
      }
      log(`[reserved2] 唤醒频率超限，${Math.round(waitMs / 1000)}s 后重试 ${key}（${reason}）`);
      return { status: 'queued' };
    }
    // 活跃群可能没有连续三分钟的空档。下一轮唤醒提交前也检查一次。
    beforeWake(key);
    // 忙碌或限频时保留本轮观察进度，开始新一轮时才重置。
    st.preSleepWaitSatisfiedAt = 0;
    st.preSleepWaitObservedAt = 0;
    st.preSleepWaitAccumMs = 0;
    cancelReplyCheckV2(key);
    const wakeTime = now;
    const wakeBucket = directedWake ? (st.directedWakeTimes || (st.directedWakeTimes = [])) : (st.wakeTimes || (st.wakeTimes = []));
    wakeBucket.push(wakeTime);
    if (st.wakeTimes.length > 200) st.wakeTimes = st.wakeTimes.slice(-200);
    if (st.directedWakeTimes && st.directedWakeTimes.length > 200) st.directedWakeTimes = st.directedWakeTimes.slice(-200);
    // 无论提前唤醒还是超时唤醒，都清理有限潜水定时器与 sleepUntil，避免状态残留/重复唤醒
    const prevSleepUntil = st.wakeConfig.sleepUntil;
    const hadFiniteSleep = !st.wakeConfig.infinite && !!prevSleepUntil && Number.isFinite(Date.parse(prevSleepUntil));
    if (st.sleepTimer) {
      clearTimeout(st.sleepTimer);
      st.sleepTimer = null;
    }
    st.wakeConfig.sleepUntil = null;
    st.wakeConfig.lastWakeAt = now;
    st.wakeConfig.wakeCount = (st.wakeConfig.wakeCount || 0) + 1;
    st.lastWakeReason = reason;
    saveSocialV2State();
    function rollback() {
      const bucket = directedWake ? st.directedWakeTimes : st.wakeTimes;
      const idx = bucket.lastIndexOf(wakeTime);
      if (idx >= 0) bucket.splice(idx, 1);
      if (hadFiniteSleep) {
        st.wakeConfig.sleepUntil = prevSleepUntil;
        st.wakeConfig.infinite = false;
      }
      saveSocialV2State();
      if (hadFiniteSleep) setupSleepTimerV2(key);
    }

    function delivered() {
      // 【2026-11-10 漏看修复】记下这次真正投递出去的唤醒水位。
      // 补发判定改用这个水位，而不是「还有没有未读」：回合结束时她往往已经
      // 把未读标读了，但标读 ≠ 看过——回合期间新到的消息只会进 pendingWakeReasons，
      // 它们的 seq 一定大于这个水位，必须补发；而她这一轮自己的触发消息 seq 等于
      // 水位，自然不会被重复补一刀。
      const deliveredSeq = wakeReasonSeq(reason) || Number(opts?.seq) || 0;
      if (deliveredSeq > Number(st.maxDeliveredSeq || 0)) {
        st.maxDeliveredSeq = deliveredSeq;
        saveSocialV2State();
      }
      // 真正投递后才取消已被消费的同槽重试。普通唤醒和另一个槽不能冲掉点名。
      const lane = `${directedWake ? 'directed' : 'ordinary'}:${earlyScope}`;
      const retry = st.rateLimitRetries?.get(lane);
      if (retry && ((retry.seq > 0 && retry.seq === deliveredSeq)
          || (lane.startsWith('ordinary:') && wakeReasonBase(retry.reason) === 'timeout' && hadFiniteSleep))) {
        clearTimeout(retry.timer);
        st.rateLimitRetries.delete(lane);
      }
    }
    return { rollback, delivered };
  }

  function cancelPendingWakeV2(st) {
    if (!st) return;
    pendingWakeArmers.delete(st);
    if (st.pendingWakeTimer) clearTimeout(st.pendingWakeTimer);
    st.pendingWakeTimer = null;
    st.pendingWakeReason = null;
    st.pendingWakeTrigger = null;
    saveSocialV2State();
  }

  function clearSocialV2Timers(key) {
    for (const [stamp, timer] of wakeRetryTimers) {
      if (stamp.startsWith(key + '|')) {
        clearTimeout(timer);
        wakeRetryTimers.delete(stamp);
      }
    }
    const st = socialV2.conversations.get(key);
    if (!st) return;
    // 清空路径不在这里单独落盘：下面统一清理后只保存一次。
    pendingWakeArmers.delete(st);
    if (st.pendingWakeTimer) clearTimeout(st.pendingWakeTimer);
    st.pendingWakeTimer = null;
    st.pendingWakeReason = null;
    st.pendingWakeTrigger = null;
    if (st.sleepTimer) {
      clearTimeout(st.sleepTimer);
      st.sleepTimer = null;
    }
    if (st.replyCheckTimer) {
      clearTimeout(st.replyCheckTimer);
      st.replyCheckTimer = null;
    }
    if (st.proactiveTimer) {
      clearTimeout(st.proactiveTimer);
      st.proactiveTimer = null;
    }
    for (const retry of st.rateLimitRetries?.values() || []) clearTimeout(retry.timer);
    st.rateLimitRetries?.clear();
    if (Array.isArray(st.pendingWakeReasons)) st.pendingWakeReasons.length = 0;
    st.restartWakes = [];
    st.dispatchingWakes?.clear();
    saveSocialV2State();
  }

  return {
    beginWakeV2, cancelPendingWakeV2, scheduleWakeV2, scheduleCatchupWakeV2, replayPendingWakeReasonsV2, setupSleepTimerV2,
    scheduleProactiveCheckV2, clearSocialV2Timers, scheduleReplyCheckV2, cancelReplyCheckV2, deferBusyWakeV2
  };
}
