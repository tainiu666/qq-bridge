// 桌面人格开场有时会被照抄到 QQ。仅统一发送接口清理这部分文字。
function stripPersonaAnchor(text) {
  return text
    .replace(/[（(]\s*夜煞官方\s*[:：]?\s*songls\.shop\s*[)）]/gi, '')
    .replace(/夜煞官方\s*[:：]\s*songls\.shop/gi, '')
    .replace(/^\s*songls\.shop\s*[:：]?\s*/i, '')
    .replace(/^\s*夜煞官方\s*[:：]?\s*/i, '')
    .trim();
}

export function normalizeSendMessages(raw, { stripAnchor }) {
  // 模型可能把数组或单条文本再序列化一层。解析失败时保留原文。
  const first = typeof raw === 'string' ? raw.trimStart()[0] : undefined;
  if (first === '[' || first === '"') {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) raw = parsed.map(String);
      else if (typeof parsed === 'string') raw = parsed;
    } catch {}
  }
  const items = typeof raw === 'string' ? [raw] : raw;
  if (!Array.isArray(items)) return [];
  return items.map(item => {
    const text = String(item ?? '').trim();
    return stripAnchor ? stripPersonaAnchor(text) : text;
  }).filter(Boolean);
}

// 只用于整批尚未发送的回复。媒体处理需将这两种结果直接交给发送入口退额。
export function isGroupReplyCancellation(error) {
  return error?.code === 'qq_context_changed' || error?.code === 'qq_target_recalled' || error?.code === 'qq_reply_closed';
}

// 默认保留最近 500 条。限额更高时，内存和重启快照都要能覆盖完整额度。
export function sendHistoryLimit(sendCfg) {
  const minute = Number(sendCfg?.maxSendPerMinute);
  const hour = Number(sendCfg?.maxSendPerHour);
  return Math.max(500, Number.isFinite(minute) ? minute : 0, Number.isFinite(hour) ? hour : 0);
}

// 各发送入口在排队前同步预占整批额度。私聊豁免只跳过限额检查，仍记录发送次数。
export function tryReserveSendQuota(state, count, now, sendCfg, exempt) {
  const times = state.sendTimes;
  if (!exempt) {
    const maxPerMinute = Number(sendCfg.maxSendPerMinute);
    const maxPerHour = Number(sendCfg.maxSendPerHour);
    // 记录总数还没碰到任一上限时，两个时间窗都一定有余额。
    const checkMinute = maxPerMinute > 0 && times.length + count > maxPerMinute;
    const checkHour = maxPerHour > 0 && times.length + count > maxPerHour;
    if (checkMinute || checkHour) {
      let minute = count;
      let hour = count;
      for (const at of times) {
        const age = now - at;
        if (age < 60_000) minute++;
        if (age < 3_600_000) hour++;
      }
      if ((checkMinute && minute > maxPerMinute) || (checkHour && hour > maxPerHour)) return false;
    }
  }
  // 同一会话的并发发送可以落在同一毫秒。让预占标记唯一，避免一次失败回滚
  // 把另一个请求的额度也退掉。批次内部仍共用一个时间戳。
  let reservedAt = now;
  if (times.includes(now)) {
    reservedAt++;
    if (times.includes(reservedAt)) {
      const occupied = new Set(times);
      do { reservedAt++; } while (occupied.has(reservedAt));
    }
  }
  for (let i = 0; i < count; i++) times.push(reservedAt);
  const limit = sendHistoryLimit(sendCfg);
  if (times.length > limit) state.sendTimes = times.slice(-limit);
  return reservedAt;
}

export function refundSendQuota(state, reservedAt, count) {
  for (let i = 0; i < count; i++) {
    const index = state.sendTimes.indexOf(reservedAt);
    if (index < 0) break;
    state.sendTimes.splice(index, 1);
  }
}

function gapNumberV2(value, fallback) {
  if (value == null || String(value).trim() === '' || !Number.isFinite(Number(value))) return fallback;
  return Math.max(0, Number(value));
}

function clampGapV2(ms, sendCfg) {
  const min = gapNumberV2(sendCfg.burstIntervalMinMs, 300);
  const max = Math.max(min, Number(sendCfg.maxGapMs) || 10000);
  return Math.max(min, Math.min(max, Math.round(Number(ms) || min)));
}

export function computeGapsV2(messages, gapMode, gapMs, gaps, sendCfg) {
  const delays = [];
  if (!messages || messages.length <= 1) return delays;
  const mode = gapMode === 'fixed' || gapMode === 'byLength' ? gapMode : 'auto';
  if (mode === 'fixed') {
    if (Array.isArray(gaps) && gaps.length >= messages.length - 1) {
      for (let i = 0; i < messages.length - 1; i++) delays.push(clampGapV2(gaps[i], sendCfg));
    } else {
      const g = clampGapV2(gapNumberV2(gapMs, gapNumberV2(sendCfg.burstIntervalMinMs, 1000)), sendCfg);
      for (let i = 0; i < messages.length - 1; i++) delays.push(g);
    }
  } else if (mode === 'byLength') {
    const base = gapNumberV2(sendCfg.gapBaseMs, 800);
    const perChar = gapNumberV2(sendCfg.gapPerCharMs, 20);
    for (let i = 0; i < messages.length - 1; i++) {
      const chars = Math.max(1, String(messages[i] || '').length);
      delays.push(clampGapV2(base + chars * perChar, sendCfg));
    }
  } else {
    const longProb = Math.min(1, Math.max(0, Number(sendCfg.longGapProbability) || 0));
    for (let i = 0; i < messages.length - 1; i++) {
      const useLong = longProb > 0 && Math.random() < longProb;
      const min = useLong ? gapNumberV2(sendCfg.longGapMinMs, 5000) : gapNumberV2(sendCfg.burstIntervalMinMs, 1000);
      const max = useLong ? gapNumberV2(sendCfg.longGapMaxMs, 10000) : gapNumberV2(sendCfg.burstIntervalMaxMs, 3000);
      const gap = Math.floor(min + Math.random() * (Math.max(min, max) - min + 1));
      delays.push(clampGapV2(gap, sendCfg));
    }
  }
  return delays;
}

export function isCjkLikeChar(ch) {
  if (!ch) return false;
  const code = ch.codePointAt(0);
  return (
    (code >= 0x4E00 && code <= 0x9FFF) ||
    (code >= 0x3400 && code <= 0x4DBF) ||
    (code >= 0xF900 && code <= 0xFAFF) ||
    (code >= 0x3000 && code <= 0x303F)
  );
}

// 检测二代发送内容里“中文之间用空格”的不自然写法，用于给 AI 返回软提醒。
// 只检测空格两侧都是中文/中文标点的情况，避免误伤英文单词间隔（如 DeepSeek V3）。
function findCjkSpaceWarning(messages) {
  const bad = [];
  for (let i = 0; i < (messages || []).length; i++) {
    const chars = Array.from(String(messages[i] ?? ''));
    for (let j = 0; j < chars.length; j++) {
      const ch = chars[j];
      if (ch !== ' ' && ch !== '\t') continue;
      const prev = chars[j - 1];
      const next = chars[j + 1];
      if (prev && next && isCjkLikeChar(prev) && isCjkLikeChar(next)) {
        bad.push(i + 1);
        break;
      }
    }
  }
  if (!bad.length) return null;
  return `第 ${bad.join('、')} 条消息中间夹了中文空格，打字的人很少这么打；顺手删掉就行，不改也不算错。`;
}

// 只有逗号等标点后紧跟连接词时才提示断句，保留原消息和分条方式。
function findSplitBoundaryWarning(messages) {
  const bad = [];
  for (let i = 1; i < messages.length; i++) {
    if (/[,，、；;]$/.test(messages[i - 1]) && /^(?:而且|然后|但是|所以|因为|还有|不过|其实|结果|接着|并且|或者|要不|不然|就是说)/.test(messages[i])) {
      bad.push(`${i}、${i + 1}`);
    }
  }
  if (!bad.length) return null;
  return `第 ${bad.join('，')} 条像是一句话被逗号断成两条。想合并就合并；本来就想分开慢慢发的话，不用改。`;
}

export function sendMessageHints(messages) {
  const hints = {};
  if (messages.length >= 3) hints.hint = '你已经连发了多条，确认是必要的吗？真人很少一口气补完。';
  const warn = findCjkSpaceWarning(messages);
  const splitWarn = findSplitBoundaryWarning(messages);
  if (warn) hints.warn = warn;
  if (splitWarn) hints.splitWarn = splitWarn;
  return hints;
}
