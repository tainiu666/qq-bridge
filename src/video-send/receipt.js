// 视频发送回执策略 + 媒体风控闸门（2026-12-27 视频发送板块重写）。
//
// 背景：QQ 账号被安全打击时，媒体上传（Highway PUT）仍然成功，但 send_group_msg
// 只回 18 字节空响应（result=0、groupSequence=null），SnowLuma 归类为
// 'group message delivery was not confirmed: QQ returned no message receipt'。
// 旧逻辑把它当普通“未确认”：历史核对一次后立刻重发（继续撞风控），
// 未确认记录又压住去重窗口，表现为“视频发不出来、还卡住”。
//
// 本模块职责单一、纯逻辑、可注入时钟：
//   classifyVideoDelivery(delivery)  → sent / unconfirmed / failed + 风控信号
//   createMediaRiskGate(...)         → 风控冷却 + 媒体间隔 + 可选持久化
// 只认『没有回执』这一形态；『returned additional status without a sequence』是服务器附加状态，不算空回执。
const EMPTY_RECEIPT_RE = /returned no message receipt/i;
const DEFAULT_RISK_COOLDOWN_MS = 5 * 60 * 1000;
// 冷却上限 1 小时：配置误填超大值时避免真实链路无限期挂起。
const MAX_RISK_COOLDOWN_MS = 60 * 60 * 1000;
// 媒体默认最小间隔：连续上传视频/预览是风控高发场景，未显式关闭限速时默认 15 秒。
const DEFAULT_MEDIA_GAP_MS = 15 * 1000;
const DEFAULT_MEDIA_WINDOW_MS = 10 * 60 * 1000;
const DEFAULT_MEDIA_MAX_PER_WINDOW = 3;

/** QQ 空回执判定：SnowLuma 明确说没有 message receipt 时才算风控信号。 */
export function isQqEmptyReceipt(delivery) {
  if (!delivery || delivery.status !== 'unconfirmed') return false;
  if (delivery.riskSignal === true) return true;
  const raw = delivery.raw?.response ?? delivery.raw ?? null;
  const text = [raw?.wording, raw?.message, delivery.error].filter(Boolean).join(' ');
  if (EMPTY_RECEIPT_RE.test(text)) return true;
  // 旧桩/旧网关只带 retcode=100 没有文案时也认（与线上 wording 同源）。
  return raw?.retcode === 100 && !raw?.wording && !raw?.message && !delivery.error;
}

/** 把一次 postOneBot 的结果归一成发送策略需要的最小事实。 */
export function classifyVideoDelivery(delivery) {
  const status = delivery?.status;
  if (status === 'sent') {
    // transport 归一化结果把回执 ID 放在 messageId；SDK 原始回执是 message_id。
    const id = delivery?.messageId ?? delivery?.message_id;
    const valid = (typeof id === 'number' && Number.isSafeInteger(id))
      || (typeof id === 'string' && /^-?\d+$/.test(id));
    return valid
      ? { outcome: 'sent', riskSignal: false, reason: 'sent' }
      : { outcome: 'unconfirmed', riskSignal: false, reason: 'missing-message-id' };
  }
  if (status === 'unconfirmed') {
    return isQqEmptyReceipt(delivery)
      ? { outcome: 'unconfirmed', riskSignal: true, reason: 'qq-empty-receipt' }
      : { outcome: 'unconfirmed', riskSignal: false, reason: 'unknown-receipt' };
  }
  return { outcome: 'failed', riskSignal: false, reason: 'rejected' };
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, Math.min(86400000, Math.round(Number(ms) || 0)))));

/**
 * 媒体风控闸门：全视频链路共享一个实例。
 *
 * - trip(reason)：进入冷却（时长取 cfg.socialV2.qqPacing.riskCooldownMs，默认 5 分钟）；
 * - waitTurn()：提交媒体前等待冷却结束与媒体间隔（cfg.socialV2.qqPacing.mediaGapMs，默认 15 秒）；
 * - noteOutcome(verdict)：riskSignal 时自动 trip；
 * - initial/onChange：可选持久化（重启后不带着未结束的冷却继续撞风控）。
 */
export function createMediaRiskGate({ cfg, now = Date.now, sleep = defaultSleep, log = () => {}, initial = null, onChange = null } = {}) {
  const readCfg = () => (typeof cfg === 'function' ? cfg() : cfg) || {};
  const nonNegative = (value, fallback) => {
    const n = Number(value);
    return Number.isFinite(n) && n >= 0 ? n : fallback;
  };
  const riskCooldownMs = () => {
    const ms = nonNegative(readCfg()?.socialV2?.qqPacing?.riskCooldownMs, DEFAULT_RISK_COOLDOWN_MS);
    return ms > 0 ? Math.min(ms, MAX_RISK_COOLDOWN_MS) : DEFAULT_RISK_COOLDOWN_MS;
  };
  const mediaGapMs = () => {
    const pacing = readCfg()?.socialV2?.qqPacing ?? {};
    // 显式关闭 qqPacing 时尊重总开关；否则未配置 mediaGapMs 用安全的默认间隔。
    if (pacing.enabled === false) return 0;
    return nonNegative(
      pacing.mediaGapMs ?? readCfg()?.socialV2?.biliVideo?.mediaGapMs,
      DEFAULT_MEDIA_GAP_MS,
    );
  };
  const mediaWindowMs = () => {
    const pacing = readCfg()?.socialV2?.qqPacing ?? {};
    if (pacing.enabled === false) return 0;
    const n = Number(pacing.mediaWindowMs);
    return Number.isFinite(n) && n >= 0 ? n : DEFAULT_MEDIA_WINDOW_MS;
  };
  const mediaMaxPerWindow = () => {
    const pacing = readCfg()?.socialV2?.qqPacing ?? {};
    if (pacing.enabled === false) return 0;
    const raw = pacing.mediaMaxPerWindow;
    if (raw === undefined) return DEFAULT_MEDIA_MAX_PER_WINDOW;
    const n = Number(raw);
    if (!Number.isFinite(n)) return DEFAULT_MEDIA_MAX_PER_WINDOW;
    return Math.min(50, Math.max(0, Math.floor(n)));
  };
  let pausedUntil = 0;
  let lastSubmitAt = 0;
  let lastReason = '';
  let riskStreak = 0;
  let recentSubmits = [];

  function pruneSubmits(at = now()) {
    const win = mediaWindowMs();
    if (win <= 0) return [];
    recentSubmits = recentSubmits.filter((ts) => Number.isFinite(ts) && ts > at - win && ts <= at + 1000).slice(-64);
    return recentSubmits;
  }

  function windowWait(at = now()) {
    const win = mediaWindowMs();
    const max = mediaMaxPerWindow();
    if (win <= 0 || max <= 0) return 0;
    const list = pruneSubmits(at);
    if (list.length < max) return 0;
    const need = list[list.length - max];
    return Math.max(0, need + win - at);
  }

  function restore(state) {
    const until = Number(state?.pausedUntil);
    if (Number.isFinite(until) && until > pausedUntil) pausedUntil = until;
    if (state?.lastReason) lastReason = String(state.lastReason);
    // 媒体间隔跨重启延续：上次提交时间也从持久化恢复，避免重启后立刻连发。
    const last = Number(state?.lastSubmitAt);
    if (Number.isFinite(last) && last > lastSubmitAt) lastSubmitAt = last;
    const streak = Number(state?.riskStreak);
    if (Number.isFinite(streak) && streak > 0) riskStreak = Math.min(5, Math.floor(streak));
    if (Array.isArray(state?.recentSubmits)) {
      recentSubmits = state.recentSubmits
        .map(Number).filter((ts) => Number.isFinite(ts) && ts > 0)
        .slice(-64);
    } else if (lastSubmitAt > 0) {
      recentSubmits = [lastSubmitAt];
    }
  }
  if (initial) restore(initial);

  function pauseRemaining(at = now()) { return Math.max(0, pausedUntil - at); }

  function notifyChange() {
    try { onChange?.({ pausedUntil, lastReason, lastSubmitAt, riskStreak, recentSubmits: recentSubmits.slice(-64), at: now() }); } catch {}
  }

  function setCooldown(reason, cooldown) {
    const at = now();
    const until = at + cooldown;
    if (until > pausedUntil) pausedUntil = until;
    lastReason = String(reason || 'risk');
    log('[video] 媒体风控闸门：暂停媒体发送 ' + Math.ceil(cooldown / 1000) + 's（' + lastReason + '）');
    notifyChange();
    return pausedUntil;
  }

  // 外部直接 trip（测试/服务调用）保持原语义：按当前配置的基础冷却暂停。
  function trip(reason = 'risk') {
    return setCooldown(reason, riskCooldownMs());
  }

  function noteOutcome(verdict) {
    if (verdict?.outcome === 'sent') {
      if (riskStreak === 0) return false;
      riskStreak = 0;
      notifyChange();
      return false;
    }
    if (!verdict?.riskSignal) return false;
    // 连续空回执说明上次冷却结束后仍然在撞风控：指数退避到最长 1 小时，
    // 成功发送后 noteOutcome({outcome:'sent'}) 清零，避免每 5 分钟重复提交。
    const base = riskCooldownMs();
    const exponent = Math.min(4, riskStreak);
    const cooldown = Math.min(MAX_RISK_COOLDOWN_MS, base * (2 ** exponent));
    riskStreak = Math.min(5, riskStreak + 1);
    setCooldown(verdict.reason || 'risk', cooldown);
    return true;
  }

  function clear() {
    if (pausedUntil === 0 && riskStreak === 0) return false;
    pausedUntil = 0;
    riskStreak = 0;
    lastReason = 'manual';
    log('[video] 媒体风控闸门：控制台手动解除冷却');
    notifyChange();
    return true;
  }

  function waitNeeded(at = now()) {
    const gapWait = lastSubmitAt ? lastSubmitAt + mediaGapMs() - at : 0;
    return Math.max(pauseRemaining(at), gapWait, windowWait(at));
  }

  async function waitTurn() {
    for (let i = 0; i < 50; i++) {
      const wait = waitNeeded();
      if (wait <= 0) return 0;
      if (wait > 800) log('[video] 等待媒体风控/间隔 ' + (wait / 1000).toFixed(1) + 's 后提交');
      await sleep(wait);
    }
    return 0;
  }

  return {
    trip, noteOutcome, clear, waitTurn, restore,
    noteSubmitted: () => {
      const at = now();
      lastSubmitAt = at;
      recentSubmits.push(at);
      pruneSubmits(at);
      notifyChange();
    },
    needsWait: (at = now()) => waitNeeded(at) > 0,
    pauseRemaining,
    isPaused: () => pauseRemaining() > 0,
    riskCooldownMs, mediaGapMs, mediaWindowMs, mediaMaxPerWindow,
    snapshot: () => ({ pausedUntil, lastReason, lastSubmitAt, riskStreak, recentSubmits: recentSubmits.slice(-64) }),
    get lastReason() { return lastReason; },
    get pausedUntil() { return pausedUntil; },
    get riskStreak() { return riskStreak; },
  };
}
