// 出站节流、风控冷却、复读改写与发送成功记账（从 bridge.js 抽取的纯策略）。
//
// 依赖全部通过 createMessageOutboundPolicy(deps) 注入，本模块不读取全局 cfg，
// 不直接访问时钟、定时器、随机数或日志输出，方便离线测试与多实例隔离。
//
// 主要依赖：
//   deps.cfg             动态桥接配置对象（每次调用重新读取 socialV2.qqPacing）
//   deps.now             毫秒时钟，默认 () => Date.now()
//   deps.sleep           sleep(ms) => Promise，默认有界 setTimeout
//   deps.random          返回 [0, 1) 的随机数，默认 Math.random
//   deps.log             日志函数，默认空操作
//   deps.conversationKey 会话 key 规范化函数（与桥接 canonicalV2Key ?? baseKeyOfConv 一致）

const QQ_RISK_RE = /风控|频繁|上限|too many|rate ?limit|limit reached|发送失败|敏感|违规|rejected|result=12\d/i;

const defaultSleep = (ms) => new Promise((resolve) => {
  const n = Number(ms);
  const delay = Math.min(86400000, Math.max(0, Math.round(Number.isFinite(n) ? n : 0)));
  setTimeout(resolve, delay);
});

/**
 * 创建一个桥接出站策略实例。
 *
 * 节流时间戳与风控冷却保持原有共享语义（同一策略实例内跨会话共享，不按 key 拆分）；
 * 复读历史 recentSentTexts 按 conversationKey(key) 分会话存储，每个实例各自独立、可 clear。
 * 变体改写必须先以 { commit: false } 预检，实际发送成功后再调用 rememberSentText 记账。
 *
 * @param {object} [deps]
 * @param {object|Function} [deps.cfg] 动态配置对象，或返回配置对象的 getter
 * @param {Function} [deps.now] 毫秒时钟
 * @param {Function} [deps.sleep] 异步等待函数
 * @param {Function} [deps.random] 随机源
 * @param {Function} [deps.log] 日志函数
 * @param {Function} [deps.conversationKey] 会话 key 规范化函数
 * @returns {{
 *   qqPaceCfg: Function,
 *   qqHttpPaceGate: Function,
 *   qqNoteRiskReply: Function,
 *   normalizeForDedupe: Function,
 *   levenshteinRatio: Function,
 *   varyIfRepeated: Function,
 *   rememberSentText: Function,
 *   recentSentTexts: Map,
 *   clear: Function
 * }}
 */
export function createMessageOutboundPolicy(deps = {}) {
  if (deps === null || typeof deps !== 'object') {
    throw new TypeError('createMessageOutboundPolicy(deps) 需要依赖对象');
  }

  const clockSource = deps.now ?? deps.clock;
  const now = typeof clockSource === 'function'
    ? clockSource
    : (clockSource && typeof clockSource.now === 'function')
      ? () => clockSource.now()
      : () => Date.now();
  const sleep = typeof deps.sleep === 'function' ? deps.sleep : defaultSleep;
  const random = typeof deps.random === 'function' ? deps.random : Math.random;
  const log = typeof deps.log === 'function' ? deps.log : () => {};
  const conversationKey = typeof deps.conversationKey === 'function'
    ? deps.conversationKey
    : typeof deps.keyOf === 'function'
      ? deps.keyOf
      : (key) => String(key ?? '');

  // cfg 是动态引用：桥接热更新 socialV2.qqPacing 后，无需重建策略实例。
  const readCfg = typeof deps.cfg === 'function'
    ? deps.cfg
    : typeof deps.getCfg === 'function'
      ? deps.getCfg
      : () => deps.cfg;

  // OneBot HTTP 的节流等待在传输层执行，等待结束后复核会话并开始请求计时。
  // 语音是 QQ 风控最敏感的类型之一：连着甩语音条比连发文字更容易被限。
  const voicePace = { last: null, reserved: null };
  const generalPace = { last: null, reserved: null };
  let qqRiskCooldownUntil = 0;

  function qqPaceCfg() {
    const p = readCfg()?.socialV2?.qqPacing ?? {};
    const positiveMs = (value, fallback) => Number.isFinite(Number(value)) && Number(value) > 0
      ? Number(value)
      : fallback;
    return {
      enabled: p.enabled !== false,
      voiceGapMinMs: positiveMs(p.voiceGapMinMs, 6000),
      voiceGapMaxMs: positiveMs(p.voiceGapMaxMs, 14000),
      sendGapMinMs: positiveMs(p.sendGapMinMs, 1200),
      sendGapMaxMs: positiveMs(p.sendGapMaxMs, 3200),
      riskCooldownMs: positiveMs(p.riskCooldownMs, 300000)
    };
  }

  // 与原 bridge.js 中的 randInt 一致：闭区间，随机源可注入。
  const randInt = (min, max) => {
    if (min > max) [min, max] = [max, min];
    return Math.floor(min + random() * (max - min + 1));
  };

  async function qqHttpPaceGate(segments) {
    const pc = qqPaceCfg();
    if (!pc.enabled) return;
    const isVoice = segments.some(segment => segment.type === 'record');
    const gapMin = isVoice ? pc.voiceGapMinMs : pc.sendGapMinMs;
    const gapMax = Math.max(gapMin, isVoice ? pc.voiceGapMaxMs : pc.sendGapMaxMs);

    // 在第一次等待前预约。尚未发出的语音只占语音槽，实际放行后才更新通用间隔。
    const pace = isVoice ? voicePace : generalPace;
    const first = pace.last == null && pace.reserved == null;
    const gap = first ? 0 : randInt(gapMin, gapMax);
    const anchor = Math.max(pace.last ?? 0, pace.reserved ?? 0);
    const scheduledAt = Math.max(now(), qqRiskCooldownUntil, anchor + gap);
    pace.reserved = scheduledAt;

    let loggedCooldown = false;
    let loggedPacing = false;
    for (;;) {
      const at = now();
      const cooldownRemaining = qqRiskCooldownUntil - at;
      if (cooldownRemaining > 0) {
        if (!loggedCooldown) {
          log('[风控] 冷却中，本条发送等 ' + Math.round(cooldownRemaining / 1000) + 's');
          loggedCooldown = true;
        }
        await sleep(cooldownRemaining);
        continue;
      }
      // 事件循环可能延迟唤醒，等待期间也可能收到新的冷却通知。
      const readyAt = Math.max(scheduledAt, (pace.last ?? 0) + gap);
      const waitMs = readyAt - at;
      if (waitMs > 0) {
        if (!loggedPacing && waitMs > 800) {
          log('[风控] 节流：' + (isVoice ? '语音' : '图片') + '等 ' + (waitMs / 1000).toFixed(1) + 's（间隔下限 ' + (gap / 1000).toFixed(1) + 's）');
          loggedPacing = true;
        }
        pace.reserved = Math.max(pace.reserved, readyAt);
        await sleep(waitMs);
        continue;
      }
      if (pace.reserved === scheduledAt || pace.reserved <= at) pace.reserved = null;
      pace.last = at;
      generalPace.last = at;
      return;
    }
  }

  function qqNoteRiskReply(textOut) {
    const msg = String(textOut ?? '');
    if (!QQ_RISK_RE.test(msg)) return false;
    const pc = qqPaceCfg();
    qqRiskCooldownUntil = now() + pc.riskCooldownMs;
    log('[风控] 网关疑似风控：' + msg.slice(0, 120) + ' → 暂停发送 ' + Math.round(pc.riskCooldownMs / 60000) + ' 分钟');
    return true;
  }

  // ── 复读护栏（2026-10-30）：近似重复就轻改 ───────────────────────────────
  // 为什么需要：QQ 判重主要抓「几乎一样的字符串反复发」，同一句话连发几次比
  // 频率更容易触发。这里在发送前拿近期发过的正文做相似度比较，撞车就换标点/加个语气词。
  // 与现有去重窗口一致：10 分钟内的发送才参与复读比对，超过后惰性回收不活跃会话。
  const RECENT_SENT_TTL_MS = 10 * 60 * 1000;
  const MAX_RECENT_CONVERSATIONS = 2000;
  const recentSentTexts = new Map(); // key -> [归一化正文, ...]（最多 12 条）
  const recentSentAt = new Map(); // key -> 该会话最近一次成功发送的毫秒时间

  function pruneRecentSentTexts() {
    const at = now();
    for (const [key, sentAt] of recentSentAt) {
      if (recentSentTexts.has(key) && at - sentAt < RECENT_SENT_TTL_MS) break;
      recentSentTexts.delete(key);
      recentSentAt.delete(key);
    }
  }

  function normalizeForDedupe(s) {
    return String(s ?? '')
      .replace(/[\s\u3000]/g, '')
      .replace(/[，。！？、～~…—\-·,.!?;:；："'“”‘’（）()【】\[\]]/g, '')
      .toLowerCase();
  }

  function levenshteinRatio(a, b) {
    if (!a || !b) return 0;
    if (a === b) return 1;
    if (Math.abs(a.length - b.length) > Math.max(12, b.length * 0.5)) return 0;
    if (a.length * b.length > 40000) return 0.5; // 太长不比精细距离，免得拖住发送链
    const lb = b.length;
    let prev = new Array(lb + 1);
    for (let j = 0; j <= lb; j++) prev[j] = j;
    for (let i = 1; i <= a.length; i++) {
      const cur = [i];
      for (let j = 1; j <= lb; j++) {
        const cost = a[i - 1] === b[j - 1] ? 0 : 1;
        cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
      }
      prev = cur;
    }
    return 1 - prev[lb] / Math.max(a.length, lb);
  }

  function varyIfRepeated(key, part, { commit = true } = {}) {
    pruneRecentSentTexts();
    const norm = normalizeForDedupe(part);
    if (norm.length < 4) return part;
    const hist = recentSentTexts.get(conversationKey(key)) ?? [];
    const dup = hist.some((old) => levenshteinRatio(norm, old) >= 0.88);
    if (commit) rememberSentText(key, norm);
    if (!dup) return part;
    let out = String(part).replace(/[。！？～…，、\s]+$/, '');
    const tails = ['～', '。', '…', '！', '，'];
    out += tails[Math.floor(random() * tails.length)];
    if (random() < 0.5 && !/^(欸|嗯|啊|唔|呃)[，,]/.test(out)) {
      const heads = ['欸，', '嗯，', '啊，', '唔，', '呃，'];
      out = heads[Math.floor(random() * heads.length)] + out;
    }
    log('[去重] 近似重复已换说法：' + String(part).slice(0, 24) + '… → ' + out.slice(0, 24) + '…');
    return out;
  }

  /**
   * 记一条「真的发出去了」的正文（复读护栏的比对历史）。
   *
   * 只在发送成功后记账：发失败的那条用户根本没看见，把它算进历史会让重试
   * 被误判成复读、把同一句话改写成另一句（delivery 重试测试就是这样暴露的）。
   */
  function rememberSentText(key, partOrNorm) {
    pruneRecentSentTexts();
    const norm = normalizeForDedupe(partOrNorm);
    if (norm.length < 4) return;
    const convKey = conversationKey(key);
    const hist = recentSentTexts.get(convKey) ?? [];
    recentSentTexts.set(convKey, [norm, ...hist].slice(0, 12));
    recentSentAt.delete(convKey);
    recentSentAt.set(convKey, now());
    if (recentSentAt.size > MAX_RECENT_CONVERSATIONS) {
      const oldest = recentSentAt.keys().next().value;
      recentSentAt.delete(oldest);
      recentSentTexts.delete(oldest);
    }
  }

  // 清空复读历史；等价于桥接里原有调用 recentSentTexts.clear()。
  // 只清复读历史，不改节流时间戳与风控冷却（与原实现一致）。
  function clear() {
    recentSentTexts.clear();
    recentSentAt.clear();
  }

  return {
    qqPaceCfg,
    qqHttpPaceGate,
    qqNoteRiskReply,
    normalizeForDedupe,
    levenshteinRatio,
    varyIfRepeated,
    rememberSentText,
    recentSentTexts,
    clear
  };
}
