import { runChat } from './chat-core.js';

// chat-threads.js — 从 recentMessages 里圈出 seq 所在的话题线。
// 纯函数、无外部依赖：以 seq 的发言人为核心，沿显式引用链与同人追问回溯/延续，
// 遇换题处截断，旁人的无关发言不并入；撤回与明确拒绝的消息不参与。

const RECENT_MS = 2 * 60 * 60 * 1000; // 只看近 2 小时内的消息
const GAP_MS = 30 * 60 * 1000;        // 同一人话题停顿超过 30 分钟就不再追溯

const switchLead = /^(?:换个话题|说点别的|另[一外]个(?:话题|问题)|对了[，, ]|话说回来|我(?:先|要|得|准备|去|出去|出门|回家|下楼)*(?:吃饭|睡觉|下班|出门|上班|开会)(?:了|啦|去|咯)?[！!。~～\s]*$)/u;
const correctLead = /^(?:不对|改成|说错|其实|是指|应该是|更正|纠正|补充|还有|另外|顺便|再(?:说|补充|加|来|画)|换成|别(?:再)?|先不|不用|加上|只要|记得|最好|那|这个|那个|它|他|她)/u;
const anaphora = /(?:它|这个|那个|这些|那些|上面|刚才|前面|那样|这样|为什么|怎么|哪[个里儿]|多少|还有呢|然后呢|呢[？?]?\s*$)/u;
const stopChars = new Set('的了呢吗吧啊呀嘛哦嗯我你他她它们在是有就不都很也还要会这那个些和与及把被给让对跟向从到为以于之其而且但是因为所以如果可能应该已经一下一是不没别'.split(''));
const subjectRes = [
  /画图|画一|生图|图片|建模|模型渲染|三维|3d|美术|作图/i,
  /额度|价格|计费|token|百分之|[%％]|用量|便宜/i,
  /游戏|排位|上分|战绩|开黑|匹配|英雄|上号|打团/u,
  /吃饭|午饭|早饭|晚饭|点餐|外卖|下班|睡觉|出门|吃(?:啥|什|点|火|烧|面|饭)/u,
];

const textOf = (m) => String(m?.plain ?? m?.text ?? m?.tail ?? '').trim();
const stamp = (m) => { const t = Number(m?.time); return Number.isFinite(t) && t >= 1e11 ? t : null; };
const tooOld = (m, now) => { const t = stamp(m); return t != null && now - t > RECENT_MS; };
const farGap = (a, b) => { const x = stamp(a), y = stamp(b); return x != null && y != null && Math.abs(y - x) > GAP_MS; };
const excluded = (m) => !m || typeof m !== 'object' || m.recalled === true || m.deleted === true
  || m.revoked === true || m.address === 'declined' || m.declined === true || m.rejected === true || m.refused === true;
const speakerOf = (m) => {
  if (m.userId != null && m.userId !== '') return 'u:' + String(m.userId);
  const s = String(m.sender ?? m.nickname ?? m.name ?? '').trim();
  return s ? 's:' + s : 'seq:' + m.seq;
};

function bigrams(text) {
  const set = new Set();
  const s = String(text || '').toLowerCase().replace(/[^\p{Script=Han}a-z0-9]+/gu, ' ').trim();
  for (const chunk of s.split(/\s+/u)) {
    if (/^[a-z0-9]+$/u.test(chunk)) { if (chunk.length >= 2) set.add(chunk); continue; }
    const han = chunk.match(/\p{Script=Han}/gu) || [];
    for (let i = 0; i + 1 < han.length; i++) {
      if (stopChars.has(han[i]) && stopChars.has(han[i + 1])) continue;
      set.add(han[i] + han[i + 1]);
    }
  }
  return set;
}

function sharesTopic(a, b) {
  const left = bigrams(a);
  for (const g of bigrams(b)) if (left.has(g)) return true;
  const ca = subjectRes.map((re) => re.test(a));
  return subjectRes.some((re, i) => ca[i] && re.test(b));
}

function switchesTopic(prev, next) {
  if (!prev || !next) return false;
  if (switchLead.test(next)) return true;
  if (correctLead.test(next) || anaphora.test(next)) return false;
  const pc = subjectRes.map((re) => re.test(prev));
  const nc = subjectRes.map((re) => re.test(next));
  if (pc.some(Boolean) && nc.some(Boolean) && !pc.some((v, i) => v && nc[i])) return true;
  if (sharesTopic(prev, next)) return false;
  return next.replace(/\s+/g, '').length >= 6;
}

function joinable(prev, next) {
  if (!next) return false;
  if (switchesTopic(prev, next)) return false;
  if (anaphora.test(next) || correctLead.test(next) || sharesTopic(prev, next)) return true;
  return next.replace(/\s+/g, '').length <= 8;
}

// 自动路由阈值：至少 64 条消息，且至少一半消息带有有效引用，才交给原生 Rust 闭包。
// 短链、稀疏链与无链消息全部留在 JS；桥接上限 200 条，单引用长链也可达。
export const THREAD_NATIVE_LIMITS = Object.freeze({ minItems: 64, minReferencedRatio: 0.5 });

function linksOf(m) {
  const out = [];
  for (const k of [m.replyToSeq, m.inReplyToSeq, m.threadSeq]) {
    if (Number.isSafeInteger(k) && k > 0 && k !== m.seq) out.push(k);
  }
  return out;
}

export function denseReferenceChain(items) {
  if (!Array.isArray(items) || items.length < THREAD_NATIVE_LIMITS.minItems) return false;
  let referenced = 0;
  for (const m of items) if (linksOf(m).length) referenced++;
  return referenced >= items.length * THREAD_NATIVE_LIMITS.minReferencedRatio;
}

export function chatThread(recent, seq, { now = Date.now() } = {}) {
  const empty = { anchorSeq: 0, relatedSeqs: [], switched: false };
  if (!Array.isArray(recent) || !Number.isSafeInteger(seq) || seq <= 0) return empty;
  const bySeq = new Map();
  for (const m of recent) {
    if (excluded(m) || !Number.isSafeInteger(m.seq) || m.seq <= 0 || tooOld(m, now)) continue;
    const prev = bySeq.get(m.seq);
    if (!prev || (stamp(m) ?? 0) >= (stamp(prev) ?? 0)) bySeq.set(m.seq, m);
  }
  const anchor = bySeq.get(seq);
  if (!anchor) return empty;
  const items = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
  const text = new Map(items.map((m) => [m.seq, textOf(m)]));
  const related = new Set([seq]);
  const nativeHint = denseReferenceChain(items);
  // 显式引用链：replyToSeq / inReplyToSeq / 同一 threadSeq，可跨发言人。
  const closeLinksJs = () => {
    const closure = new Set(related);
    for (let changed = true; changed;) {
      changed = false;
      for (const m of items) {
        const linked = closure.has(m.seq) || linksOf(m).some((k) => closure.has(k));
        if (!linked || closure.has(m.seq)) continue;
        closure.add(m.seq);
        changed = true;
      }
      for (const s of [...closure]) {
        for (const k of linksOf(bySeq.get(s))) {
          if (bySeq.has(k) && !closure.has(k)) { closure.add(k); changed = true; }
        }
      }
    }
    return [...closure].sort((a,b) => a-b);
  };
  const closeLinks = () => {
    const connected = runChat('threads', () => {
      if (items.length > 10000) return null;
      const data = [related.size, ...related];
      for (const m of items) {
        data.push(m.seq);
        for (const id of [m.replyToSeq, m.inReplyToSeq, m.threadSeq]) {
          data.push(Number.isSafeInteger(id) && id > 0 ? id : 0);
        }
      }
      return data;
    }, closeLinksJs, nativeHint);
    for (const id of connected) related.add(id);
  };
  closeLinks();
  // 同发言人主线：向前追溯省略追问/指代，向后延续；遇换题截断。
  const speaker = speakerOf(anchor);
  const own = items.filter((m) => speakerOf(m) === speaker);
  const at = own.findIndex((m) => m.seq === seq);
  let switched = false;
  let head = anchor;
  for (let i = at - 1; i >= 0; i--) {
    const m = own[i];
    if (!related.has(m.seq)) {
      if (farGap(m, head)) break;
      if (!joinable(text.get(m.seq), text.get(head.seq))) { switched = true; break; }
    }
    related.add(m.seq);
    head = m;
  }
  let tail = anchor;
  for (let i = at + 1; i < own.length; i++) {
    const m = own[i];
    if (!related.has(m.seq)) {
      if (farGap(tail, m)) break;
      if (!joinable(text.get(tail.seq), text.get(m.seq))) { switched = true; break; }
    }
    related.add(m.seq);
    tail = m;
  }
  closeLinks();
  return { anchorSeq: seq, relatedSeqs: [...related].sort((a, b) => a - b), switched };
}
