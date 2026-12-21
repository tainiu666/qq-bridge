// 夜煞 · 情绪历史趋势（纯函数、无 IO、无全局状态）
//
// 群趋势记录：  { at, valence }                                   valence ∈ [-1, 1]
// 个人趋势记录：{ at, affinity, grudge, trust, intimacy, reason }  好感可负，其余非负
//
// 分级采样按「距今多久」分桶，桶内只保留最新一条：
//   0 ~ 1 小时        全量保留（仍受总容量限制）
//   1 小时 ~ 24 小时  每 15 分钟一桶
//   24 小时 ~ 7 天    每 2 小时一桶
//   7 天 ~ 30 天      每 12 小时一桶
//   超过 30 天        丢弃
// 总条数上限 TREND_MAX_POINTS，超出时保留最新的部分。
//
// 兼容旧数据：非数组/坏条目一律忽略；时间字段兼容 at/t/ts/time/timestamp（数字或可解析字符串），
// 值字段兼容常见缩写；旧版 0..100 刻度的 valence 自动折算到 -1..1；
// 个人条目缺失的维度沿用上一条已知值（首条缺省 0）；reason 去空白并截断到 TREND_REASON_MAX_CHARS。

export const HOUR_MS = 3600000;
export const DAY_MS = 86400000;

export const TREND_RANGES = Object.freeze({
  '1h': HOUR_MS,
  '24h': DAY_MS,
  '7d': 7 * DAY_MS,
  '30d': 30 * DAY_MS
});

export const TREND_MAX_POINTS = 300;
export const TREND_REASON_MAX_CHARS = 32;
export const TREND_PERSON_METRICS = Object.freeze(['affinity', 'grudge', 'trust', 'intimacy']);
export const TREND_METRIC_LABELS = Object.freeze({
  affinity: '好感', grudge: '记仇', trust: '信任', intimacy: '亲密'
});

export const TREND_SAMPLE_TIERS = Object.freeze([
  Object.freeze({ maxAgeMs: HOUR_MS, bucketMs: 0 }),
  Object.freeze({ maxAgeMs: DAY_MS, bucketMs: 15 * 60000 }),
  Object.freeze({ maxAgeMs: 7 * DAY_MS, bucketMs: 2 * HOUR_MS }),
  Object.freeze({ maxAgeMs: 30 * DAY_MS, bucketMs: 12 * HOUR_MS })
]);

export const TREND_ANOMALY_THRESHOLDS = Object.freeze({
  valenceHigh: 0.9,
  valenceLow: -0.9,
  metricHigh: 95,
  saturationMinPoints: 3,
  saturationMinSpanMs: 3 * DAY_MS,
  largeDeduction: 10,
  dropWindowMs: DAY_MS
});

const FIELD_ALIASES = Object.freeze({
  at: ['at', 't', 'ts', 'time', 'timestamp'],
  valence: ['valence', 'v', 'value', 'mood'],
  affinity: ['affinity', 'aff', 'favor', 'favorability'],
  grudge: ['grudge', 'grievance', 'resentment', 'spite'],
  trust: ['trust'],
  intimacy: ['intimacy', 'intim'],
  reason: ['reason', 'why', 'note', 'summary']
});

function num(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function toMs(v) {
  const n = num(v);
  if (n != null) return n;
  if (typeof v === 'string' && v.trim() !== '') {
    const t = Date.parse(v);
    if (Number.isFinite(t)) return t;
  }
  return null;
}

function clamp(v, lo, hi) {
  return v < lo ? lo : (v > hi ? hi : v);
}

function round(v, digits) {
  const f = 10 ** digits;
  return Math.round(v * f) / f;
}

function pick(obj, field) {
  for (const key of FIELD_ALIASES[field]) {
    if (Object.hasOwn(obj, key) && obj[key] !== undefined) return obj[key];
  }
  return undefined;
}

function cleanReason(v) {
  if (v == null) return '';
  if (typeof v !== 'string' && typeof v !== 'number') return '';
  return String(v).replace(/\s+/g, ' ').trim().slice(0, TREND_REASON_MAX_CHARS);
}

function rawList(history) {
  if (Array.isArray(history)) return history;
  if (history && typeof history === 'object') {
    for (const key of ['points', 'history', 'items', 'list']) {
      if (Array.isArray(history[key])) return history[key];
    }
  }
  return [];
}

function entryKind(raw) {
  if (!raw || typeof raw !== 'object') return 'none';
  if (Array.isArray(raw)) {
    if (raw.length >= 5) return 'person';
    if (raw.length >= 2) return 'group';
    return 'none';
  }
  if (Object.hasOwn(raw,'valence')) return 'group';
  for (const field of [...TREND_PERSON_METRICS, 'reason']) {
    for (const alias of FIELD_ALIASES[field]) {
      if (Object.hasOwn(raw, alias)) return 'person';
    }
  }
  for (const alias of FIELD_ALIASES.valence) {
    if (Object.hasOwn(raw, alias)) return 'group';
  }
  return 'none';
}

function extractAt(raw) {
  if (Array.isArray(raw)) return raw.length ? toMs(raw[0]) : null;
  if (!raw || typeof raw !== 'object') return null;
  return toMs(pick(raw, 'at'));
}

function extractGroup(raw) {
  const at = extractAt(raw);
  if (at == null || at <= 0) return null;
  let v = Array.isArray(raw) ? raw[1] : pick(raw, 'valence');
  let n = num(v);
  if (n == null) return null;
  // 旧版 0..100（或 -100..100）刻度折算到 -1..1
  if (n > 1 || n < -1) n = n / 100;
  return { at, valence: round(clamp(n, -1, 1), 3), ...(raw.reason ? {reason:cleanReason(raw.reason)} : {}) };
}

function extractPerson(raw) {
  const at = extractAt(raw);
  if (at == null || at <= 0) return null;
  const values = {};
  let any = false;
  for (let i = 0; i < TREND_PERSON_METRICS.length; i++) {
    const key = TREND_PERSON_METRICS[i];
    const v = Array.isArray(raw) ? raw[i + 1] : pick(raw, key);
    const n = num(v);
    if (n == null) {
      values[key] = null;
    } else {
      values[key] = round(clamp(n, key==='affinity' ? -100 : 0, 100), 2);
      any = true;
    }
  }
  if (!any) return null;
  const rawReason = Array.isArray(raw) ? raw[5] : pick(raw, 'reason');
  return { at, values, reason: cleanReason(rawReason) };
}

function normalizeInternal(history, now, forcedKind) {
  const list = rawList(history);
  let kind = forcedKind || null;
  if (!kind) {
    kind = 'group';
    for (const raw of list) {
      if (entryKind(raw) === 'person') { kind = 'person'; break; }
    }
  }

  const parsed = [];
  if (kind === 'person') {
    for (const raw of list) {
      const e = extractPerson(raw);
      if (e) parsed.push(e);
    }
  } else {
    for (const raw of list) {
      const e = extractGroup(raw);
      if (e) parsed.push(e);
    }
  }
  if (!parsed.length) return { kind, points: [] };

  parsed.sort((a, b) => a.at - b.at);
  const deduped = [];
  for (const e of parsed) {
    const last = deduped[deduped.length - 1];
    if (last && last.at === e.at) deduped[deduped.length - 1] = e;
    else deduped.push(e);
  }

  const points = [];
  if (kind === 'person') {
    const carried = { affinity: 0, grudge: 0, trust: 0, intimacy: 0 };
    for (const e of deduped) {
      const p = { at: e.at };
      for (const key of TREND_PERSON_METRICS) {
        if (e.values[key] != null) carried[key] = e.values[key];
        p[key] = carried[key];
      }
      p.reason = e.reason;
      points.push(p);
    }
  } else {
    for (const e of deduped) points.push(e);
  }

  const explicitNow = toMs(now);
  const nowMs = explicitNow != null ? explicitNow : points[points.length - 1].at;

  const buckets = new Map();
  for (const p of points) {
    const age = Math.max(0, nowMs - p.at);
    const tierIndex = TREND_SAMPLE_TIERS.findIndex((t) => age <= t.maxAgeMs);
    if (tierIndex < 0) continue;
    const tier = TREND_SAMPLE_TIERS[tierIndex];
    const key = tier.bucketMs > 0
      ? tierIndex + ':' + Math.ceil(p.at / tier.bucketMs)
      : tierIndex + ':' + p.at;
    buckets.set(key, p);
  }
  const sampled = Array.from(buckets.values()).sort((a, b) => a.at - b.at);
  const older = sampled.filter(p=>nowMs-p.at>HOUR_MS);
  const capped = sampled.length > TREND_MAX_POINTS
    ? [...older,...sampled.slice(-(TREND_MAX_POINTS-older.length))] : sampled;
  return { kind, points: capped };
}

/**
 * 清洗/采样一份趋势历史，返回新的紧凑记录数组（绝不修改入参）。
 * history 可为群历史 [{ at, valence }] 或个人历史 [{ at, affinity, grudge, trust, intimacy, reason }]，
 * 也兼容旧字段名/元组/包装对象。now 缺省时以最新一条记录的时间为基准。
 */
export function normalizeTrend(history, now) {
  return normalizeInternal(history, now, null).points;
}

/**
 * 追加一条趋势点并返回重新采样后的新数组（不修改入参）。
 * point 与 history 形态一致：群 { at, valence } 或个人 { at, affinity, grudge, trust, intimacy, reason }。
 * 相同 at 的新点覆盖旧点；与历史形态不符或非法的点会被忽略；采样基准取最新点的时间。
 */
export function appendTrend(history, point) {
  const list = rawList(history);
  let existingKind = null;
  for (const raw of list) {
    const k = entryKind(raw);
    if (k === 'person') { existingKind = 'person'; break; }
    if (k === 'group') existingKind = 'group';
  }
  const pointKind = entryKind(point);
  const kind = existingKind || (pointKind === 'none' ? 'group' : pointKind);
  const base = pointKind === kind && extractAt(point) != null ? list : normalizeInternal(list, null, kind).points;
  if (pointKind === 'none' || pointKind !== kind) return base;
  const pointAt = extractAt(point);
  if (pointAt == null) return base;
  const lastAt = base.reduce((v,p)=>Math.max(v,extractAt(p)||0),pointAt);
  const nowMs = Math.max(lastAt, pointAt);
  return normalizeInternal([...list, point], nowMs, kind).points;
}

function resolveRangeMs(range) {
  const key = String(range ?? '').trim().toLowerCase();
  if (Object.hasOwn(TREND_RANGES, key)) return TREND_RANGES[key];
  if (key === '1d') return TREND_RANGES['24h'];
  return TREND_RANGES['24h'];
}

/**
 * 取最近 range 窗口内的趋势记录（range ∈ '1h' | '24h' | '7d' | '30d'，未知值回退 '24h'）。
 * 窗口为 [now - range, now]，now 缺省时以最新一条记录时间为终点；返回按 at 升序的新数组。
 */
export function trendWindow(history, range = '24h', now) {
  const span = resolveRangeMs(range);
  const points = normalizeInternal(history, now, null).points;
  if (!points.length) return [];
  const endInput = toMs(now);
  const end = endInput != null ? endInput : points[points.length - 1].at;
  const from = end - span;
  return points.filter((p) => p.at >= from && p.at <= end);
}

function formatSpan(ms) {
  if (ms >= DAY_MS) return round(ms / DAY_MS, 1) + '天';
  if (ms >= HOUR_MS) return round(ms / HOUR_MS, 1) + '小时';
  return Math.max(1, Math.round(ms / 60000)) + '分钟';
}

function trailingRun(points, pred) {
  let start = points.length;
  while (start > 0 && pred(points[start - 1])) start--;
  const run = points.slice(start);
  const spanMs = run.length ? run[run.length - 1].at - run[0].at : 0;
  return { run, spanMs };
}

function latestAt(history, members, events) {
  let max = null;
  const take = (at) => {
    if (at != null && (max == null || at > max)) max = at;
  };
  for (const raw of rawList(history)) take(extractAt(raw));
  for (const m of members) {
    if (!m || typeof m !== 'object') continue;
    for (const raw of rawList(m.history)) take(extractAt(raw));
  }
  for (const ev of events) {
    if (ev && typeof ev === 'object') take(toMs(ev.at));
  }
  return max;
}

/**
 * 检测反常并返回中文告警字符串数组（告警只含固定文案、数字与 userId，绝不带 reason/消息原文）。
 * 入参：{ history, members, events, now }
 *   history  群趋势历史 [{ at, valence }]
 *   members  [{ userId, history }]，history 为个人趋势历史
 *   events   applied 事件数组，元素含 { id, w, at, messageId, affinityChange }
 * 识别：群情绪长期极端饱和、成员指标长期饱和、成员好感短时骤降、
 *       单条消息大幅扣分、同一 messageId 重复计分。
 */
export function detectAnomalies(input = {}) {
  const opts = (input && typeof input === 'object') ? input : {};
  const members = Array.isArray(opts.members) ? opts.members : [];
  const events = Array.isArray(opts.events) ? opts.events : [];
  const nowInput = toMs(opts.now);
  const fallbackNow = latestAt(opts.history, members, events);
  const nowMs = nowInput != null ? nowInput : (fallbackNow != null ? fallbackNow : Date.now());
  const th = TREND_ANOMALY_THRESHOLDS;
  const alerts = [];
  const push = (text) => { if (!alerts.includes(text)) alerts.push(text); };

  const groupPoints = normalizeInternal(opts.history, nowMs, 'group').points;
  for (const high of [true, false]) {
    const hit = trailingRun(groupPoints, (p) => (high ? p.valence >= th.valenceHigh : p.valence <= th.valenceLow));
    if (hit.run.length >= th.saturationMinPoints && hit.spanMs >= th.saturationMinSpanMs) {
      const edge = high ? th.valenceHigh : th.valenceLow;
      push('群情绪连续' + formatSpan(hit.spanMs) + '持续饱和在' + (high ? '高位' : '低位')
        + '（valence ' + (high ? '≥' : '≤') + ' ' + edge + '）');
    }
  }

  for (const m of members) {
    if (!m || typeof m !== 'object') continue;
    const uid = String(m.userId ?? '').trim().slice(0, 40) || '未知成员';
    const pts = normalizeInternal(m.history, nowMs, 'person').points;
    if (!pts.length) continue;
    for (const key of TREND_PERSON_METRICS) {
      const hit = trailingRun(pts, (p) => p[key] >= th.metricHigh);
      if (hit.run.length >= th.saturationMinPoints && hit.spanMs >= th.saturationMinSpanMs) {
        const lastVal = hit.run[hit.run.length - 1][key];
        push('成员 ' + uid + ' 的' + TREND_METRIC_LABELS[key] + '连续' + formatSpan(hit.spanMs)
          + '饱和在 ' + lastVal + '（≥ ' + th.metricHigh + '）');
      }
    }
    let worst = null;
    for (let i = 1; i < pts.length; i++) {
      const prev = pts[i - 1];
      const cur = pts[i];
      const dt = cur.at - prev.at;
      if (dt <= 0 || dt > th.dropWindowMs) continue;
      const drop = round(prev.affinity - cur.affinity, 2);
      if (drop >= th.largeDeduction && (!worst || drop > worst.drop)) {
        worst = { drop, dt, from: prev.affinity, to: cur.affinity };
      }
    }
    if (worst) {
      push('成员 ' + uid + ' 好感在' + formatSpan(worst.dt) + '内骤降 ' + worst.drop
        + '（' + worst.from + ' → ' + worst.to + '）');
    }
  }

  const messageGroups = new Map();
  events.forEach((ev, index) => {
    if (!ev || typeof ev !== 'object') return;
    const change = num(ev.affinityChange);
    if (change == null || change === 0) return;
    const mid = ev.messageId == null ? '' : String(ev.messageId).trim();
    const key = mid ? 'm:' + mid : 'i:' + index;
    let g = messageGroups.get(key);
    if (!g) {
      g = { net: 0, count: 0 };
      messageGroups.set(key, g);
    }
    g.net = round(g.net + change, 2);
    g.count += 1;
  });
  for (const g of messageGroups.values()) {
    if (g.count >= 2) {
      push('同一条消息被重复计分 ' + g.count + ' 次，好感累计变化 ' + g.net);
    }
  }
  for (const g of messageGroups.values()) {
    if (g.net <= -th.largeDeduction) {
      push('单条消息大幅扣分：好感累计变化 ' + g.net + '（' + g.count + ' 条计分事件）');
    }
  }
  return alerts;
}

export default {
  HOUR_MS,
  DAY_MS,
  TREND_RANGES,
  TREND_MAX_POINTS,
  TREND_REASON_MAX_CHARS,
  TREND_PERSON_METRICS,
  TREND_METRIC_LABELS,
  TREND_SAMPLE_TIERS,
  TREND_ANOMALY_THRESHOLDS,
  normalizeTrend,
  appendTrend,
  trendWindow,
  detectAnomalies
};
