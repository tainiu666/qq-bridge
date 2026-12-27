import { blockReply, normalizeReplyTasks } from './context-ledger.js';
import { replyEvidence } from './context-evidence.js';
import { TTL_MS, reviewBudget, reviewHint } from './context-budget.js';
import { pickReplyReview } from './context-picker.js';
import { matchReplyTasks, replyOutcome } from './context-outcome.js';

export function restoreReplyTasks(raw, now = Date.now()) {
  return normalizeReplyTasks(raw, now).map(t =>
    t.status === 'sending' ? { ...t, status: 'unknown' } :
    t.status === 'waiting' && t.attempts ? { ...t, status: 'abandoned' } : t);
}

function transition(tasks, status, now = Date.now()) {
  for (const t of tasks) Object.assign(t, { status, updatedAt: now });
}

function terminal(task, st) {
  return { answered: 'confirmed', cancelled: 'cancelled', missing: 'abandoned' }[replyEvidence(task, st)];
}

export function reconcileReplies(st, save, { finished = false, now = Date.now() } = {}) {
  if (!st?.replyTasks?.length) return;
  const tasks = st.replyTasks.filter(t => now - t.at < TTL_MS || t.status === 'sending');
  let changed = tasks.length !== st.replyTasks.length;
  for (const t of tasks) {
    if (t.status !== 'waiting' && t.status !== 'failed') continue;
    const status = terminal(t, st) || (finished && t.status === 'waiting' && t.attempts ? 'abandoned' : null);
    if (status) {
      transition([t], status, now);
      changed = true;
    }
  }
  if (changed) {
    st.replyTasks = tasks;
    save();
  }
}

// 只在真实发送受阻时登记，不保存或自动重放拟发送的正文。
export function noteBlocked(st, error, save, now = Date.now()) {
  const targetSeq = error.reread?.targetSeq;
  const target = st.recentMessages?.find(m => m.seq === targetSeq && !m.isSelf);
  if (!target || target.recalled || ['declined','other','discussion'].includes(target.address)) return;
  const updateSeq = error.updateSeq;
  st.replyTasks = blockReply(st.replyTasks, { targetSeq, updateSeq, owner: !!target.isOwner }, now);
  const task = st.replyTasks.find(t => t.targetSeq === targetSeq);
  if (!task || task.status !== 'waiting') return;
  const stop = error.cancelled ? 'cancelled' : terminal(task, st);
  if (stop) transition([task], stop, now);
  if (stop || task.blocks >= 3 || task.attempts) {
    error.message = stop ? '整批未发。原问题已被拒绝、撤回、取消、已答或无法核实。禁止补发。'
      : '整批未发。停止本轮连续重试，不要绕过引用或重复发送。由桥接核对待答问题。';
  }
  save();
}

function closed(reason) {
  return Object.assign(new Error('整批未发。' + reason + '不要换目标或去掉引用重试。'), { code: 'qq_reply_closed' });
}

// 提交前先落盘。若进程在发送期间中断，恢复时只能视为回执未知。
export function reserveReplies(st, audience, save, now = Date.now()) {
  if (!st.replyTasks?.length) return [];
  reconcileReplies(st, save, { now });
  const ids = matchReplyTasks(st.replyTasks, audience, st.recentMessages);
  const tasks = st.replyTasks.filter(t => ids.includes(t.targetSeq));
  if (tasks.some(t => !['waiting','failed'].includes(t.status))) {
    throw closed('此目标已处理、已放弃或回执不明。');
  }
  if (!tasks.length) return [];
  transition(tasks, 'sending', now);
  if (save() === false) {
    transition(tasks, 'failed', now);
    throw closed('状态保存失败，已停止本次发送。');
  }
  return ids;
}

export function releaseReservation(st, ids, error, save) {
  if (!ids.length) return;
  transition(st.replyTasks.filter(t => ids.includes(t.targetSeq) && t.status === 'sending'),
    error.code === 'qq_context_changed' ? 'waiting' : 'cancelled');
  save();
}

export function settleReplies(st, ids, results, audience, save) {
  if (!st.replyTasks?.length) return;
  const status = replyOutcome(results);
  if (ids.length) {
    transition(st.replyTasks.filter(t => ids.includes(t.targetSeq)), status);
    save();
  } else if (!audience?.seq && !audience?.targetSeq && !audience?.quoteId && status !== 'failed') {
    // 无引用发送不能作为成功证据。只处理能唯一定位的待答项。
    const pending = st.replyTasks.filter(t => t.status === 'waiting' && (!audience?.userId ||
      st.recentMessages.some(m => m.seq === t.targetSeq && String(m.userId) === String(audience.userId))));
    if (pending.length === 1) {
      transition(pending, 'unknown');
      save();
    }
  }
}

export function prepareReview(st, save, now = Date.now()) {
  reconcileReplies(st, save, { now });
  if (!st.replyTasks?.length || st.pendingCatchup?.length) return null;
  function pick(at) {
    const replyTasks = st.replyTasks.flatMap(t => {
      const budget = reviewBudget(t, at);
      return budget.exhausted ? [] : [{ ...t, due: budget.due }];
    });
    return pickReplyReview({ ...st, replyTasks }, at);
  }
  const task = pick(now);
  if (!task) return null;
  const token = st.agentToken;
  const head = st.lastUnreadSeq;
  return {
    state: st, owner: task.owner,
    hint: reviewHint(task) + (replyEvidence(task, st) === 'seen' ? '已展示补充。' : '先补读。') +
      '用可用的近期或未读消息工具核对原问题、后续和自己的发言。原文不全、归属不清或回执不明均停止。确需回复时用 targetSeq 指向原问题，最多一次。不要把核对过程发到群里。',
    claim(at = Date.now()) {
      const live = st.replyTasks?.find(t => t.targetSeq === task.targetSeq);
      if (st.agentToken !== token || st.lastUnreadSeq !== head || st.pendingCatchup?.length ||
          !live || live.updateSeq !== task.updateSeq || pick(at)?.targetSeq !== task.targetSeq || terminal(live, st)) return false;
      live.attempts = 1;
      if (save() !== false) return true;
      live.attempts = 0;
      return false;
    }
  };
}
