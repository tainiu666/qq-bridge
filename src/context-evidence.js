// replyEvidence：只读、纯函数，从群聊状态里核对回复任务的证据。
// 任务统一字段：{targetSeq,updateSeq,owner,at,updatedAt,blocks,attempts,status}；
// 本函数只消费 targetSeq/updateSeq/owner，其余字段由主会话维护。
const CANCEL_RE = /(取消|算了|不用回|不用答|不用理|不用管|不用了|不必回|不必答|别回|别答|别理|别管|别说了|不要回|不要答|不需要|不问了|没事了|忽略|撤回|拒绝|cancel|never\s*mind|nevermind|ignore|reject|refuse)/i;
const NEGATED_RE = /(别|不要|不用|不必|无需|没必要)\s*(取消|撤回|拒绝|算了|忽略)/;

const isCancelText = (m) => {
  if (m.address === 'other' || m.address === 'discussion') return false;
  const text = (m.plain || m.text || '').trim();
  if (NEGATED_RE.test(text) || /[?？]/u.test(text)) return false;
  const clauses = text.split(/[，,。!！、]+/u).filter(Boolean);
  return clauses.length > 0 && clauses.every(part =>
    /^(?:谢谢|多谢)$/u.test(part.trim()) ||
    CANCEL_RE.test(part) && /^(?:那就|你|请)?(?:取消|算了|不用[回答理管]?|不必[回答]|别[回答理管说]|不要[回答]|不需要|不问|没事|忽略|撤回|拒绝|cancel|never\s*mind|ignore|reject|refuse)(?:了|吧|啦)?$/i.test(part.trim()))
    && CANCEL_RE.test(text);
};

const refOf = (m) => {
  const n = Number(m?.inReplyToSeq);
  return Number.isSafeInteger(n) && n > 0 ? n : 0;
};

const sameSpeaker = (target, m, taskOwner) => {
  if (!m || m.isSelf) return false;
  if (target.userId != null && m.userId != null) return String(target.userId) === String(m.userId);
  const speakerIsOwner = target.isOwner != null ? target.isOwner : taskOwner;
  return speakerIsOwner === true && m.isOwner === true;
};

export function replyEvidence(task, recent) {
  if (!task || typeof task !== 'object' || !recent || typeof recent !== 'object') return 'missing';
  const { targetSeq, updateSeq } = task;
  if (!Number.isSafeInteger(targetSeq) || targetSeq <= 0) return 'missing';
  if (!Number.isSafeInteger(updateSeq) || updateSeq <= targetSeq) return 'missing';

  // 合并 recentMessages / unread / pendingCatchup；有 seq 的按 seq 去重合并，无 seq 的机器人消息另存。
  const bySeq = new Map();
  const seqless = [];
  for (const list of [recent.recentMessages, recent.unread, recent.pendingCatchup]) {
    if (!Array.isArray(list)) continue;
    for (const msg of list) {
      if (!msg || typeof msg !== 'object') continue;
      const seq = msg.seq;
      if (Number.isSafeInteger(seq) && seq > 0) {
        const prev = bySeq.get(seq) || {};
        const merged = { ...prev };
        for (const [k, v] of Object.entries(msg)) if (v !== undefined) merged[k] = v;
        merged.recalled = !!(prev.recalled || msg.recalled);
        bySeq.set(seq, merged);
      } else if (msg.isSelf === true) {
        seqless.push(msg);
      }
    }
  }
  const all = [...[...bySeq.values()].sort((a, b) => a.seq - b.seq), ...seqless];
  const target = bySeq.get(targetSeq) || null;
  const update = bySeq.get(updateSeq) || null;
  const updateSameSpeaker = !!(target && update && sameSpeaker(target, update, task.owner));

  // 机器人明确引用原目标或同人补充的回复（无 seq 的机器人消息也可）。
  let lastSelf = null;
  for (const m of all) {
    if (m.isSelf !== true) continue;
    const ref = refOf(m);
    if (ref === targetSeq || (updateSameSpeaker && ref === updateSeq)) lastSelf = m;
  }

  // 撤回/取消：目标或补充被撤回、本人最后一条引用回复被撤回、原发言人明确取消或拒绝。
  if (target?.recalled || update?.recalled) return 'cancelled';
  if (lastSelf?.recalled) return 'cancelled';
  if (target) {
    for (const m of all) {
      if (!Number.isSafeInteger(m.seq) || m.seq <= targetSeq || m.recalled) continue;
      if ((!m.replyToSeq || m.replyToSeq === targetSeq || m.replyToSeq === updateSeq) &&
          sameSpeaker(target, m, task.owner) && isCancelText(m)) return 'cancelled';
    }
  }

  if (lastSelf) return 'answered';
  if (!target) return 'missing';

  // 补读确认：modelSeenSeqs 或 lastReadThroughSeq 水位达到 updateSeq。
  const seenSet = recent.modelSeenSeqs instanceof Set
    ? recent.modelSeenSeqs
    : new Set(Array.isArray(recent.modelSeenSeqs) ? recent.modelSeenSeqs : []);
  const lastRead = Number.isSafeInteger(recent.lastReadThroughSeq) ? recent.lastReadThroughSeq : 0;
  if (seenSet.has(updateSeq) || lastRead >= updateSeq) return 'seen';
  if (!update) return 'missing';
  return 'unseen';
}
