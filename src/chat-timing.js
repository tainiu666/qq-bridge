// 聊天批量窗口纯策略：完整私聊与群定向按字数缩短等待，未说完/连发保留聚合。
// 纯函数：不读配置、不写状态、不起定时器、不联网；recent 即 recentMessages 数组。

const PRIVATE_CAP_MS = 5000;
const DIRECTED_CAP_MS = 2000;
const PRIVATE_MIN_MS = 650;
const PRIVATE_MAX_MS = 1400;
const GROUP_MIN_MS = 600;
const GROUP_MAX_MS = 1200;
const PRIVATE_PER_CHAR_MS = 60;
const GROUP_PER_CHAR_MS = 40;
const BURST_WINDOW_MS = 3000;

// 会触发聊天的唤醒原因（不含 timeout/catchup 等定时/引导类）。
const CHAT_REASONS = new Set(['private', 'atMention', 'videoClip', 'poke', 'nameMention', 'followup', 'question', 'speaker', 'keyword', 'anyMessage', 'probability']);
// 与 group-wake.isDirectedWakeReason 同口径（private 单独处理）。
const DIRECTED_REASONS = new Set(['atMention', 'videoClip', 'poke', 'nameMention', 'followup']);
const UNFINISHED_RE = /(?:然后|还有|就是|但是|而且|因为|所以|不过|结果|比如|如果|要是|或者|以及|另外|接着|同时|感觉|觉得|打算|准备|想要|正在|马上|等一下|我跟你说|告诉你|包括|例如)[，,、：:；;…\s.]*$|[，,、：:；;—\-]$|(?:…|\.\.\.)$/u;

const asText = (v) => (v == null ? '' : String(v));
// 与 group-wake.wakeReasonBase 同口径：去 @seq 后缀、取冒号前的基名。
const reasonBase = (reason) => asText(reason).trim().replace(/@seq\d+$/, '').split(':')[0];
const senderOf = (m) => m?.userId ?? m?.user_id ?? m?.sender;

function messageText(message) {
  return asText(message?.plain ?? message?.tail ?? message?.text ?? message?.content ?? '').trim();
}

function isPrivateChat(key, base) {
  if (base === 'private') return true;
  return /(?:^|[:_/-])(?:private|c2c|dm|friend)(?:[:_/-]|$)/i.test(asText(key));
}

// 同一发送者在 BURST_WINDOW_MS 内还有上一条，就算连发；定时器/自己的消息不算。
function isBurst(message, recent, now) {
  const list = Array.isArray(recent) ? recent : [];
  const sender = senderOf(message);
  if (sender == null) return false;
  const msgTime = Number(message?.time);
  const current = Number.isFinite(msgTime) && msgTime > 0 ? msgTime : Number(now);
  if (!Number.isFinite(current)) return false;
  for (let i = list.length - 1; i >= 0; i--) {
    const m = list[i];
    if (!m || m === message || m.isSelf || m.recalled) continue;
    if (message.seq != null && m.seq === message.seq) continue;
    if (String(senderOf(m)) !== String(sender)) continue;
    const prevTime = Number(m.time);
    if (!Number.isFinite(prevTime) || prevTime <= 0) continue;
    const gap = current - prevTime;
    if (gap > 0 && gap <= BURST_WINDOW_MS) return true;
  }
  return false;
}

export function chatBatchMs({ key, reason, message, baseMs, recent = [], now } = {}) {
  const base = Number(baseMs);
  if (!message || typeof message !== 'object' || !Number.isFinite(base) || base <= 0) return baseMs;
  const rb = reasonBase(reason);
  if (!CHAT_REASONS.has(rb)) return baseMs;
  const isPrivate = rb === 'private' || isPrivateChat(key, rb);
  // 群普通消息（anyMessage/keyword/question 等）保持原窗口。
  if (!isPrivate && !DIRECTED_REASONS.has(rb)) return baseMs;
  const text = messageText(message);
  if (!text) return baseMs;
  const capMs = isPrivate ? PRIVATE_CAP_MS : DIRECTED_CAP_MS;
  // 聚合路径只封顶不缩短；最终结果永远不超过 baseMs。
  const cap = (ms) => Math.max(0, Math.floor(Math.min(ms, capMs, base)));
  if (UNFINISHED_RE.test(text) || isBurst(message, recent, now)) return cap(base);
  const minMs = isPrivate ? PRIVATE_MIN_MS : GROUP_MIN_MS;
  const maxMs = isPrivate ? PRIVATE_MAX_MS : GROUP_MAX_MS;
  const perChar = isPrivate ? PRIVATE_PER_CHAR_MS : GROUP_PER_CHAR_MS;
  const chars = [...text].length;
  const raw = minMs + chars * perChar;
  return cap(Math.min(maxMs, Math.max(minMs, raw)));
}
