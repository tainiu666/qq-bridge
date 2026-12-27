import { planWakeRecovery } from './wake-recovery.js';

// 指标模块在完整部署里一定存在；离线回归只带核心模块时退化为空实现，
// 不能因为观测模块缺席导致提示队列无法加载、进而无法验收恢复逻辑。
let chatLatency = { mark() {} };
let defaultQueueMetrics = {
  enqueue() { return null; },
  start() { return null; },
  finish() {},
  cancelWaiting() {},
};
try { ({ chatLatency } = await import('./chat-observer.js')); } catch {}
try { ({ defaultQueueMetrics } = await import('./queue-metrics.js')); } catch {}

export function createMessagePromptQueue(deps) {
  const {
    isSessionAllowedInCurrentMode, socialV2, cfg, releasePendingWakeKey, disarmPendingWakeLease,
    slotKeyForScope, baseKeyOfConv, queued, QUEUE_MAX, log, ensureSession, enqueueForRetry,
    getSocialV2State, wakeReasonSeq, buildWakePromptSafeV2, buildWakeSnapshotV2, v2ToolEnabled,
    usesCompactGroupWakeV2, isDirectedWakeReason, scopeOwnerFor, groupOwnerOpeningV2, hotTrendHint,
    withSlangContext, resolveMediaList, forwardHintsForWake, isCurrentSession, social, submitBridgePrompt,
    shouldAuditKey, SENSITIVE_RE, reportTurnFailure, canonicalV2Key, noteModelMessagesV2,
    saveSocialV2State, auditAndSend, mdToPlain, promptQueues,
  } = deps;
  // 共享队列监测只记录数值聚合，不保存消息或会话标识。
  const metrics = deps.metrics ?? defaultQueueMetrics;

  // 只有「请求肯定还没到 DSH」的错误才允许自动重排；连接超时、读响应失败等
  // 可能是 DSH 已经接单后断线，重投会制造重复回合，必须按未确认处理。
  function definitelyNotSubmitted(error) {
    if (error?.definitelyNotSubmitted === true || error?.preSend === true) return true;
    const code = String(error?.code ?? error?.cause?.code ?? '');
    if (['ECONNREFUSED', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH', 'ERR_INVALID_URL'].includes(code)) return true;
    return /当前模式不允许会话|投递前会话已重置或权限已变化/.test(String(error?.message ?? ''));
  }

  // 实际的 DSH prompt 投递（不再直接对外暴露，统一走 promptQueues 串行队列）。
  async function deliverPromptNow(key, promptText, opts = {}) {
    if (!isSessionAllowedInCurrentMode(key)) throw new Error(`当前模式不允许会话 ${key}`);
    // Recheck queued wakes at dispatch time: no model call while paused/disabled
    // and no reserved2 prompt leaking into an ordinary chat after a mode switch.
    const wakeBlocked = () => opts.wakeReason && (deps.currentMode !== 'reserved2' || socialV2.paused || cfg.socialV2?.enabled === false);
    const skipWake = () => {
      releasePendingWakeKey(key);
      disarmPendingWakeLease(slotKeyForScope(baseKeyOfConv(key), opts?.scope ?? 'guest'));
      return { ok: true, skipped: true };
    };
    if (wakeBlocked()) return skipWake();
    if (!deps.dshReady) {
      if (opts.requireDelivery) return skipWake();
      const items = queued.get(key) ?? [];
      if (items.length >= QUEUE_MAX) {
        items.shift();
        log(`队列满（${QUEUE_MAX}），丢弃最旧消息 (${key})`);
      }
      items.push({ promptText, farewell: !!opts.farewell, silent: !!opts.silent, media: opts.media ?? [], wakeReason: opts.wakeReason, scope: opts?.scope ?? 'guest', at: Date.now() });
      queued.set(key, items);
      return { ok: true, queued: true };
    }
    let sessionId;
    try {
      sessionId = await ensureSession(key, opts?.scope ?? 'guest');
    } catch (error) {
      if (String(error?.message ?? error).includes('会话创建期间已重置')) {
        if (opts.requireDelivery) return skipWake();
        enqueueForRetry(key, promptText, { ...opts, scope: opts?.scope ?? 'guest' });
        return { ok: true, retried: true };
      }
      throw error;
    }
    let wakeState;
    let wakeToken;
    let wakeSnapshot;
    let bootstrapDelivery = false;
    if (opts.wakeReason) {
      if (wakeBlocked()) return skipWake();
      // Build only after session creation: retries may rotate the token, and an
      // offline queue may have received more messages since this wake was queued.
      wakeState = getSocialV2State(key);
      wakeToken = wakeState.agentToken;
      bootstrapDelivery = (!wakeState.bootstrapSent || wakeState.needsSessionBootstrap === true);
      const seq = wakeReasonSeq(opts.wakeReason);
      const promptReason = bootstrapDelivery ? (seq ? `bootstrap@seq${seq}` : 'bootstrap')
        : /^bootstrap(?:@seq\d+)?$/.test(opts.wakeReason) ? 'admin' : opts.wakeReason;
      const forcedOwner = typeof opts.scope === 'string' ? opts.scope === 'owner' : null;
      promptText = buildWakePromptSafeV2(key, promptReason, forcedOwner);
      if (opts.review) promptText += '\n【上下文拦截复核】' + opts.review.hint;
      wakeSnapshot = buildWakeSnapshotV2(key, opts.wakeReason);
      if (wakeSnapshot) {
        promptText += `\n\n【本次消息快照】\n${JSON.stringify(wakeSnapshot)}\n以上消息已提供，无需重复查询；catchup=true 时 messages 是尚未展示的一批消息，可能早于全队列最新消息。不能把全局 newestAgo 当成本批消息时间；先按 displayedSeqRange 和 displayedNewestAgo 识别本批时间，再用 qq_get_unread_messages(afterSeq=readThroughSeq) 继续读取。partial=true 时用 qq_get_unread_messages(afterSeq=readThroughSeq) 继续读取。先处理当前消息${v2ToolEnabled('waitMessages') ? '；回复前如需确认后续补充，用 qq_wait_for_messages(purpose="reply") 补足短静默，已安静够久会立即返回，不要先长等' : ''}。收尾只确认你已处理的 readThroughSeq（本地 seq，非 QQ messageId），传给 qq_mark_read 或 qq_set_wake_config 的 throughSeq；新到消息留待处理。`;
      }
      if (!opts.silent && usesCompactGroupWakeV2(key, promptReason) && isDirectedWakeReason(promptReason) && scopeOwnerFor(key, opts.wakeReason, forcedOwner)) {
        promptText += `\n\n${groupOwnerOpeningV2()}`;
      }
    }
    // 热榜：每 30 分钟后台刷新，这里同步取缓存（拿不到就是空串，不阻塞唤醒）。
    const compactGroup = usesCompactGroupWakeV2(key, opts.wakeReason);
    const trendHint = compactGroup ? '' : hotTrendHint();
    if (trendHint) promptText += trendHint;
    // 查证提醒：她最大的短板是"看到但不认识"，这句话每轮都带上，成本很低。
    if (!compactGroup) promptText += '\n【查证提醒】遇到不认识的角色/人名/作品/术语/梗：先判断要不要查；要查就用 mcp__web-search-safe__web_search 搜"作品名 + 角色名"这种整词组合（别只丢两个字），必要时再 web_fetch 打开页面看正文。名字拿不准就问群友"这是哪个角色"，不要编。';
    let content = [{ type: 'text', text: withSlangContext(promptText, key, opts) }];
    if (Array.isArray(opts.media) && opts.media.length > 0) {
      const imageParts = await resolveMediaList(opts.media);
      content = [{ type: 'text', text: withSlangContext(promptText, key, opts) }, ...imageParts];
    }
    // 合并转发：正文自动展开进提示词，里面的图片直接作为 image 部分附上。
    // 这样她不需要先调 qq_get_forward_msg 就能看懂群友转发的聊天记录并接话。
    if (opts.wakeReason) {
      try {
        const fwd = await forwardHintsForWake(getSocialV2State(key));
        if (fwd.texts.length || fwd.media.length) {
          log(`[转发] 唤醒展开 ${key}：${fwd.texts.length} 段聊天记录 / ${fwd.media.length} 张图`);
        }
        if (fwd.texts.length && content[0] && content[0].type === 'text') {
          content[0] = { type: 'text', text: `${content[0].text}\n\n${fwd.texts.join('\n\n')}` };
        }
        if (fwd.media.length > 0) {
          const fwdParts = await resolveMediaList(fwd.media);
          if (fwdParts.length > 0) content = [...content, ...fwdParts];
        }
      } catch (error) {
        log(`[转发] 唤醒前展开异常 ${key}: ${error?.message ?? error}`);
      }
    }
    // 媒体解析成功后再标记退场，避免解析异常时残留退场标记。
    if (!isCurrentSession(slotKeyForScope(key, opts?.scope ?? 'guest'), sessionId)) throw new Error('投递前会话已重置或权限已变化');
    // 建会话和准备媒体期间可能已经标读、撤回或切换会话。只在提交前认领一次。
    let claimed;
    if (wakeState && !opts.recovery && wakeState.dispatchingWakes?.delete(wakeReasonSeq(opts.wakeReason))) {
      saveSocialV2State();
    }
    // 把本次认领但没送达的唤醒放回列表尾部并退避；只恢复仍存在的同 seq 项，
    // 且要求会话 token / 状态对象没在提交期间被替换，避免污染新会话。
    const restoreClaimed = (delayMs) => {
      if (!claimed || !Array.isArray(claimed) || claimed.length === 0) return;
      if (socialV2.conversations.get(canonicalV2Key(key)) !== wakeState
          || wakeState.agentToken !== wakeToken) return;
      const list = Array.isArray(wakeState.restartWakes) ? wakeState.restartWakes : (wakeState.restartWakes = []);
      const due = Date.now() + delayMs;
      for (const item of claimed) {
        if (!list.some(other => other && other.seq === item.seq)) list.push({ ...item, due });
      }
      saveSocialV2State();
    };
    if (opts.recovery) {
      const { state, seq, owner } = opts.recovery;
      if (wakeBlocked() || !deps.dshReady || !isSessionAllowedInCurrentMode(key) ||
          state !== wakeState || socialV2.conversations.get(canonicalV2Key(key)) !== state ||
          state.agentToken !== wakeToken || state.pendingWakeTimer) return skipWake();
      const { keep, next } = planWakeRecovery(state);
      if (!next || next.seq !== seq || next.owner !== owner || next.reason + '@seq' + seq !== opts.wakeReason) return skipWake();
      // 同一快照里的多个待唤醒序号只提交一次。不能把未展示的其它任务一并清掉。
      const covered = new Set([seq]);
      for (const msg of wakeSnapshot?.messages ?? []) covered.add(msg.seq);
      for (const msg of wakeSnapshot?.recent ?? []) covered.add(msg.seq);
      claimed = keep.filter(item => covered.has(item.seq));
      state.restartWakes = keep.filter(item => !covered.has(item.seq));
      // 先确认移除已落盘。请求抛错时 DSH 可能已经接单，只有明确拒绝才可重新排队。
      if (saveSocialV2State() === false) {
        state.restartWakes = keep;
        return skipWake();
      }
    }
    if (opts.review && (wakeBlocked() || !deps.dshReady || !isSessionAllowedInCurrentMode(key) ||
        wakeState !== opts.review.state || socialV2.conversations.get(canonicalV2Key(key)) !== wakeState ||
        wakeState.agentToken !== wakeToken || !opts.review.claim())) return skipWake();
    if (opts.farewell) social.exitingSessions.add(sessionId);
    let accepted;
    try {
      accepted = await submitBridgePrompt(sessionId, content, opts);
    } catch (error) {
      if (claimed) {
        if (definitelyNotSubmitted(error)) {
          restoreClaimed(60000);
          log(`[reserved2] 恢复唤醒提交前失败，已重新排队 seq=${opts.recovery.seq}: ${error?.message ?? error}`);
        } else {
          log(`[reserved2] 恢复唤醒提交结果未确认，停止自动重投 seq=${opts.recovery.seq}`);
        }
      }
      if (opts.farewell) social.exitingSessions.delete(sessionId);
      throw error;
    }
    if (!accepted.result.ok) {
      if (claimed && !wakeBlocked() && isSessionAllowedInCurrentMode(key)) {
        restoreClaimed(60000);
      }
      if (opts.farewell) social.exitingSessions.delete(sessionId);
      const errText = `${accepted.result.error.code}: ${accepted.result.error.message}`;
      const safeErrText = shouldAuditKey(key) && SENSITIVE_RE.test(errText) ? '（含敏感信息，已隐藏）' : errText;
      await reportTurnFailure(key, 'error', { message: errText }, !opts.silent);
      return { ok: false, error: safeErrText };
    }
    if (wakeState && isCurrentSession(slotKeyForScope(key, opts?.scope ?? 'guest'), sessionId)
        && socialV2.conversations.get(canonicalV2Key(key)) === wakeState
        && wakeState.agentToken === wakeToken) {
      if (!opts.silent) chatLatency.mark(key, wakeReasonSeq(opts.wakeReason), 'dispatched', wakeState);
      // Acceptance grants visibility, never acknowledgement. New arrivals and
      // rejected/stale deliveries must not be cleared by an old cursor.
      if (wakeSnapshot) {
        const messages = [...wakeSnapshot.messages, ...wakeSnapshot.recent];
        noteModelMessagesV2(wakeState, messages);
        // Receipts keep delivered entries out of later catchup prompts. Keep their
        // bodies and media handles until acknowledgement so tools can resolve them.
      }
      if (bootstrapDelivery) {
        wakeState.bootstrapSent = true;
        wakeState.needsSessionBootstrap = false;
      }
      if (wakeSnapshot || bootstrapDelivery) saveSocialV2State();
    }
    if (accepted.result.value.command?.text && !opts.silent && deps.currentMode !== 'reserved2') {
      if (opts.farewell) social.exitingSessions.delete(sessionId);
      await auditAndSend(key, mdToPlain(accepted.result.value.command.text));
    } else if (accepted.result.value.command?.text && opts.silent && opts.farewell) {
      social.exitingSessions.delete(sessionId);
    }
    // command=true：斜杠命令已直接回结果，调用方不要把它当成普通提问再发 ack。
    return { ok: true, command: Boolean(accepted.result.value.command) };
  }

  // 每个 QQ 会话串行投递 DSH prompt，保证 turn 完成顺序与提交顺序一致，
  // 从而让 [SILENT]、摘要静默、退场标记都能准确匹配到自己的 turn。
  function deliverPrompt(key, promptText, opts = {}) {
    return new Promise((resolve, reject) => {
      const qkey = slotKeyForScope(key, opts && opts.scope);
      let entry = promptQueues.get(qkey);
      if (!entry) {
        entry = { queue: [], running: false };
        promptQueues.set(qkey, entry);
      }
      const queueHandle = metrics.enqueue('message-prompt');
      entry.queue.push({ key, promptText, opts, resolve, reject, queueHandle });
      processPromptQueue(qkey);
    });
  }

  async function processPromptQueue(qkey) {
    const entry = promptQueues.get(qkey);
    if (!entry || entry.running) return;
    const item = entry.queue.shift();
    if (!item) {
      if (entry.queue.length === 0) promptQueues.delete(qkey);
      return;
    }
    entry.running = true;
    const execution = item.queueHandle ? metrics.start(item.queueHandle) : null;
    let outcome = 'success';
    try {
      const result = await deliverPromptNow(item.key ?? qkey, item.promptText, item.opts);
      item.resolve(result);
      if (result && result.ok === false) outcome = 'failure';
    } catch (error) {
      outcome = 'failure';
      item.reject(error);
    } finally {
      if (execution) metrics.finish(execution, outcome);
      entry.running = false;
      if (promptQueues.get(qkey) === entry) {
        if (entry.queue.length) processPromptQueue(qkey);
        else promptQueues.delete(qkey);
      }
    }
  }

  function drainPromptQueue(key, errorMsg) {
    // 队列已按槽分离（管理员/群友），清理时要把同源的槽队列一起排空，
    // 否则 reset 之后旧槽队列仍挂着 item，会拿到过期的 resolve。
    const targets = [key];
    for (const scope of ['guest']) {
      const slot = slotKeyForScope(key, scope);
      if (slot !== key && !targets.includes(slot)) targets.push(slot);
    }
    for (const k of targets) {
      const entry = promptQueues.get(k);
      if (!entry) continue;
      for (const item of entry.queue) {
        if (item.queueHandle) metrics.cancelWaiting(item.queueHandle);
        item.reject(new Error(errorMsg));
      }
      entry.queue = [];
      promptQueues.delete(k);
    }
  }

  function drainAllPromptQueues(errorMsg) {
    for (const [, entry] of promptQueues) {
      for (const item of entry.queue) {
        if (item.queueHandle) metrics.cancelWaiting(item.queueHandle);
        item.reject(new Error(errorMsg));
      }
    }
    promptQueues.clear();
  }

  return { deliverPrompt, deliverPromptNow, drainPromptQueue, drainAllPromptQueues };
}
