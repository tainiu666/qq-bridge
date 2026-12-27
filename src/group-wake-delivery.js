import { chatLatency } from './chat-observer.js';

export function createGroupWakeDelivery(deps) {
  const {
    cfg, socialV2, isSessionAllowedInCurrentMode, log, getSocialV2State, scopeOwnerFor,
    isConversationBusyV2, wakeReasonSeq, isDirectedWakeReason, steerBusySessionV2, wakeReasonWithSeq,
    canonicalV2Key, deferBusyWakeV2, beginWakeV2, slotKeyForScope, baseKeyOfConv, pendingWakeKeyOf,
    pendingWakeKeys, armPendingWakeLease, deliverPrompt, syncSessionTitle, disarmPendingWakeLease,
  } = deps;

  async function sendWakePromptV2(key, reason, opts = {}) {
    if (cfg.socialV2?.enabled === false) return 'skipped';
    if (deps.currentMode !== 'reserved2' || socialV2.paused) return 'skipped';
    if (!isSessionAllowedInCurrentMode(key)) {
      log(`[reserved2] 跳过唤醒 ${key}（${reason}）：会话已不在当前模式允许范围内`);
      return 'skipped';
    }
    const st = getSocialV2State(key);
    // 槽判定提前：判忙、日志、投递都用同一个槽，不能判忙按基键、投递按槽。
    const earlyScopeOwner = scopeOwnerFor(key, reason, opts.forcedOwner);
    const earlyScope = earlyScopeOwner ? 'owner' : 'guest';
    // 防重入：如果该会话已经有一个 DSH turn 在进行中（AI 正在思考/调用工具），
    // 或已有排队/在途 prompt，则不再投递新的候选唤醒，避免“思维链进行中又塞入一个 question 唤醒”。
    if (opts.requireDelivery && !deps.dshReady) return 'skipped';
    if (isConversationBusyV2(key, st, earlyScope)) {
      if (opts.recovery || opts.review) return 'skipped';
      const seq = wakeReasonSeq(reason) || opts.seq || st.lastUnreadSeq || 0;
      if (isDirectedWakeReason(reason) && cfg.socialV2?.steerWhileBusy !== false) {
        const token = st.agentToken;
        chatLatency.mark(key, seq, 'wake');
        if (await steerBusySessionV2(key, wakeReasonWithSeq(reason, seq), earlyScope)) {
          chatLatency.mark(key, seq, 'dispatched', st);
          return 'delivered';
        }
        if (deps.currentMode !== 'reserved2' || socialV2.paused || cfg.socialV2?.enabled === false ||
            !isSessionAllowedInCurrentMode(key) ||
            socialV2.conversations.get(canonicalV2Key(key) ?? key) !== st || st.agentToken !== token) return 'skipped';
      }
      // 插话请求期间旧回合可能刚结束。此时按普通唤醒投递，避免进一个没人再取的暂存队列。
      if (isConversationBusyV2(key, st, earlyScope)) {
        if (opts.requireDelivery) return 'skipped';
        return deferBusyWakeV2(key, st, reason, seq, opts.forcedOwner, earlyScope);
      }
      if (seq > 0 && (st.modelSeenSeqs?.has(seq) || seq <= (Number(st.maxDeliveredSeq) || 0))) return 'skipped';
    }
    // 定时器触发后，建会话、离线排队、展开媒体都可能跨过重启。
    // 只保存有原消息的普通唤醒，静默检查、手动调用不转为自动任务。
    const seq = wakeReasonSeq(reason);
    const track = seq > 0 && !opts.requireDelivery && !opts.silent;
    if (track) {
      st.dispatchingWakes ??= new Map();
      st.dispatchingWakes.set(seq, { reason, seq, owner: earlyScopeOwner, due: Date.now() });
      if (st.dispatchingWakes.size > 20) st.dispatchingWakes.delete(st.dispatchingWakes.keys().next().value);
    }
    const wake = beginWakeV2(key, st, reason, opts, earlyScopeOwner);
    if (wake.status) {
      if (track) st.dispatchingWakes.delete(seq);
      return wake.status;
    }
    if (track) chatLatency.mark(key, seq, 'wake');
    const wakeScopeOwner = earlyScopeOwner;
    const promptText = '';
    log(`[reserved2] 唤醒 ${slotKeyForScope(baseKeyOfConv(key), earlyScope)}（${reason}）`);
    // 在途标记按槽记：群聊的 @/关键词唤醒不会被别的槽挡住。
    const wakeSlotKey = pendingWakeKeyOf(key, earlyScope);
    try {
      pendingWakeKeys.add(wakeSlotKey);
      armPendingWakeLease(wakeSlotKey);
      const wakeScope = wakeScopeOwner ? 'owner' : 'guest';
      // 【2026-11-13】支持静默唤醒：只把她叫醒补看/补上下文，本回合的输出不往 QQ 转发。
      // 用于「积压几十条未读、但不想让群里看到她刷一串回复」。
      const result = await deliverPrompt(key, promptText, { wakeReason: reason, scope: wakeScope, requireDelivery: opts.requireDelivery, silent: opts?.silent === true,
        ...(opts.recovery ? { recovery: opts.recovery } : {}),
        ...(opts.review ? { review: opts.review } : {}) });
      // 唤醒这一刻最清楚「这个槽现在是谁、哪个人格」，顺手把 GUI 里的会话标题同步过去。
      syncSessionTitle(key, wakeScopeOwner, earlyScope);
      if (result?.ok === false || result?.skipped) {
        if (track) st.dispatchingWakes.delete(seq);
        pendingWakeKeys.delete(wakeSlotKey);
        disarmPendingWakeLease(wakeSlotKey);
        wake.rollback();
        log(`[reserved2] 唤醒投递被拒 ${key}: ${result.error || '未知错误'}`);
        return result.skipped ? 'skipped' : 'failed';
      } else if (result?.queued || result?.retried) {
        // 入队而非真正在途：保留 pendingWakeKeys，等 DSH 恢复后真正投递的 turn/end 再触发收尾保护；
        // 不能在这里删除，否则补投的唤醒回合会丢失“未设置唤醒配置”的安全兜底。
        log(`[reserved2] 唤醒已入队 ${key}（${reason}），等待 DSH 恢复后补投`);
        return 'queued';
      } else {
        if (track) st.dispatchingWakes.delete(seq);
        wake.delivered();
        return 'delivered';
      }
    } catch (error) {
      if (track) st.dispatchingWakes.delete(seq);
      pendingWakeKeys.delete(wakeSlotKey);
      disarmPendingWakeLease(wakeSlotKey);
      wake.rollback();
      log(`[reserved2] 唤醒投递失败 ${key}: ${error?.message ?? error}`);
      return 'failed';
    }
  }

  return { sendWakePromptV2 };
}
