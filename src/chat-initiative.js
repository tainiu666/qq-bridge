// 主动聊天概率乘数：只收紧（≤1），不增发。纯函数、无依赖。
// recent 为 group-history 的 recentMessages 数组条目：{ isSelf, time, text/plain, recalled?, ... }。

const HEAT_WINDOW_MS = 30 * 60 * 1000;
const UNANSWERED_WINDOW_MS = 3 * 60 * 60 * 1000;
const DND_FULL_RECOVERY_MS = 4 * 60 * 60 * 1000;
const DND_REENGAGE_STEPS = 3;

const DND_RE = /(别烦我?|别吵|别闹|别发了?|不要发(了|消息)?|别发了|闭嘴|安静(点|一下)?|勿扰|免打扰|不想聊|没空聊|在忙|忙着呢|先别说话|别@我|不许说话|别插嘴|shut ?up|stop (spamming|talking)|do not disturb)/i;

function isInbound(m) {
  return !!m && !m.isSelf && !m.recalled;
}

function textOf(m) {
  return String(m?.plain ?? m?.text ?? m?.tail ?? '');
}

function ageOf(m, now) {
  const t = Number(m?.time);
  if (!Number.isFinite(t) || t <= 0) return null;
  return Math.max(0, now - t);
}

export function initiativeFactor(recent, { now, kind = 'proactive' } = {}) {
  const list = Array.isArray(recent) ? recent.filter(Boolean) : [];
  if (list.length === 0) return 1;
  const t = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const group = kind === 'group';
  let factor = 1;

  // 1) 群聊热度：最近 30 分钟他人发言越多，越不该插话。
  const hot = list.filter((m) => {
    if (!isInbound(m)) return false;
    const age = ageOf(m, t);
    return age !== null && age < (group ? HEAT_WINDOW_MS : 10 * 60 * 1000);
  }).length;
  if (hot >= 8) factor *= 0.5;
  else if (hot >= 4) factor *= 0.75;

  // 2) 连续主动未获回应：末尾连续自己发言，且都还在观察窗口内。
  let trailingSelf = 0;
  for (let i = list.length - 1; i >= 0; i--) {
    const m = list[i];
    if (m.recalled) continue;
    if (!m.isSelf || (!m.messageId && !textOf(m).trim())) break;
    const age = ageOf(m, t);
    if (age !== null && age > UNANSWERED_WINDOW_MS) break;
    trailingSelf += 1;
  }
  if (trailingSelf >= 3) factor *= 0.15;
  else if (trailingSelf === 2) factor *= 0.35;
  else if (trailingSelf === 1) factor *= 0.6;

  // 3) 明确冷淡/勿扰：找最近一条有效的冷淡反馈，再看其后的再互动与时间恢复。
  let dndIndex = -1;
  for (let i = list.length - 1; i >= 0; i--) {
    const m = list[i];
    if (isInbound(m) && (!group || (m.address !== 'other' && m.address !== 'discussion')) && DND_RE.test(textOf(m))) { dndIndex = i; break; }
  }
  if (dndIndex >= 0) {
    const dndMsg = list[dndIndex];
    const dndAge = ageOf(dndMsg, t) ?? 0;
    let reengaged = 0;
    for (let i = dndIndex + 1; i < list.length; i++) {
      if (isInbound(list[i]) && (!group || list[i].userId === dndMsg.userId)) reengaged += 1;
    }
    const byReengage = Math.min(1, reengaged / DND_REENGAGE_STEPS);
    const byTime = Math.min(1, dndAge / DND_FULL_RECOVERY_MS);
    const recovery = Math.min(1, Math.max(byReengage, byTime));
    factor *= 0.08 + 0.92 * recovery;
  }

  if (!Number.isFinite(factor)) return 1;
  return Math.min(1, Math.max(0, factor));
}

export default initiativeFactor;
