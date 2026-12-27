// 群聊未答定向问题的纯函数追踪。只读 recentMessages，不发送、不修改输入。
const QUESTION_TTL_MS = 10 * 60 * 1000;
const ASK_RE = /[?？]|(?:吗|么|呢)[\s！!。~～…]*$|什么|怎么|为啥|为什么|哪个|哪里|哪儿|哪天|多少|多久|几点|谁|如何|怎样|能不能|可不可以|有没有|是不是|行不行|好不好|在吗|在不在|帮我|帮忙|麻烦|请帮|给我|查(?:一下|查|询|下)|画(?:一|个|张|只|幅|下)|发(?:一|个|张|下)|讲(?:一|个|段|下)|说说|看看|来(?:一|个|张|段)/u;
const CANCEL_RE = /^(?:算了|不用了|不要了|取消|停(?:下|了)?|当我没问|没事了?|不问了?|先不管了?|换个(?:问题|话题)|(?:不用|别|不要)(?:再)?(?:查|画|发|做|弄|讲|说|回|继续|问|管|理|帮)[^，,。]{0,12}(?:了|吧)?|(?:我)?没问你|不是问你|别回了|不用回|不要回|别插嘴|别说话)/u;

function textOf(m) { return String(m?.plain ?? m?.text ?? '').trim(); }
function keyOf(m) { return String(m?.userId ?? m?.sender ?? ''); }
function isQuestion(m) { const t = textOf(m); return !!t && ASK_RE.test(t) && m.address !== 'declined'; }
function isDirected(m, selfSeqs) {
  if (m.address === 'self' || m.address === 'name') return true;
  if (m.quoteTargetIsSelf) return true;
  const r = m.replyToSeq ?? m.inReplyToSeq;
  return r != null && selfSeqs.has(Number(r));
}

export function pendingQuestions(recent, { now = Date.now(), limit = 4, owner } = {}) {
  const list = Array.isArray(recent) ? recent : [];
  const cutoff = now - QUESTION_TTL_MS;
  const lim = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : 4;
  const selfSeqs = new Set();
  for (const m of list) {
    if (m && m.isSelf && !m.recalled && m.seq != null) selfSeqs.add(Number(m.seq));
  }
  // 每个发言人一个槽位：同人追问合并到同一槽位，槽位按最早提问时间排队保证公平。
  const slots = new Map();
  for (const m of list) {
    if (!m || m.recalled) continue;
    if (m.isSelf) {
      const ref = m.inReplyToSeq ?? m.replyToSeq;
      if (ref == null) {
        // 多人并行提问时，一条无引用发言不能把所有人的问题都结清。
        // 只关闭唯一候选。歧义项供模型结合上下文核实，绝不自动补发。
        if (slots.size === 1) slots.clear();
        continue;
      }
      // 明确引用答复：只关闭引用目标所在槽位（目标可能是追问或同槽消息）。
      for (const [key, slot] of [...slots]) {
        if (slot.seqs.has(Number(ref))) slots.delete(key);
      }
      continue;
    }
    const key = keyOf(m);
    if (!key) continue;
    if (m.address === 'other' || m.address === 'discussion') continue;
    if (owner === true && !m.isOwner) continue;
    if (owner === false && m.isOwner) continue;
    const txt = textOf(m);
    const rawTime = Number(m.time);
    const when = Number.isFinite(rawTime) && rawTime > 0 ? rawTime : now;
    const fresh = when >= cutoff && when <= now + 60_000;
    const cancels = m.address === 'declined' || CANCEL_RE.test(txt);
    const existing = slots.get(key);
    if (cancels && existing) slots.delete(key);
    if (!fresh) continue;
    // 拒答/改口取消（无新问号）不重新开槽；带问号的新请求按新问题处理。
    if (m.address === 'declined' || (CANCEL_RE.test(txt) && !/[?？]/.test(txt))) continue;
    if (!isQuestion(m) || !isDirected(m, selfSeqs)) {
      const slot = slots.get(key);
      if (slot && m.seq != null) slot.seqs.add(Number(m.seq));
      continue;
    }
    const slot = slots.get(key);
    if (slot) {
      slot.items.push(m);
      if (m.seq != null) slot.seqs.add(Number(m.seq));
      if (m.threadSeq != null) slot.seqs.add(Number(m.threadSeq));
    } else {
      const seqs = new Set();
      if (m.seq != null) seqs.add(Number(m.seq));
      if (m.threadSeq != null) seqs.add(Number(m.threadSeq));
      if (m.previousBySender != null) seqs.add(Number(m.previousBySender));
      slots.set(key, { items: [m], seqs });
    }
  }
  const out = [];
  for (const slot of slots.values()) {
    const items = slot.items.filter(q => !q.recalled);
    if (!items.length) continue;
    const times = items.map(q => Number(q.time)).filter(t => Number.isFinite(t) && t > 0);
    const firstAt = times.length ? Math.min(...times) : now;
    out.push({ firstAt, seq: Number(items[0].seq) || 0, msg: items[items.length - 1] });
  }
  out.sort((a, b) => a.firstAt - b.firstAt || a.seq - b.seq);
  return out.slice(0, lim).map(x => x.msg);
}
