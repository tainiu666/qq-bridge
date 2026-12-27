import { runChat } from './chat-core.js';

// 唤醒配置纯策略：默认配置、配置语义比较、沉睡/观察闸门、唤醒原因与批量窗口。
// 全部是纯函数（给定输入 → 给定输出）：不读文件、不写状态、不起定时器、不连 QQ。
//
// 为什么单独一个模块：
//   · 唤醒配置是「她会不会永远不说话」的唯一开关，规则又散在几千行桥接里，
//     改一处很容易踩到另一处（合并窗口升级、防永眠、沉睡前观察互相牵连）；
//   · 抽成纯策略以后，这些规则可以用离线用例一条条钉住，桥接只留
//     「谁来调用、改完落哪个文件、起哪个定时器」。
//
// 兼容性承诺：
//   · 配置对象的字段集合（mode / infinite / sleepUntil / triggers / batchWindowMs 及运行态
//     计数器）与落盘格式一个字段都不变；
//   · sameWakeConfig 只比配置语义，绝不比运行态，否则幂等提交永远不成立；
//   · 默认值的来源仍是 config.json 的 socialV2.wake（本模块只接收已解析的配置对象）。

/** triggers 的唯一合法字段集合。写入与加载都按它过滤：
 *  旧写法把模型传来的任意键原样并入、持久化、再回给模型，等于给了一个
 *  「用 1MB 垃圾键把状态文件与每轮提示词撑大」的入口。 */
export const WAKE_TRIGGER_KEYS = Object.freeze(['atMention', 'nameMention', 'speakerIds', 'keywords', 'question', 'poke', 'anyMessage', 'probability']);

/** 唤醒原因优先级：窗口内后到的唤醒只有更高优先级才能改写待发原因。 */
export const WAKE_PRIORITY = Object.freeze({
  private: 100,
  atMention: 90,
  followup: 82,
  videoClip: 88,
  poke: 85,
  question: 80,
  speaker: 75,
  nameMention: 70,
  keyword: 60,
  anyMessage: 50,
  catchup: 45,
  replyCheck: 40,
  timeout: 30,
  proactiveCheck: 20,
  voicelab: 10
});

/** 只有这些唤醒是由具体某条消息触发的，@seq 后缀才有意义。 */
export const SEQ_WAKE_BASES = Object.freeze(['private', 'atMention', 'videoClip', 'nameMention', 'followup', 'keyword', 'question', 'speaker', 'anyMessage', 'probability']);

/** 与「未读消息」无关的唤醒原因（定时器/引导）。它们不该被塞假 seq。 */
export const TIMER_WAKE_REASONS = Object.freeze(['timeout', 'replyCheck', 'proactiveCheck', 'bootstrap', 'admin']);

/** 点名类唤醒在群里必须尽快交给模型，不能被批量窗口拖住。 */
export const DIRECTED_BATCH_MS = 2000;
/** 批量窗口边界：1 秒 ~ 1 小时，与 boundedTimerDelay 的约束一致。 */
export const BATCH_MIN_MS = 1000;
export const BATCH_MAX_MS = 3600000;
export const BATCH_FALLBACK_MS = 5000;

/** 「收尾/告别」语气：主人说了就算自然结束，不用等她等满观察窗口。 */
export const EXPLICIT_END_RE = /(?:(?:不聊了|不说了|晚安|睡了|先睡了|先下了|拜拜|再见|先走了|我走了|撤了|我去忙|先忙了|下次再聊|下次聊|散了吧|就到这|先这样|就这样吧|睡觉了|我去洗澡|我去吃饭了)[吧啦喽哟哦啊呀]*|^(?:下了|88|886))[\s。！!…~～]*$/u;
/** 主人一声令下就能收尾：只有 owner 本人说的才算，群里别人说「晚安」不算。 */
export const OWNER_SLEEP_COMMAND_RE = /(?:去睡|去潜水|去休息|去歇着|先睡|先潜水|先休息|睡吧|潜水吧|休息吧|下线吧|不聊了|别聊了|散了吧|去忙吧|不打扰你了)[吧啦喽哦啊呀\s。！!…~～]*$/u;

const asText = (value) => String(value ?? '');

/** 回问句是否在问「她」：桥接那边有一套很长的规则，这里只接收判定结果。 */
const neverDirected = () => false;

/**
 * 归一化「指定群友发言唤醒」名单：
 *  - 只保留正整数 QQ 号（字符串形式），拒绝 null/对象/"null"/非法字符等脏数据；
 *  - 去重并限制上限，避免唤醒名单无限膨胀/被恶意塞入异常值；
 *  - undefined/null 都视为「不启用」（空数组）。
 */
export function normalizeSpeakerIds(value, limit = 20) {
  if (value === undefined || value === null) return [];
  const rawList = Array.isArray(value) ? value : String(value).split(/[,，\s]+/);
  const seen = new Set();
  const clean = [];
  for (const v of rawList) {
    const s = asText(v).trim();
    if (!/^[1-9]\d*$/.test(s)) continue;
    if (seen.has(s)) continue;
    seen.add(s);
    clean.push(s);
    if (clean.length >= limit) break;
  }
  return clean;
}

/** 只保留已知字段：source 优先、fallback 兜底，其它键一律丢弃。 */
export function pickWakeTriggers(source, fallback = {}) {
  const out = {};
  const src = source && typeof source === 'object' ? source : {};
  const fb = fallback && typeof fallback === 'object' ? fallback : {};
  for (const name of WAKE_TRIGGER_KEYS) {
    const value = Object.prototype.hasOwnProperty.call(src, name) ? src[name] : fb[name];
    if (value !== undefined) out[name] = value;
  }
  return out;
}

/**
 * 默认唤醒配置。
 *
 * now/random 显式注入：定时唤醒的截止时刻是随机抽的，测试必须能把它钉死，
 * 否则「有限潜水」这条路径永远只能靠肉眼验。
 */
export function createDefaultWakeConfig(wakeConfig = {}, { now = Date.now(), random = Math.random } = {}) {
  const w = wakeConfig && typeof wakeConfig === 'object' ? wakeConfig : {};
  const defaultMode = w.defaultMode === 'active' ? 'active' : 'diving';
  const defaultInfinite = w.recommendedDefaultInfinite !== false;
  const recMin = Number(w.recommendedSleepMinMs) || 300000;
  const recMax = Number(w.recommendedSleepMaxMs) || 7200000;
  let finiteMs = recMin + random() * Math.max(0, recMax - recMin);
  const hardMin = Math.max(0, Number(w.sleepMinMs) || 0);
  const hardMax = Number(w.sleepMaxMs) || 0;
  if (hardMin > 0 && finiteMs < hardMin) finiteMs = hardMin;
  if (hardMax > 0 && finiteMs > hardMax) finiteMs = hardMax;
  return {
    mode: defaultMode,
    infinite: defaultInfinite,
    sleepUntil: defaultInfinite ? null : new Date(now + Math.round(finiteMs)).toISOString(),
    triggers: {
      atMention: w.recommendedAtMention !== false,
      nameMention: w.recommendedNameMention !== false,
      speakerIds: [],
      keywords: Array.isArray(w.recommendedKeywords) ? w.recommendedKeywords.map(String) : [],
      question: w.recommendedQuestion !== false,
      poke: w.recommendedPoke !== false,
      anyMessage: defaultMode === 'active',
      probability: Math.min(1, Math.max(0, Number(w.recommendedProbability) || 0))
    },
    batchWindowMs: Math.max(1000, Number(w.batchWindowMs) || BATCH_FALLBACK_MS),
    lastWakeAt: 0,
    wakeCount: 0,
    noActionCount: 0,
    confirmedAt: 0,
    confirmedBy: 'default'
  };
}

/**
 * 把「仍使用默认唤醒配置」的会话刷新为当前推荐/默认参数。
 * 只有 confirmedBy === 'default' 的会话才会被刷新；AI 或管理员显式设置过的
 * （set_wake_config / mark_read / config.json）不会被覆盖 —— 这是「重启后设置没被吃回去」
 * 的那条不变式，别在这里放宽。
 */
export function refreshDefaultWakeConfig(state, { makeDefault = () => createDefaultWakeConfig(), resetDeadline = false } = {}) {
  if (!state || !state.wakeConfig) return false;
  if (state.wakeConfig.confirmedBy !== 'default') return false;
  const def = makeDefault();
  const old = state.wakeConfig;
  if (!resetDeadline && !def.infinite && !old.infinite && Number.isFinite(Date.parse(old.sleepUntil))) {
    def.sleepUntil = old.sleepUntil;
  }
  state.wakeConfig = {
    ...def,
    lastWakeAt: old.lastWakeAt || 0,
    wakeCount: old.wakeCount || 0,
    noActionCount: old.noActionCount || 0,
    confirmedAt: old.confirmedAt || 0,
    confirmedBy: 'default'
  };
  return true;
}

/**
 * 两份唤醒配置在「配置语义」上是否相同（配合幂等提交）。
 * 只比真正影响行为的字段：mode / infinite / sleepUntil / batchWindowMs / triggers。
 * 绝不比 lastWakeAt、wakeCount、noActionCount、confirmedAt、confirmedBy 这些运行态，
 * 否则同一份配置永远「不相等」，幂等判断形同虚设。
 */
export function sameWakeConfig(a, b) {
  if (!a || !b) return false;
  if (a.mode !== b.mode) return false;
  if (Boolean(a.infinite) !== Boolean(b.infinite)) return false;
  if ((a.sleepUntil ?? null) !== (b.sleepUntil ?? null)) return false;
  if (Number(a.batchWindowMs) !== Number(b.batchWindowMs)) return false;
  const ta = a.triggers ?? {};
  const tb = b.triggers ?? {};
  for (const k of ['atMention', 'nameMention', 'question', 'anyMessage', 'poke']) {
    if (Boolean(ta[k]) !== Boolean(tb[k])) return false;
  }
  if (Math.abs((Number(ta.probability) || 0) - (Number(tb.probability) || 0)) > 1e-9) return false;
  const joinList = (v) => (Array.isArray(v) ? v.map(String).join('\u0001') : '');
  if (joinList(ta.keywords) !== joinList(tb.keywords)) return false;
  if (joinList(ta.speakerIds) !== joinList(tb.speakerIds)) return false;
  return true;
}

/** diving 且不接任何消息 = 沉睡/潜水状态，需要先观察才能收尾。 */
export function isSleepingConfig(wakeConfig) {
  if (!wakeConfig) return false;
  if (wakeConfig.mode === 'active' || wakeConfig.triggers?.anyMessage) return false;
  return true;
}

/** 最后一条真人消息是不是「告别/收尾」语气。 */
export function hasExplicitEnd(state) {
  const recent = Array.isArray(state?.recentMessages) ? state.recentMessages : [];
  const last = [...recent].reverse().find((m) => m && !m.isSelf);
  if (!last) return false;
  return EXPLICIT_END_RE.test(asText(last.tail || last.plain || last.text));
}

/** 最后一条真人消息是不是主人本人下的「去睡/去潜水」命令。 */
export function ownerSleepCommand(state, ownerQQ) {
  try {
    const recent = Array.isArray(state?.recentMessages) ? state.recentMessages : [];
    const last = [...recent].reverse().find((m) => m && !m.isSelf);
    if (!last) return false;
    const ownerId = asText(ownerQQ);
    const uid = asText(last.userId ?? last.senderId);
    const isOwnerMsg = last.isOwner === true || (ownerId !== '' && uid === ownerId);
    if (!isOwnerMsg) return false;
    const text = asText(last.text || last.plain);
    return OWNER_SLEEP_COMMAND_RE.test(text) || EXPLICIT_END_RE.test(text);
  } catch {
    return false;
  }
}

/** 沉睡前强制观察窗口：不能超过等待工具真正能执行的预算（MCP 单次最多 560 秒）。 */
export function preSleepObservationMs(socialV2Config = {}) {
  const wait = socialV2Config?.wait ?? {};
  const endpointMaxMs = Math.max(100, Number(wait.minMs) || 5000, Number(wait.maxMs) || 600000);
  return Math.min(560000, endpointMaxMs, Math.max(0, Number(socialV2Config?.wake?.preSleepWaitMs) || 180000));
}

/**
 * 沉睡前观察闸门。
 *
 * 主路径必须是她自己 qq_wait_for_messages 等满一轮（preSleepWaitSatisfiedAt），
 * 或等过并看过新消息后决定不参与（preSleepWaitObservedAt）。群里本来就安静不算她的观察 ——
 * 否则她可以白嫖掉观察窗口，表现就是「说完就潜水」。
 */
export function preSleepWaitBlocked(state, { socialV2Config = {}, waitToolEnabled = true } = {}) {
  if (!state) return false;
  const w = socialV2Config?.wake ?? {};
  if (w.preSleepWaitEnabled === false || !waitToolEnabled) return false;
  if (hasExplicitEnd(state)) return false;
  if (state.preSleepWaitSatisfiedAt && (!state.lastIncomingAt || state.lastIncomingAt <= state.preSleepWaitSatisfiedAt)) return false;
  if (state.preSleepWaitObservedAt && (!state.lastIncomingAt || state.lastIncomingAt <= state.preSleepWaitObservedAt)) return false;
  return true;
}

/**
 * 沉睡前观察窗口的可复现状态快照（mark_read 的 needWait 与离线回归共用）。
 *
 * waitId 标记本轮观察要求，不表示等待工具已经启动。
 *   · 新消息到达（lastIncomingAt）会刷新起点；
 *   · 已经过期的 satisfied/observed 时间不算进度（preSleepWaitBlocked 已经这样判）；
 *   · episodeStart 由调用方持久化（落在 preSleepWaitAccumMs），重启后仍是同一轮，幂等；
 *   · 只有完整等待才算满足，不能用上次来信或被拦截后的时间折抵。
 *   · suggested.timeoutMs 永远是整窗 —— 等待工具只认单次 >= 观察窗口 的等待。
 */
export function preSleepWaitPlan(state, {
  socialV2Config = {},
  waitToolEnabled = true,
  blocked,
  totalMs,
  now = Date.now(),
  episodeStart = 0
} = {}) {
  const waitMs = Number.isFinite(Number(totalMs)) && Number(totalMs) >= 0
    ? Math.round(Number(totalMs))
    : preSleepObservationMs(socialV2Config);
  const isBlocked = blocked === undefined
    ? preSleepWaitBlocked(state, { socialV2Config, waitToolEnabled })
    : !!blocked;
  if (!isBlocked || waitMs <= 0) {
    return {
      blocked: false,
      totalMs: waitMs,
      elapsedMs: waitMs,
      remainingMs: 0,
      episodeStart: 0,
      rolled: false,
      nextAction: null,
      suggested: { purpose: 'messages', timeoutMs: 0 },
      waitId: null
    };
  }
  const startHint = Math.max(
    Number(episodeStart) > 0 ? Number(episodeStart) : 0,
    Number(state?.lastIncomingAt) > 0 ? Number(state.lastIncomingAt) : 0,
    Number(state?.preSleepWaitSatisfiedAt) > 0 ? Number(state.preSleepWaitSatisfiedAt) : 0,
    Number(state?.preSleepWaitObservedAt) > 0 ? Number(state.preSleepWaitObservedAt) : 0
  );
  const start = startHint > 0 && startHint <= now ? startHint : now;
  return {
    blocked: true,
    totalMs: waitMs,
    elapsedMs: 0,
    remainingMs: waitMs,
    episodeStart: start,
    rolled: false,
    nextAction: { tool: 'qq_wait_for_messages', args: { purpose: 'messages', timeoutMs: waitMs } },
    suggested: { purpose: 'messages', timeoutMs: waitMs },
    waitId: 'psw-' + start
  };
}

/**
 * 唤醒安全性：hard（事件类）/ timed（定时）/ soft（概率）三档，加上「配置是否过期未确认」。
 * 端点把这份结果原样回给模型与控制台，字段名与取值形态保持原样（含非布尔真值）。
 */
export function computeWakeSafety(wakeConfig, { now = Date.now() } = {}) {
  const tr = wakeConfig?.triggers || {};
  const hard = wakeConfig?.mode === 'active' || tr.anyMessage || tr.atMention || tr.nameMention || tr.question || tr.poke ||
    (Array.isArray(tr.keywords) && tr.keywords.length > 0) ||
    normalizeSpeakerIds(tr.speakerIds).length > 0;
  const timed = !wakeConfig?.infinite && wakeConfig?.sleepUntil && Date.parse(wakeConfig.sleepUntil) > now;
  const soft = Number(tr.probability) > 0;
  const guaranteed = hard || timed || soft;
  const confirmedNum = Number(wakeConfig?.confirmedAt);
  const stale = !wakeConfig?.confirmedAt || !Number.isFinite(confirmedNum) || now - confirmedNum > 24 * 60 * 60 * 1000;
  return { hard, timed, soft, guaranteed, stale };
}

/**
 * 防「永眠」判据：当前配置是否至少有一个能把她叫醒的途径。
 * 没有的话桥接会把配置重置回默认值（本模块只回答「能不能醒」，不动状态）。
 */
export function isWakeable(wakeConfig, { now = Date.now() } = {}) {
  if (!wakeConfig) return false;
  const tr = wakeConfig.triggers && typeof wakeConfig.triggers === 'object' ? wakeConfig.triggers : {};
  const timed = !wakeConfig.infinite && wakeConfig.sleepUntil
    && Number.isFinite(Date.parse(wakeConfig.sleepUntil)) && Date.parse(wakeConfig.sleepUntil) > now;
  return Boolean(
    wakeConfig.mode === 'active' || tr.anyMessage || tr.atMention || tr.nameMention || tr.poke ||
    (Array.isArray(tr.keywords) && tr.keywords.length > 0) || tr.question || Number(tr.probability) > 0 ||
    normalizeSpeakerIds(tr.speakerIds).length > 0 || timed
  );
}

/** 唤醒原因可能带子类型（keyword:小鲸鱼、speaker:昵称），取冒号前的基名。 */
export function wakeReasonBase(reason) {
  return asText(reason).replace(/@seq\d+$/, '').split(':')[0];
}

/** 唤醒原因里带的本地 seq（形如 atMention@seq194），没有就 null。 */
export function wakeReasonSeq(reason) {
  const match = /@seq(\d+)$/.exec(asText(reason).trim());
  if (!match) return null;
  const seq = Number(match[1]);
  return Number.isSafeInteger(seq) && seq > 0 ? seq : null;
}

export function wakePriority(reason) {
  return WAKE_PRIORITY[wakeReasonBase(reason)] ?? 0;
}

/** 给唤醒原因补上触发消息的 seq，并拒绝给定时器类原因加后缀。 */
export function wakeReasonWithSeq(reason, seq) {
  const base = asText(reason).trim();
  if (!base) return base;
  if (wakeReasonSeq(base)) return base;
  // 事件类（poke/voicelab/catchup）都不该被塞一个假 seq，
  // 否则提示词里按 reason 精确匹配的分支会全部落空。
  const name = base.replace(/@seq\d+$/, '').split(':')[0];
  if (!SEQ_WAKE_BASES.includes(name)) return base;
  const n = Number(seq);
  if (!Number.isSafeInteger(n) || n <= 0) return base;
  return base + '@seq' + n;
}

export function isDirectedWakeReason(reason) {
  return ['private', 'atMention', 'videoClip', 'nameMention', 'followup', 'poke'].includes(wakeReasonBase(reason));
}

export function isTimerWakeReason(reason) {
  return TIMER_WAKE_REASONS.includes(wakeReasonBase(reason));
}

/**
 * 一条入站消息该以哪个原因唤醒她（null = 不唤醒）。
 *
 * 顺序即业务语义，别调换：
 *   · 私聊永远直呼（不参与群里的「别人在聊」判断）；
 *   · 明确拒绝不唤醒；明确点名（@/引用自己/叫名字）优先于 anyMessage 与任何概率；
 *   · anyMessage 是定向之后的普通兜底（仍在关键词之前），定向关闭或未命中时接管；
 *   · 明确发给别人的对话不升级定向，也不升级成「问她」；
 *   · 概率只在「没有指向别人」时才掷骰子。
 */
export function evaluateWakeTrigger({
  triggers = {},
  kind = 'group',
  event = null,
  plainText = '',
  address = null,
  recentMessages = [],
  quoteTargetIsSelf = false,
  videoClipEnabled = true,
  hasVideoClipDirective = false,
  isDirectedAtAi = neverDirected,
  random = Math.random
} = {}) {
  if (kind === 'private') return 'private';
  // 明确拒绝：直接不唤醒，不能借点名/视频/普通兜底升级成定向。
  if (address === 'declined') return null;
  if (videoClipEnabled && hasVideoClipDirective) return 'videoClip';
  const tr = triggers || {};
  const latest = Array.isArray(recentMessages) ? recentMessages.at(-1) : undefined;
  const addressedToOther = address === 'other' || address === 'discussion'
    || (!address && latest?.previousAddress === 'other');
  // 定向判断先于普通兜底：全开时 @/引用/点名仍然拿到定向原因与 2 秒额度。
  // 明确发给别人的对话不升级定向；定向关闭或未命中时再走 anyMessage 兜底。
  if (!addressedToOther) {
    if (tr.atMention) {
      const atSelf = Array.isArray(event?.message)
        && event.message.some((seg) => seg?.type === 'at' && String(seg.data?.qq) === String(event?.self_id ?? ''));
      if (atSelf || quoteTargetIsSelf) return 'atMention';
    }
    if (tr.nameMention && address === 'name') return 'nameMention';
  }
  if (tr.anyMessage) return 'anyMessage';
  if (Array.isArray(tr.keywords) && tr.keywords.length) {
    const lower = asText(plainText).toLowerCase();
    const [position] = runChat('keywords', () => {
      if (lower.length > 65536 || tr.keywords.length > 1024) return null;
      const data = [];
      const append = text => {
        data.push(text.length);
        for (let i = 0; i < text.length; i++) data.push(text.charCodeAt(i));
      };
      append(lower);
      let work = 0;
      for (const kw of tr.keywords) {
        const word = asText(kw).toLowerCase();
        work += word.length * lower.length;
        if (work > 4000000 || data.length + word.length + 1 > 262144) return null;
        append(word);
      }
      return data;
    }, () => {
      for (const [i, kw] of tr.keywords.entries()) {
        const kwStr = asText(kw).toLowerCase();
        if (!kwStr) continue;
        // 短英文/数字关键词（如 DS/R1）用词边界匹配，避免 ADS/BDSM/DSL 误触发。
        if (/^[a-z0-9]+$/.test(kwStr) && kwStr.length <= 4) {
          if (new RegExp(`\\b${kwStr}\\b`, 'i').test(lower)) return [i + 1];
        } else if (lower.includes(kwStr)) {
          return [i + 1];
        }
      }
      return [0];
    });
    if (position) return 'keyword:' + tr.keywords[position - 1];
  }
  if (!addressedToOther && tr.question && isDirectedAtAi(plainText)) return 'question';
  if (Array.isArray(tr.speakerIds) && tr.speakerIds.length) {
    const speakerId = asText(event?.user_id ?? event?.sender?.user_id);
    if (speakerId && tr.speakerIds.some((id) => asText(id) === speakerId)) {
      const senderLabel = event?.sender?.card || event?.sender?.nickname || speakerId;
      return `speaker:${senderLabel}`;
    }
  }
  if (!addressedToOther && Number(tr.probability) > 0 && random() < Number(tr.probability)) return 'probability';
  return null;
}

/** 边界内的定时延迟（与桥接 boundedTimerDelay 同口径，避免两套夹取规则）。 */
export function boundedDelayMs(value, fallback = 0, min = 0, max = BATCH_MAX_MS) {
  const n = Number(value);
  return Math.min(max, Math.max(min, Math.round(Number.isFinite(n) ? n : fallback)));
}

/** 批量窗口：配置里的 batchWindowMs，缺省 5 秒，夹在 1 秒 ~ 1 小时。 */
export function batchWindowMsOf(wakeConfig, fallback = BATCH_FALLBACK_MS) {
  return boundedDelayMs(Number(wakeConfig?.batchWindowMs) || fallback, fallback, BATCH_MIN_MS, BATCH_MAX_MS);
}

/** 群里的点名唤醒必须尽快投递：批量窗口再长也不等，最多 2 秒。 */
export function directedBatchMs(configuredBatchMs, directed) {
  return directed ? Math.min(configuredBatchMs, DIRECTED_BATCH_MS) : configuredBatchMs;
}

/**
 * 合并窗口内已有一条待发唤醒时，新来的这条要不要改写待发原因。
 *  - 点名类与普通类的优先级顺序不同：点名永远升值（先概率后 @ 不能仍按概率唤醒）；
 *  - 同优先级时，主人发的消息赢；其余保持先到先得，避免被连发消息反复改写。
 */
export function shouldUpgradePendingWake({
  pendingReason,
  newReason,
  pendingDirected = false,
  directed = false,
  pendingOwner = false,
  owner = false
} = {}) {
  const priorityDelta = wakePriority(newReason) - wakePriority(pendingReason);
  const ownerWinsTie = priorityDelta === 0 && directed && owner === true && pendingOwner !== true;
  return directed !== pendingDirected ? directed : (priorityDelta > 0 || ownerWinsTie);
}

/**
 * 滑动批量窗口：窗口内每来一条就往后滑 2 秒，总时长封顶 min(3 倍基础窗口, 基础+12s)。
 * 不滑的话她会被第一条消息叫醒，等生成完回来话题已经翻页，表现就是「看错话、回错话」。
 */
export function slideBatchDelayMs({ baseMs, initialMs = 0, extends: extended = 0, elapsedMs = 0 } = {}) {
  const base = boundedDelayMs(baseMs, BATCH_FALLBACK_MS, BATCH_MIN_MS, BATCH_MAX_MS);
  const ext = Math.min((Number(extended) || 0) + 1, 10);
  const capMs = Math.min(BATCH_MAX_MS, Math.max(base, Number(initialMs) || 0) + Math.min(base * 2, 12000));
  const elapsed = Math.max(0, Number(elapsedMs) || 0);
  const delayMs = Math.max(1, Math.min(capMs - elapsed, base + ext * 2000));
  return { extends: ext, capMs, delayMs };
}
