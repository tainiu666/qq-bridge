import { esc } from './display.js';

// 8 维默认情绪轴：joy/trust/fear/surprise/sadness/disgust/anger/anticipation。
const DETAIL_DIM_KEYS = ['joy', 'trust', 'fear', 'surprise', 'sadness', 'disgust', 'anger', 'anticipation'];
const DETAIL_DIM_NAMES = ['愉悦', '信任', '恐惧', '惊讶', '悲伤', '厌恶', '愤怒', '期待'];
const DIM_LABELS = {
  joy: '愉悦', happy: '开心', happiness: '开心', excited: '兴奋', trust: '信任', fear: '恐惧', afraid: '害怕',
  surprise: '惊讶', surprised: '惊讶', sadness: '悲伤', sad: '难过', disgust: '厌恶', anger: '愤怒', angry: '生气',
  anticipation: '期待', calm: '平静', neutral: '平静', anxious: '焦虑', tired: '疲惫', shy: '害羞', lonely: '孤单',
  touched: '感动', bored: '无聊', confused: '困惑', proud: '得意', jealous: '吃醋', guilty: '愧疚', love: '爱意',
};
const PLAN_LABELS = {
  mood: { happy: '开心', sad: '难过', angry: '生气', anxious: '焦虑', calm: '平静', excited: '兴奋', tired: '疲惫', shy: '害羞', neutral: '平静', lonely: '孤单', touched: '感动', bored: '无聊', confused: '困惑', proud: '得意', jealous: '吃醋', guilty: '愧疚', afraid: '害怕', surprised: '惊讶' },
  attitude: { gentle: '温柔', warm: '热情', neutral: '平和', cold: '冷淡', playful: '俏皮', serious: '认真', protective: '护短', teasing: '调戏', distant: '疏离', firm: '坚定', sarcastic: '阴阳怪气' },
  replyStyle: { short: '简短', concise: '精炼', detailed: '详细', casual: '随性', warm: '温暖', humorous: '幽默', serious: '严肃', playful: '俏皮', poetic: '诗意', blunt: '直接' },
  voiceProfile: { default: '默认', soft: '软萌', gentle: '温柔', bright: '明亮', calm: '冷静', cute: '可爱', mature: '成熟', husky: '低沉', energetic: '元气', whisper: '耳语' },
  stickerMood: { none: '不发表情', happy: '开心', sad: '难过', angry: '生气', shy: '害羞', cute: '卖萌', funny: '搞笑', sleepy: '困倦', surprised: '惊讶', love: '爱心' },
};
const LAYER_DEFS = [
  ['global', '全局', function (member, global) { return global; }],
  ['group', '群', function (member, global, group) { return group; }],
  ['personal', '个人', function (member) { return member.personal ? member.personal.mood : undefined; }],
  ['immediate', '即时', function (member) { return member.personal && member.personal.reaction ? member.personal.reaction.mood : undefined; }],
  ['final', '最终', function (member) { return member.plan ? member.plan.moodValues : undefined; }],
];

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function finite(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function clamp01(value) {
  return Math.max(0, Math.min(1, value));
}

function fmtNum(value, digits) {
  const n = finite(value);
  if (n === null) return '—';
  const d = digits === undefined ? 2 : digits;
  const rounded = Number(n.toFixed(d));
  return String(Object.is(rounded, -0) ? 0 : rounded);
}

function fmtSigned(value, digits) {
  const n = finite(value);
  if (n === null) return '—';
  return (n > 0 ? '+' : '') + fmtNum(n, digits);
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function isNumericText(text) {
  if (!text) return false;
  let seenDigit = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch >= '0' && ch <= '9') { seenDigit = true; continue; }
    if (i === 0 && (ch === '+' || ch === '-')) continue;
    if (ch === '.') continue;
    return false;
  }
  return seenDigit;
}

function toDate(value) {
  if (value === null || value === undefined || value === '' || value === 0 || value === false) return null;
  let date;
  if (value instanceof Date) date = new Date(value.getTime());
  else if (typeof value === 'number') date = new Date(value);
  else if (typeof value === 'string' && value.trim() !== '') {
    const raw = value.trim();
    date = new Date(isNumericText(raw) ? Number(raw) : raw);
  } else return null;
  return Number.isFinite(date.getTime()) ? date : null;
}

function formatTime(value) {
  const d = toDate(value);
  if (!d) return '—';
  return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate())
    + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
}

function formatBytes(value) {
  const n = finite(value);
  if (n === null || n < 0) return '—';
  if (n < 1024) return fmtNum(n, n % 1 === 0 ? 0 : 1) + ' B';
  const units = ['KB', 'MB', 'GB', 'TB'];
  let scaled = n;
  let index = -1;
  do { scaled /= 1024; index += 1; } while (scaled >= 1024 && index < units.length - 1);
  return fmtNum(scaled, 1) + ' ' + units[index];
}

function hasValue(value) {
  if (value === null || value === undefined) return false;
  if (typeof value === 'string') return value.trim() !== '';
  if (typeof value === 'number') return Number.isFinite(value);
  return true;
}

function plainText(value, fallback) {
  const fb = fallback === undefined ? '—' : fallback;
  if (value === null || value === undefined) return fb;
  if (typeof value === 'string') return value === '' ? fb : value;
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : fb;
  if (typeof value === 'boolean' || typeof value === 'bigint') return String(value);
  if (value instanceof Date) return formatTime(value);
  try {
    const text = JSON.stringify(value);
    return text === undefined || text === 'null' ? fb : text;
  } catch (error) {
    return fb;
  }
}

function compactValue(value) {
  if (value === null || value === undefined || value === '') return '—';
  if (Array.isArray(value)) {
    const parts = value.map(function (item) { return compactValue(item); })
      .filter(function (item) { return item && item !== '—'; });
    return parts.length ? parts.join('、') : '—';
  }
  if (typeof value === 'object') {
    if (value instanceof Date) return formatTime(value);
    const parts = Object.keys(value).map(function (key) { return key + ': ' + compactValue(value[key]); });
    return parts.length ? parts.join('；') : '—';
  }
  return plainText(value);
}

function equalityKey(value) {
  if (!hasValue(value)) return null;
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number') return String(value);
  if (typeof value === 'boolean') return String(value);
  try {
    const text = JSON.stringify(value);
    return text === undefined ? String(value) : text;
  } catch (error) {
    return String(value);
  }
}

function statHtml(field, label, value) {
  return '<div class="ed-stat" data-field="' + esc(field) + '"><span class="ed-stat-label">' + esc(label)
    + '</span><span class="ed-stat-value">' + esc(value) + '</span></div>';
}

function planLabel(kind, value) {
  if (value === null || value === undefined || value === '') return '—';
  const raw = plainText(value, '—');
  if (raw === '—') return raw;
  const trimmed = raw.trim();
  const table = PLAN_LABELS[kind] || {};
  const key = trimmed.toLowerCase();
  return Object.prototype.hasOwnProperty.call(table, key) ? table[key] : raw;
}

function meterHtml(label, value) {
  const n = finite(value);
  const unit = n === null ? 0 : clamp01(n > 1 ? n / 100 : n);
  const pct = Math.round(unit * 100);
  return '<div class="ed-meter"><div class="ed-meter-head"><span>' + esc(label)
    + '</span><span class="ed-meter-value">' + (n === null ? '—' : pct + '%') + '</span></div>'
    + '<div class="ed-meter-track" role="meter" aria-valuemin="0" aria-valuemax="100" aria-valuenow="' + pct
    + '" aria-label="' + esc(label) + '"><span class="ed-meter-fill" style="width:' + pct + '%"></span></div></div>';
}

function planHtml(plan) {
  const p = asObject(plan);
  const rows = [
    ['心情', planLabel('mood', p.mood)],
    ['次要情绪', planLabel('mood', p.secondary)],
    ['态度', planLabel('attitude', p.attitude)],
    ['回复风格', planLabel('replyStyle', p.replyStyle)],
    ['语音配置', planLabel('voiceProfile', p.voiceProfile)],
    ['表情氛围', planLabel('stickerMood', p.stickerMood)],
  ];
  if (p.compound !== undefined && p.compound !== null && p.compound !== '') rows.push(['复合情绪', compactValue(p.compound)]);
  const kv = rows.map(function (row) {
    return '<div class="ed-kv-row"><dt>' + esc(row[0]) + '</dt><dd>' + esc(row[1]) + '</dd></div>';
  }).join('');
  const meters = meterHtml('情绪强度', p.intensity) + meterHtml('主动性', p.initiative);
  const rawReasons = Array.isArray(p.reasons) ? p.reasons : (hasValue(p.reasons) ? [p.reasons] : []);
  const reasonItems = rawReasons.map(function (item) { return plainText(item, ''); })
    .filter(function (item) { return item !== ''; })
    .map(function (item) { return '<li class="ed-list-item">' + esc(item) + '</li>'; }).join('');
  return '<dl class="ed-kv">' + kv + '</dl>'
    + '<div class="ed-meters">' + meters + '</div>'
    + '<div class="ed-reasons"><h5 class="ed-subtitle">判定依据</h5>'
    + (reasonItems ? '<ul class="ed-list">' + reasonItems + '</ul>' : '<p class="ed-empty">暂无判定依据</p>')
    + '</div>';
}

function replayEventChip(item) {
  const obj = item && typeof item === 'object' ? item : { label: item };
  const label = plainText(obj.label ?? obj.id, '');
  const weight = finite(obj.weight ?? obj.w);
  const fatigue = finite(obj.fatigue);
  return '<span class="ed-chip">' + esc(label || '事件')
    + (weight !== null ? ' × ' + esc(fmtNum(weight, 2)) : '')
    + (fatigue !== null ? ' · 衰减 ' + esc(fmtNum(fatigue, 2)) : '')
    + '</span>';
}

function moodText(obj) {
  const o = asObject(obj);
  const label = plainText(o.label ?? o.mood, '');
  const valence = finite(o.valence);
  if (!label && valence === null) return '—';
  if (valence === null) return label;
  return (label || '—') + ' ' + fmtSigned(valence, 2);
}

function pickVector(raw) {
  if (Array.isArray(raw)) return raw;
  if (raw && typeof raw === 'object') {
    if (raw.moodValues !== undefined && raw.moodValues !== null) return raw.moodValues;
    if (raw.values !== undefined && raw.values !== null) return raw.values;
    return raw;
  }
  return raw;
}

function dimsOf(raw) {
  const vector = pickVector(raw);
  const dims = [];
  if (Array.isArray(vector)) {
    for (let i = 0; i < 8; i++) {
      dims.push({ key: DETAIL_DIM_KEYS[i], label: DETAIL_DIM_NAMES[i], value: finite(vector[i]) });
    }
    return dims;
  }
  if (vector && typeof vector === 'object') {
    const keys = Object.keys(vector);
    const ordered = DETAIL_DIM_KEYS.filter(function (key) { return keys.indexOf(key) !== -1; })
      .concat(keys.filter(function (key) { return DETAIL_DIM_KEYS.indexOf(key) === -1; }));
    const seen = Object.create(null);
    for (let i = 0; i < ordered.length && dims.length < 8; i++) {
      const key = ordered[i];
      if (seen[key]) continue;
      seen[key] = true;
      const value = finite(vector[key]);
      if (value === null) continue;
      const label = Object.prototype.hasOwnProperty.call(DIM_LABELS, key) ? DIM_LABELS[key] : key;
      dims.push({ key: key, label: label, value: value });
    }
    for (let i = 0; i < DETAIL_DIM_KEYS.length && dims.length < 8; i++) {
      const key = DETAIL_DIM_KEYS[i];
      if (seen[key]) continue;
      seen[key] = true;
      dims.push({ key: key, label: DETAIL_DIM_NAMES[i], value: null });
    }
  }
  while (dims.length < 8) {
    const index = dims.length;
    dims.push({ key: DETAIL_DIM_KEYS[index], label: DETAIL_DIM_NAMES[index], value: null });
  }
  return dims.slice(0, 8);
}

function fillsFor(dims) {
  const values = dims.map(function (dim) { return dim.value; }).filter(function (value) { return value !== null; });
  const signed = values.some(function (value) { return value < 0; });
  const large = values.some(function (value) { return Math.abs(value) > 1; });
  return dims.map(function (dim) {
    if (dim.value === null) return 0;
    let n = dim.value;
    if (large) n = n / 100;
    if (signed) n = (Math.max(-1, Math.min(1, n)) + 1) / 2;
    return clamp01(n);
  });
}

function layerTag(raw) {
  if (typeof raw === 'string' || typeof raw === 'number') return plainText(raw, '');
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const label = raw.label ?? raw.mood ?? raw.name;
    if (typeof label === 'string' || typeof label === 'number') return plainText(label, '');
  }
  return '';
}

function renderLayer(key, title, raw) {
  const tag = layerTag(raw);
  const dims = dimsOf(raw);
  const fills = fillsFor(dims);
  const items = dims.map(function (dim, index) {
    const width = Math.round(fills[index] * 100);
    const valueText = dim.value === null ? '—' : fmtNum(dim.value, 2);
    return '<li class="ed-dim" data-dim="' + esc(dim.key) + '" data-dim-index="' + index + '">'
      + '<span class="ed-dim-label" title="' + esc(dim.key) + '">' + esc(dim.label) + '</span>'
      + '<span class="ed-dim-track"><span class="ed-dim-fill" style="width:' + width + '%"></span></span>'
      + '<span class="ed-dim-value">' + esc(valueText) + '</span>'
      + '</li>';
  }).join('');
  return '<section class="ed-layer" data-layer="' + key + '">'
    + '<header class="ed-layer-head"><h4 class="ed-layer-title">' + esc(title) + '</h4>'
    + (tag ? '<span class="ed-layer-tag">' + esc(tag) + '</span>' : '')
    + '</header>'
    + '<ul class="ed-dims">' + items + '</ul>'
    + '</section>';
}

function growthHtml(member) {
  const m = asObject(member);
  const growth = asObject(m.growth);
  const plan = asObject(m.plan);
  const stage = plainText(growth.stage, '—');
  const daysNumber = finite(growth.days);
  const daysText = daysNumber !== null
    ? fmtNum(daysNumber, 0) + ' 天'
    : (hasValue(growth.days) ? plainText(growth.days, '—') : '—');
  const prefs = growth.preferences;
  let prefChips = '';
  if (Array.isArray(prefs)) {
    prefChips = prefs.map(function (item) { return plainText(item, ''); })
      .filter(function (item) { return item !== ''; })
      .map(function (item) { return '<span class="ed-chip">' + esc(item) + '</span>'; }).join('');
  } else if (prefs && typeof prefs === 'object') {
    prefChips = Object.keys(prefs).map(function (key) {
      return '<span class="ed-chip">' + esc(key + ': ' + compactValue(prefs[key])) + '</span>';
    }).join('');
  } else if (hasValue(prefs)) {
    prefChips = '<span class="ed-chip">' + esc(plainText(prefs, '')) + '</span>';
  }
  const prefsHtml = '<div class="ed-prefs"><span class="ed-prefs-label">偏好</span>'
    + (prefChips ? '<div class="ed-chips">' + prefChips + '</div>' : '<span class="ed-empty">暂无偏好记录</span>')
    + '</div>';
  const timeline = Array.isArray(growth.timeline) ? growth.timeline : [];
  const timelineItems = timeline.map(function (item) {
    const entry = item && typeof item === 'object' ? item : { reason: item };
    const time = formatTime(entry.at);
    const stageText = hasValue(entry.stage) ? plainText(entry.stage, '') : '';
    const reasonText = hasValue(entry.reason) ? plainText(entry.reason, '') : '';
    return '<li class="ed-timeline-item">'
      + '<span class="ed-timeline-dot" aria-hidden="true"></span>'
      + '<div class="ed-timeline-body"><div class="ed-timeline-head"><time class="ed-timeline-time">' + esc(time) + '</time>'
      + (stageText ? '<span class="ed-badge ed-badge-muted ed-timeline-stage">' + esc(stageText) + '</span>' : '')
      + '</div>'
      + (reasonText ? '<p class="ed-timeline-reason">' + esc(reasonText) + '</p>' : '')
      + '</div></li>';
  }).join('');
  const timelineHtml = timelineItems
    ? '<ol class="ed-timeline">' + timelineItems + '</ol>'
    : '<p class="ed-empty">暂无关系时间线记录。</p>';
  return '<section class="ed-section ed-growth">'
    + '<h4 class="ed-section-title">成长与关系</h4>'
    + '<div class="ed-grid">'
    + statHtml('stage', '阶段', stage)
    + statHtml('days', '天数', daysText)
    + statHtml('compound', '复合情绪', compactValue(plan.compound))
    + '</div>'
    + prefsHtml
    + '<p class="ed-note">成长依据：' + esc(plainText(growth.reason, '—')) + '</p>'
    + '<h5 class="ed-subtitle">关系时间线</h5>'
    + timelineHtml
    + '</section>';
}

// 判定链：现有回放字段 + trace（来源权重/关系增量/上限/原因/事件/计划）。
export function decisionTrace(event) {
  const e = asObject(event);
  const trace = asObject(e.trace);
  const replayEvents = Array.isArray(e.events) ? e.events : [];
  const replayChips = replayEvents.map(replayEventChip).join('');
  const empathy = e.diagnostics && typeof e.diagnostics === 'object' && e.diagnostics.empathy
    ? '<span class="ed-badge ed-badge-ok">共情</span>' : '';
  const replayStats = statHtml('before', '判定前', moodText(e.before))
    + statHtml('after', '判定后', moodText(e.after))
    + statHtml('affinityChange', '好感变化', fmtSigned(e.affinityChange, 2))
    + statHtml('grudgeChange', '记仇变化', fmtSigned(e.grudgeChange, 2));
  const traceStats = statHtml('sourceWeight', '来源权重', fmtNum(trace.sourceWeight, 2))
    + (trace.rawDelta==null ? statHtml('relDelta','旧版估算',fmtSigned(trace.relDelta,2)) :
      statHtml('positiveScale','正向倍率',fmtNum(trace.positiveScale,2))
      + statHtml('rawDelta','限额前增量',fmtSigned(trace.rawDelta,2))
      + statHtml('penalty','冒犯额外扣分',fmtNum(trace.penalty,2))
      + statHtml('limited','未入账增量',fmtNum(trace.limited,2))
      + statHtml('relDelta',trace.locked?'主人锁定':'实际入账',fmtSigned(e.affinityChange,2)))
    + (trace.intervention ? statHtml('intervention',trace.intervention.action,'涉及 '+trace.intervention.count+' 人') : '')
    + statHtml('cap', '上限', fmtNum(trace.cap, 2))
    + (Array.isArray(trace.affinityNotes) && trace.affinityNotes.length ? statHtml('affinityNotes','好感调整',trace.affinityNotes.join(' · ')) : '')
    + statHtml('reason', '原因', plainText(trace.reason, '—'));
  const traceEvents = Array.isArray(trace.events) ? trace.events : [];
  const eventRows = traceEvents.map(function (item, index) {
    const obj = item && typeof item === 'object' ? item : { label: item };
    return '<tr class="ed-trace-event" data-trace-event="' + index + '">'
      + '<td>' + esc(plainText(obj.label ?? obj.id, '—')) + '</td>'
      + '<td class="ed-num">' + esc(fmtNum(obj.w ?? obj.weight, 2)) + '</td>'
      + '<td class="ed-num">' + esc(fmtNum(obj.fatigue, 2)) + '</td>'
      + '<td class="ed-num">' + esc(fmtNum(obj.relFactor, 2)) + '</td>'
      + '</tr>';
  }).join('');
  const eventsHtml = eventRows
    ? '<div class="ed-table-wrap"><table class="ed-table"><thead><tr><th>事件</th><th>权重</th><th>衰减</th><th>关系系数</th></tr></thead><tbody>' + eventRows + '</tbody></table></div>'
    : '<p class="ed-empty">暂无判定事件。</p>';
  return '<section class="ed-card ed-trace" data-kind="decision-trace">'
    + '<header class="ed-head"><div class="ed-head-main"><p class="ed-kicker">情绪判定</p><h3 class="ed-title">判定链</h3></div><span class="ed-badge ed-badge-muted">回放 + 计划</span></header>'
    + '<section class="ed-section ed-replay"><h4 class="ed-section-title">回放</h4><div class="ed-grid">' + replayStats + '</div>'
    + (replayChips || empathy ? '<div class="ed-chips">' + replayChips + empathy + '</div>' : '')
    + '</section>'
    + '<section class="ed-section"><h4 class="ed-section-title">判定参数</h4><div class="ed-grid">' + traceStats + '</div></section>'
    + '<section class="ed-section"><h4 class="ed-section-title">事件明细</h4>' + eventsHtml + '</section>'
    + '<section class="ed-section ed-plan"><h4 class="ed-section-title">计划</h4>' + planHtml(trace.plan) + '</section>'
    + '</section>';
}

// 分层 8 维：全局/群/个人/即时/最终，附成长信息与关系时间线。
export function layers(member, global, group) {
  const m = asObject(member);
  const layerHtml = LAYER_DEFS.map(function (def) {
    return renderLayer(def[0], def[1], def[2](m, global, group));
  }).join('');
  return '<section class="ed-card ed-layers" data-kind="emotion-layers">'
    + '<header class="ed-head"><div class="ed-head-main"><p class="ed-kicker">情绪分层</p><h3 class="ed-title">五层 8 维叠加</h3></div><span class="ed-badge ed-badge-muted">全局 → 最终</span></header>'
    + '<div class="ed-layer-grid">' + layerHtml + '</div>'
    + growthHtml(m)
    + '</section>';
}

function replyTextOf(obj) {
  const o = asObject(obj);
  const keys = ['reply', 'text', 'content', 'message'];
  for (let i = 0; i < keys.length; i++) {
    const value = o[keys[i]];
    if (typeof value === 'string' && value !== '') return value;
  }
  return '';
}

function compareText(value) {
  return hasValue(value) ? plainText(value, '—') : '—';
}

function confirmText(value) {
  if (value === true) return '已确认';
  if (value === false) return '未确认';
  return hasValue(value) ? plainText(value, '—') : '—';
}

// 投递核对：逐项比较计划与实际（渠道/配置/表情氛围/长度/确认状态）并对照回复文本。
export function deliveryComparison(event) {
  const e = asObject(event);
  const plan = asObject(e.plan);
  const actual = asObject(e.actual);
  const rows = [];
  function pushRow(field, label, plannedRaw, actualRaw) {
    const plannedKey = equalityKey(plannedRaw);
    const actualKey = equalityKey(actualRaw);
    const state = plannedKey === null || actualKey === null ? 'unknown'
      : plannedKey === actualKey ? 'match' : 'mismatch';
    rows.push({
      field: field, label: label, plannedText: compareText(plannedRaw),
      actualText: compareText(actualRaw), state: state, badgeText: '',
    });
  }
  pushRow('channel', '渠道', plan.channel ?? plan.platform, actual.channel);
  pushRow('profile', '配置', plan.profile ?? plan.voiceProfile ?? plan.voice, actual.profile ?? actual.voiceProfile ?? actual.voice);
  pushRow('stickerMood', '表情氛围', plan.stickerMood, actual.stickerMood);
  pushRow('length', '长度', plan.length ?? plan.replyLength, actual.length ?? actual.replyLength);
  const confirmedState = actual.confirmed === true ? 'match' : actual.confirmed === false ? 'mismatch' : 'unknown';
  rows.push({
    field: 'confirmed', label: '确认状态', plannedText: confirmText(plan.confirmed), actualText: confirmText(actual.confirmed),
    state: confirmedState,
    badgeText: confirmedState === 'match' ? '已确认' : confirmedState === 'mismatch' ? '未确认' : '未知',
  });
  let matched = 0;
  let mismatched = 0;
  let unknown = 0;
  const rowHtml = rows.map(function (row) {
    if (row.state === 'match') matched += 1;
    else if (row.state === 'mismatch') mismatched += 1;
    else unknown += 1;
    const badgeClass = row.state === 'match' ? 'ed-badge ed-badge-ok'
      : row.state === 'mismatch' ? 'ed-badge ed-badge-bad' : 'ed-badge ed-badge-muted';
    const badgeText = row.badgeText || (row.state === 'match' ? '一致' : row.state === 'mismatch' ? '不一致' : '未知');
    return '<tr class="ed-compare-row" data-field="' + row.field + '" data-state="' + row.state + '">'
      + '<th scope="row">' + esc(row.label) + '</th>'
      + '<td>' + esc(row.plannedText) + '</td>'
      + '<td>' + esc(row.actualText) + '</td>'
      + '<td><span class="' + badgeClass + '">' + esc(badgeText) + '</span></td>'
      + '</tr>';
  }).join('');
  const cardState = mismatched > 0 ? 'mismatch' : matched > 0 ? 'match' : 'unknown';
  const headBadgeClass = cardState === 'mismatch' ? 'ed-badge ed-badge-bad'
    : cardState === 'match' ? 'ed-badge ed-badge-ok' : 'ed-badge ed-badge-muted';
  const summary = '共比对 ' + rows.length + ' 项：一致 ' + matched + ' 项、不一致 ' + mismatched + ' 项、未知 ' + unknown + ' 项';
  const planReply = replyTextOf(plan);
  const actualReply = replyTextOf(actual);
  let repliesHtml = '';
  if (planReply || actualReply) {
    repliesHtml = '<section class="ed-section ed-replies"><h4 class="ed-section-title">回复对照</h4><div class="ed-reply-pair">'
      + (planReply ? '<div class="ed-reply-block"><span class="ed-reply-label">计划回复</span><p class="ed-reply-text">' + esc(planReply) + '</p></div>' : '')
      + (actualReply ? '<div class="ed-reply-block"><span class="ed-reply-label">实际回复</span><p class="ed-reply-text">' + esc(actualReply) + '</p></div>' : '')
      + '</div></section>';
  }
  return '<section class="ed-card ed-compare" data-kind="delivery-comparison" data-state="' + cardState + '">'
    + '<header class="ed-head"><div class="ed-head-main"><p class="ed-kicker">投递核对</p><h3 class="ed-title">计划与实际回复</h3></div><span class="' + headBadgeClass + '">' + matched + '/' + rows.length + ' 一致</span></header>'
    + '<p class="ed-note">' + esc(summary) + '</p>'
    + '<div class="ed-table-wrap"><table class="ed-table ed-compare-table"><thead><tr><th>项目</th><th>计划</th><th>实际</th><th>结论</th></tr></thead><tbody>' + rowHtml + '</tbody></table></div>'
    + repliesHtml
    + '</section>';
}

function boolStatHtml(field, label, value, trueLabel, falseLabel) {
  let badgeClass = 'ed-badge ed-badge-muted';
  let text = '未知';
  if (value === true) { badgeClass = 'ed-badge ed-badge-ok'; text = trueLabel; }
  else if (value === false) { badgeClass = 'ed-badge ed-badge-warn'; text = falseLabel; }
  return '<div class="ed-stat" data-field="' + field + '"><span class="ed-stat-label">' + esc(label)
    + '</span><span class="ed-stat-value"><span class="' + badgeClass + '">' + esc(text) + '</span></span></div>';
}

// 健康卡片：可写/空间/可回放/条数/成员/记忆/最后保存/告警。
export function healthCard(health) {
  const h = asObject(health);
  const rawAlerts = Array.isArray(h.alerts) ? h.alerts : (typeof h.alerts === 'string' ? [h.alerts] : []);
  const alerts = rawAlerts.map(function (item) { return plainText(item, ''); })
    .filter(function (item) { return item !== ''; });
  const knownKeys = ['writable', 'bytes', 'replayable', 'entries', 'members', 'memories', 'lastSavedAt', 'alerts'];
  const hasAny = knownKeys.some(function (key) { return hasValue(h[key]); });
  const tone = alerts.length > 0 ? 'warn' : hasAny ? 'ok' : 'unknown';
  const badgeClass = tone === 'warn' ? 'ed-badge ed-badge-warn' : tone === 'ok' ? 'ed-badge ed-badge-ok' : 'ed-badge ed-badge-muted';
  const badgeText = tone === 'warn' ? alerts.length + ' 条告警' : tone === 'ok' ? '正常' : '待确认';
  const stats = boolStatHtml('writable', '可写状态', h.writable, '可写', '只读')
    + (typeof h.replayable==='number' ? statHtml('replayable','可回放条数',fmtNum(h.replayable,0)) : boolStatHtml('replayable', '可回放', h.replayable, '可回放', '不可回放'))
    + statHtml('bytes', '占用空间', formatBytes(h.bytes))
    + statHtml('entries', '回放条数', fmtNum(h.entries, 0))
    + statHtml('members', '成员数', fmtNum(h.members, 0))
    + statHtml('memories', '记忆条数', fmtNum(h.memories, 0))
    + (h.replayBusy?statHtml('replayBusy','后台重算','进行中'):'')
    + (h.replayFailures?statHtml('replayFailures','重算未完成',h.replayFailures+' 次 · '+h.replayFailure):'')
    + (h.replaySamples>0 ? statHtml('replayP95Ms','全局重算 P95（最近 '+h.replaySamples+' 次）',fmtNum(h.replayP95Ms,0)+' ms') : '')
    + statHtml('lastSavedAt', '最后保存', formatTime(h.lastSavedAt));
  const alertsHtml = alerts.length
    ? '<ul class="ed-list ed-alert-list">' + alerts.map(function (item) {
      return '<li class="ed-list-item ed-alert">' + esc(item) + '</li>';
    }).join('') + '</ul>'
    : '<p class="ed-empty">暂无告警。</p>';
  return '<section class="ed-card ed-health" data-kind="health-card" data-tone="' + tone + '">'
    + '<header class="ed-head"><div class="ed-head-main"><p class="ed-kicker">运行状态</p><h3 class="ed-title">情绪存储健康</h3></div><span class="' + badgeClass + '">' + esc(badgeText) + '</span></header>'
    + '<div class="ed-grid ed-health-grid">' + stats + '</div>'
    + '<section class="ed-section ed-health-alerts"><h4 class="ed-section-title">告警</h4>' + alertsHtml + '</section>'
    + '</section>';
}
