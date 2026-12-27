// 群聊上下文冲突后的最小补读建议。纯函数：不发送、不读写状态、不依赖外部模块。
// action: drop=放弃（已答/撤回/拒绝/无实质更新）；revise=同人修正后改写；
// reread=先补读他人补充或新话题；clarify=归属不明，先澄清再决定。
const CORRECTION = /(?:不对|说错|纠正一下?|更正|搞错|弄错|理解错|听错|看错|改成|换成|应该是|其实(?:是|要)|是指|不是.{1,20}(?:而是|是))/u;
const STOP = /^(?:算了|不用了?|别(?:再)?(?:发|回|说|画|做)|先不(?:用|要|发)|取消|撤回|停|停一下|不聊了|别插嘴)/u;
const TOPIC_SWITCH = /^(?:换个话题|说点别的|另外说|对了[，, ]|话说回来|不和?你们聊了)/u;
const SUPPLEMENT = /^(?:补充|还有|另外|顺便|不过|但是|而且|以及|再加|补充一下|对了)/u;
const ACK = /^(?:好的?|收到|嗯+|哦+|啊+|ok|okay|已答|已回答|知道了|了解|谢谢|感谢|[哈嘿呵]+|[6]+|\+1|👍|👌)[！!。.~～\s]*$/iu;

const textOf = (m) => String(m?.plain ?? m?.text ?? '').trim();
const seqList = (values) => [...new Set(values.filter((s) => Number.isFinite(s)))].sort((a, b) => a - b);

export function revisionPlan(recent, { targetSeq, updateSeq, now = Date.now() } = {}) {
  void now;
  const list = (Array.isArray(recent) ? recent : [])
    .filter((m) => m && Number.isFinite(m.seq))
    .slice()
    .sort((a, b) => a.seq - b.seq);
  const target = list.find((m) => m.seq === targetSeq);
  const upper = Number.isFinite(updateSeq) ? updateSeq : Infinity;

  // 无原文不放行：缺目标或目标正文为空时只能建议补读，不能放弃或改写。
  if (!target) return { action: 'reread', focusSeqs: seqList([targetSeq, updateSeq]) };
  if (target.recalled) return { action: 'drop', focusSeqs: [] };
  if (target.isSelf || target.address === 'other' || target.address === 'discussion') {
    return { action: 'drop', focusSeqs: [] };
  }
  const targetText = textOf(target);
  if (!targetText) return { action: 'reread', focusSeqs: seqList([target.seq, updateSeq]) };

  // 目标之后已经有自己对这条的回复（已答），不再补发。
  const thread = target.threadSeq ?? target.seq;
  // 桥接自己的已确认消息没有入站 seq，只有 inReplyToSeq。
  const answered = (Array.isArray(recent) && recent.some(m => m?.isSelf && !m.recalled &&
    m.inReplyToSeq === target.seq && !Number.isSafeInteger(m.seq))) || list.some((m) => m.isSelf && !m.recalled && m.seq > target.seq && m.seq <= upper
    && (m.replyToSeq === target.seq || m.inReplyToSeq === target.seq
      || (m.threadSeq ?? m.seq) === thread));
  if (answered) return { action: 'drop', focusSeqs: [] };

  // 只看未读窗口内、目标之后、别人的、未撤回且有正文的更新。
  const updates = list.filter((m) => m.seq > target.seq && m.seq <= upper
    && !m.isSelf && !m.recalled && textOf(m) && !ACK.test(textOf(m)));
  if (!updates.length) return { action: 'drop', focusSeqs: [] };

  // 目标发送者本人或其他人的明确拒绝/叫停/取消 → 直接放弃。
  if (updates.some((m) => m.address === 'declined' || (m.userId === target.userId && STOP.test(textOf(m))))) {
    return { action: 'drop', focusSeqs: [] };
  }

  const linked = (m) => m.replyToSeq === target.seq || (m.threadSeq ?? m.seq) === thread
    || m.quoteTargetIsSelf === true || m.address === 'self' || m.address === 'name'
    || m.targetsOwner === true;
  const samePerson = (m) => !!target.userId && m.userId === target.userId;

  // 话题变化：从切换那条起连同后续一起补读，重新判断是否还在回原话题。
  const sw = updates.find((m) => TOPIC_SWITCH.test(textOf(m)));
  if (sw) return { action: 'reread', focusSeqs: seqList([sw.seq, ...updates.filter((m) => m.seq >= sw.seq).map((m) => m.seq)]) };

  const corrections = updates.filter((m) => (m.correction === true || CORRECTION.test(textOf(m)))
    && (samePerson(m) || linked(m) || m.address === 'self' || m.quoteTargetIsSelf === true));
  // 同人非寒暄、非叫停的后续（修正或补一句）都按原话改写。
  const followups = updates.filter((m) => samePerson(m) && !corrections.includes(m));
  // 明确引用本条或 @ 本次回复的他人发言（寒暄已滤掉）都算补充。
  const supplements = updates.filter((m) => !corrections.includes(m) && !samePerson(m) && linked(m));
  const clearRelevant = [...corrections, ...supplements, ...followups];

  // 归属不明的他人补充（没引用、没 @、但像在纠正/补充）→ 先澄清。
  const ambiguous = updates.filter((m) => !clearRelevant.includes(m) && !samePerson(m) && !linked(m)
    && (m.correction === true || CORRECTION.test(textOf(m)) || SUPPLEMENT.test(textOf(m))));

  if (!clearRelevant.length && ambiguous.length) {
    return { action: 'clarify', focusSeqs: seqList(ambiguous.map((m) => m.seq)) };
  }
  if (!clearRelevant.length) return { action: 'drop', focusSeqs: [] };

  const sameClear = clearRelevant.filter(samePerson);
  const otherClear = clearRelevant.filter((m) => !samePerson(m));
  const lastOther = Math.max(-Infinity, ...otherClear.map((m) => m.seq));
  // 最近一条明确更新是目标发送者本人的修正/追加 → 直接按这些原话改写；
  // 若之后又有他人补充或存在归属不明的内容，则先补读全部焦点。
  if (sameClear.length && !ambiguous.length && Math.max(...sameClear.map((m) => m.seq)) > lastOther) {
    return { action: 'revise', focusSeqs: seqList(sameClear.filter((m) => m.seq > lastOther).map((m) => m.seq)) };
  }
  const focus = seqList([...clearRelevant, ...ambiguous].map((m) => m.seq));
  return { action: 'reread', focusSeqs: focus };
}
