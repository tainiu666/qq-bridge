import { esc } from './display.js';
function emotionResultText(entry) {
  const events = entry.events.map(event => `${event.label}（权重 ${event.weight}，重复衰减 ${event.fatigue}）`).join('、');
  const signed = value => value > 0 ? '+' + value : String(value);
  return `${events || (entry.diagnostics?.empathy ? '共情' : '无情绪事件')} · ${entry.before.label} ${entry.before.valence} → ${entry.after.label} ${entry.after.valence} · 好感 ${signed(entry.affinityChange)} · 记仇 ${signed(entry.grudgeChange)}`;
}

function emotionV3Number(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function emotionV3Time(at) {
  const n = emotionV3Number(at);
  if (n === null) return '—';
  const date = new Date(n);
  return Number.isFinite(date.getTime()) ? date.toLocaleString() : '—';
}

function emotionV3Valence(value) {
  const n = emotionV3Number(value);
  return n === null ? 0 : Math.max(-1, Math.min(1, n));
}

// 关系六维统一为 0..100。
function emotionV3Unit(value) {
  const n = emotionV3Number(value);
  if (n === null) return 0;
  return Math.max(0, Math.min(1, n / 100));
}

function emotionV3RadarSvg(bond, emotionV3Dims) {
  const cx = 110, cy = 96, r = 64;
  const point = (index, scale) => {
    const angle = -Math.PI / 2 + index * 2 * Math.PI / emotionV3Dims.length;
    return [cx + Math.cos(angle) * r * scale, cy + Math.sin(angle) * r * scale];
  };
  const polygon = scale => emotionV3Dims.map((_, index) => point(index, scale).map(n => n.toFixed(1)).join(',')).join(' ');
  const values = emotionV3Dims.map(([key]) => key === 'affinity' ? (bond.affinity + 100) / 200 : key === 'grudge' ? Math.min(1,bond.grudge/50) : emotionV3Unit(bond?.[key]));
  const shape = emotionV3Dims.map((_, index) => point(index, values[index]).map(n => n.toFixed(1)).join(',')).join(' ');
  const rings = [0.25, 0.5, 0.75, 1].map(scale => `<polygon class="ev3-radar-ring" points="${polygon(scale)}"/>`).join('');
  const axes = emotionV3Dims.map((_, index) => {
    const [x, y] = point(index, 1);
    return `<line class="ev3-radar-axis" x1="${cx}" y1="${cy}" x2="${x.toFixed(1)}" y2="${y.toFixed(1)}"/>`;
  }).join('');
  const labels = emotionV3Dims.map(([, label], index) => {
    const [x, y] = point(index, 1.22);
    return `<text class="ev3-radar-label" x="${x.toFixed(1)}" y="${y.toFixed(1)}" text-anchor="middle" dominant-baseline="middle">${esc(label)}</text>`;
  }).join('');
  return `<svg class="ev3-radar" viewBox="0 0 220 190" role="img" aria-label="成员关系雷达图">${rings}${axes}<polygon class="ev3-radar-shape" points="${shape}"/>${labels}</svg>`;
}

function emotionV3TrendSvg(history) {
  const now = Date.now();
  const windowMs = 24 * 60 * 60 * 1000;
  const cutoff = now - windowMs;
  const points = (Array.isArray(history) ? history : [])
    .map(item => ({ at: emotionV3Number(item?.at), valence: emotionV3Number(item?.valence) }))
    .filter(item => item.at !== null && item.valence !== null && item.at >= cutoff && item.at <= now + 5 * 60 * 1000)
    .sort((a, b) => a.at - b.at);
  if (!points.length) return '<p class="ev3-empty">近 24 小时暂无心情记录。</p>';
  const width = 320, height = 120, padX = 12, padY = 12;
  const x = at => padX + Math.max(0, Math.min(1, (at - cutoff) / windowMs)) * (width - 2 * padX);
  const y = value => padY + (1 - (emotionV3Valence(value) + 1) / 2) * (height - 2 * padY);
  const coords = points.map(item => `${x(item.at).toFixed(1)},${y(item.valence).toFixed(1)}`).join(' ');
  const dots = points.map(item => `<circle class="ev3-trend-dot" cx="${x(item.at).toFixed(1)}" cy="${y(item.valence).toFixed(1)}" r="2.4"><title>${esc(emotionV3Time(item.at))} · ${esc(item.valence.toFixed(2))}</title></circle>`).join('');
  return `<svg class="ev3-trend" viewBox="0 0 ${width} ${height}" role="img" aria-label="近 24 小时心情趋势">`
    + `<line class="ev3-trend-zero" x1="${padX}" y1="${y(0).toFixed(1)}" x2="${width - padX}" y2="${y(0).toFixed(1)}"/>`
    + `<polyline class="ev3-trend-line" points="${coords}"/>`
    + dots
    + `</svg><div class="ev3-trend-axis"><span>−24h</span><span>现在</span></div>`;
}


const EMOTION_TREND_RANGES = {
  '1h': { ms: 60 * 60 * 1000, label: '近 1 小时', short: '-1h' },
  '24h': { ms: 24 * 60 * 60 * 1000, label: '近 24 小时', short: '-24h' },
  '7d': { ms: 7 * 24 * 60 * 60 * 1000, label: '近 7 天', short: '-7d' },
  '30d': { ms: 30 * 24 * 60 * 60 * 1000, label: '近 30 天', short: '-30d' },
};
const EMOTION_TREND_METRICS = {
  valence: { min: -1, max: 1, label: '心情', ticks: [-1, -0.5, 0, 0.5, 1], zero: true, digits: 2 },
  affinity: { min: -100, max: 100, label: '好感', ticks: [-100, -50, 0, 50, 100], zero: true, digits: 0 },
  trust: { min: 0, max: 100, label: '信任', ticks: [0, 25, 50, 75, 100], digits: 0 },
  intimacy: { min: 0, max: 100, label: '亲密', ticks: [0, 25, 50, 75, 100], digits: 0 },
  grudge: { min: 0, max: 50, label: '记仇', ticks: [0, 12.5, 25, 37.5, 50], digits: 1 },
};
const EMOTION_BEHAVIOR_LABELS = {
  mood: { happy: '开心', sad: '难过', angry: '生气', anxious: '焦虑', calm: '平静', excited: '兴奋', tired: '疲惫', shy: '害羞', neutral: '平静', lonely: '孤单', touched: '感动', bored: '无聊', confused: '困惑', proud: '得意', jealous: '吃醋', guilty: '愧疚', afraid: '害怕', surprised: '惊讶' },
  attitude: { gentle: '温柔', warm: '热情', neutral: '平和', cold: '冷淡', playful: '俏皮', serious: '认真', protective: '护短', teasing: '调戏', distant: '疏离', firm: '坚定', sarcastic: '阴阳怪气' },
  replyStyle: { short: '简短', concise: '精炼', detailed: '详细', casual: '随性', warm: '温暖', humorous: '幽默', serious: '严肃', playful: '俏皮', poetic: '诗意', blunt: '直接' },
  voiceProfile: { default: '默认', soft: '软萌', gentle: '温柔', bright: '明亮', calm: '冷静', cute: '可爱', mature: '成熟', husky: '低沉', energetic: '元气', whisper: '耳语' },
  stickerMood: { none: '不发表情', happy: '开心', sad: '难过', angry: '生气', shy: '害羞', cute: '卖萌', funny: '搞笑', sleepy: '困倦', surprised: '惊讶', love: '爱心' },
};

function emotionTrendNow(now) {
  if (now instanceof Date) return Number.isFinite(now.getTime()) ? now.getTime() : Date.now();
  const n = emotionV3Number(now);
  if (n !== null) return n;
  if (typeof now === 'string' && now.trim()) {
    const parsed = Date.parse(now);
    if (Number.isFinite(parsed)) return parsed;
  }
  return Date.now();
}

function emotionTrendAt(at) {
  if (at instanceof Date) return Number.isFinite(at.getTime()) ? at.getTime() : null;
  if (typeof at === 'string' && at.trim() && !/^[+-]?\d+(\.\d+)?$/.test(at.trim())) {
    const parsed = Date.parse(at);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return emotionV3Number(at);
}

function emotionTrendPointValue(point, metric) {
  if (!point || typeof point !== 'object') return null;
  const raw = point[metric];
  if (raw === null || raw === undefined || raw === '') return null;
  return emotionV3Number(raw);
}

function emotionTrendTimeLabel(at, range) {
  const date = new Date(at);
  if (!Number.isFinite(date.getTime())) return '';
  const pad = n => String(n).padStart(2, '0');
  if (range === '7d' || range === '30d') return `${date.getMonth() + 1}/${date.getDate()}`;
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function emotionTrendNumberLabel(value, digits) {
  const n = Number(value);
  if (!Number.isFinite(n)) return '—';
  const text = digits > 0 ? n.toFixed(digits).replace(/\.?0+$/, '') : String(Math.round(n));
  return text === '-0' ? '0' : text;
}

export function trendChart(points, range, metric, now) {
  const rangeKey = Object.prototype.hasOwnProperty.call(EMOTION_TREND_RANGES, range) ? range : '24h';
  const metricKey = Object.prototype.hasOwnProperty.call(EMOTION_TREND_METRICS, metric) ? metric : 'valence';
  const rangeDef = EMOTION_TREND_RANGES[rangeKey];
  const metricDef = EMOTION_TREND_METRICS[metricKey];
  const nowMs = emotionTrendNow(now);
  const cutoff = nowMs - rangeDef.ms;
  const latest = nowMs + 5 * 60 * 1000;
  const list = (Array.isArray(points) ? points : [])
    .map(item => ({ at: emotionTrendAt(item?.at), value: emotionTrendPointValue(item, metricKey), raw: item }))
    .filter(item => item.at !== null && item.value !== null && Number.isFinite(item.value) && item.at >= cutoff && item.at <= latest)
    .sort((a, b) => a.at - b.at);
  const aria = `${rangeDef.label}${metricDef.label}趋势图`;
  const width = 640, height = 240, padL = 48, padR = 16, padT = 16, padB = 32;
  const plotW = width - padL - padR, plotH = height - padT - padB;
  const xOf = at => padL + Math.max(0, Math.min(1, (at - cutoff) / rangeDef.ms)) * plotW;
  const yOf = value => {
    const clamped = Math.max(metricDef.min, Math.min(metricDef.max, value));
    return padT + (1 - (clamped - metricDef.min) / (metricDef.max - metricDef.min)) * plotH;
  };
  const head = `<div class="ec-trend-head"><span class="ec-trend-title">${esc(rangeDef.label + metricDef.label + '趋势')}</span><span class="ec-trend-count">${list.length} 条</span></div>`;
  if (!list.length) {
    return `<div class="ec-analytics ec-trend" data-range="${esc(rangeKey)}" data-metric="${esc(metricKey)}" data-state="empty">`
      + head
      + `<svg class="ec-trend-svg" viewBox="0 0 ${width} ${height}" role="img" aria-label="${esc(aria)}" preserveAspectRatio="xMidYMid meet">`
      + `<rect class="ec-trend-frame" x="${padL}" y="${padT}" width="${plotW}" height="${plotH}" rx="8"/>`
      + `<text class="ec-trend-empty-text" x="${width / 2}" y="${height / 2}" text-anchor="middle" dominant-baseline="middle">${esc(rangeDef.label + '暂无' + metricDef.label + '记录')}</text>`
      + `</svg></div>`;
  }
  const yTicks = metricDef.ticks.map(value => {
    const y = yOf(value).toFixed(1);
    const cls = metricDef.zero && value === 0 ? 'ec-trend-zero' : 'ec-trend-grid';
    return `<line class="${cls}" x1="${padL}" y1="${y}" x2="${width - padR}" y2="${y}"/>`
      + `<text class="ec-trend-y-label" x="${padL - 8}" y="${y}" text-anchor="end" dominant-baseline="middle">${esc(emotionTrendNumberLabel(value, metricDef.digits))}</text>`;
  }).join('');
  const xTickCount = 5;
  const xTicks = Array.from({ length: xTickCount }, (_, index) => {
    const at = cutoff + rangeDef.ms * (index / (xTickCount - 1));
    const x = xOf(at).toFixed(1);
    const anchor = index === 0 ? 'start' : index === xTickCount - 1 ? 'end' : 'middle';
    return `<line class="ec-trend-tick" x1="${x}" y1="${padT + plotH}" x2="${x}" y2="${padT + plotH + 5}"/>`
      + `<text class="ec-trend-x-label" x="${x}" y="${padT + plotH + 19}" text-anchor="${anchor}">${esc(emotionTrendTimeLabel(at, rangeKey))}</text>`;
  }).join('');
  const coords = list.map(item => ({ x: xOf(item.at), y: yOf(item.value), at: item.at, value: item.value, raw: item.raw }));
  const polyline = coords.map(p => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');
  const baseline = (padT + plotH).toFixed(1);
  const area = `M ${coords[0].x.toFixed(1)} ${baseline} ` + coords.map(p => `L ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(' ') + ` L ${coords[coords.length - 1].x.toFixed(1)} ${baseline} Z`;
  const dots = coords.map((p, index) => {
    const tip = `${emotionV3Time(p.at)} · ${metricDef.label} ${emotionTrendNumberLabel(p.value, metricDef.digits)}`;
    const events = Array.isArray(p.raw?.events) ? p.raw.events.filter(e => e && typeof e === 'object' && (e.id !== undefined || e.w !== undefined)) : null;
    const eventText = p.raw?.reason ? ' · '+p.raw.reason : events && events.length ? ' · ' + events.map(e => `${e.id ?? ''}×${e.w ?? ''}`).join('、') : '';
    return `<circle class="ec-trend-dot" cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="${list.length === 1 ? 5 : 3.5}" tabindex="0" data-index="${index}" data-at="${p.at}" data-value="${p.value}" data-tip="${esc(tip + eventText)}"><title>${esc(tip + eventText)}</title></circle>`;
  }).join('');
  const singleGuide = list.length === 1
    ? `<line class="ec-trend-single-guide" x1="${coords[0].x.toFixed(1)}" y1="${padT}" x2="${coords[0].x.toFixed(1)}" y2="${padT + plotH}"/>`
    : '';
  const first = coords[0], last = coords[coords.length - 1];
  const summary = `${rangeDef.label}${metricDef.label}：最低 ${emotionTrendNumberLabel(Math.min(...coords.map(p => p.value)), metricDef.digits)}，最高 ${emotionTrendNumberLabel(Math.max(...coords.map(p => p.value)), metricDef.digits)}，最新 ${emotionTrendNumberLabel(coords[coords.length - 1].value, metricDef.digits)}`;
  return `<div class="ec-analytics ec-trend" data-range="${esc(rangeKey)}" data-metric="${esc(metricKey)}" data-state="${list.length === 1 ? 'single' : 'ready'}">`
    + head
    + `<div class="ec-trend-legend"><span class="ec-trend-swatch"></span><span>${esc(metricDef.label)}（${esc(metricDef.min)} ~ ${esc(metricDef.max)}）</span></div>`
    + `<svg class="ec-trend-svg" viewBox="0 0 ${width} ${height}" role="img" aria-label="${esc(aria)}" preserveAspectRatio="xMidYMid meet">`
    + `<title>${esc(summary)}</title>`
    + `<rect class="ec-trend-frame" x="${padL}" y="${padT}" width="${plotW}" height="${plotH}" rx="8"/>`
    + yTicks
    + `<line class="ec-trend-axis" x1="${padL}" y1="${padT}" x2="${padL}" y2="${padT + plotH}"/>`
    + `<line class="ec-trend-axis" x1="${padL}" y1="${padT + plotH}" x2="${width - padR}" y2="${padT + plotH}"/>`
    + xTicks
    + singleGuide
    + `<path class="ec-trend-area" d="${area}"/>`
    + (list.length > 1 ? `<polyline class="ec-trend-line" points="${polyline}"/>` : '')
    + dots
    + `<circle class="ec-trend-pulse" cx="${last.x.toFixed(1)}" cy="${last.y.toFixed(1)}" r="3"/>`
    + `<text class="ec-trend-start-label" x="${padL}" y="${height - 6}">${esc(emotionV3Time(first.at))}</text>`
    + `<text class="ec-trend-end-label" x="${width - padR}" y="${height - 6}" text-anchor="end">${esc(emotionV3Time(last.at))}</text>`
    + `</svg>`
    + `<p class="ec-trend-summary">${esc(summary)}</p>`
    + `</div>`;
}

function emotionBehaviorText(value) {
  if (value === null || value === undefined) return '—';
  const raw = String(value).trim();
  return raw || '—';
}

function emotionBehaviorLabel(kind, value) {
  const raw = emotionBehaviorText(value);
  const table = EMOTION_BEHAVIOR_LABELS[kind] || {};
  const key = raw.toLowerCase();
  return Object.prototype.hasOwnProperty.call(table, key) ? table[key] : raw;
}

function emotionBehaviorRatio(value) {
  const n = emotionV3Number(value);
  if (n === null) return 0;
  return Math.max(0, Math.min(1, n));
}

export function behaviorCard(plan) {
  const p = plan && typeof plan === 'object' ? plan : {};
  const moodRaw = emotionBehaviorText(p.mood);
  const mood = emotionBehaviorLabel('mood', p.mood);
  const secondaryRaw = p.secondary === null || p.secondary === undefined || String(p.secondary).trim() === '' ? '' : String(p.secondary).trim();
  const secondary = secondaryRaw ? emotionBehaviorLabel('mood', secondaryRaw) : '';
  const intensity = emotionBehaviorRatio(p.intensity);
  const initiative = emotionBehaviorRatio(p.initiative);
  const attitudeRaw = emotionBehaviorText(p.attitude);
  const attitude = emotionBehaviorLabel('attitude', p.attitude);
  const replyStyle = emotionBehaviorLabel('replyStyle', p.replyStyle);
  const voiceProfile = emotionBehaviorLabel('voiceProfile', p.voiceProfile);
  const stickerMood = emotionBehaviorLabel('stickerMood', p.stickerMood);
  const reasons = (Array.isArray(p.reasons) ? p.reasons : [])
    .filter(item => item !== null && item !== undefined && String(item).trim() !== '')
    .map(item => `<li class="ec-behavior-reason">${esc(String(item))}</li>`).join('');
  const events = (Array.isArray(p.events) ? p.events : [])
    .map(item => {
      if (item === null || item === undefined) return null;
      if (typeof item !== 'object') return { id: String(item), w: '' };
      const id = item.id === null || item.id === undefined ? '' : String(item.id);
      const w = item.w === null || item.w === undefined ? '' : String(item.w);
      return id === '' && w === '' ? null : { id: id || '事件', w };
    })
    .filter(Boolean);
  const eventChips = events.map(e => `<span class="ec-behavior-event"><span class="ec-behavior-event-id">${esc(e.id)}</span>${e.w === '' ? '' : `<span class="ec-behavior-event-weight">×${esc(e.w)}</span>`}</span>`).join('');
  const pct = v => Math.round(v * 100);
  const meter = (label, value) => {
    const percent = pct(value);
    return `<div class="ec-behavior-meter" data-value="${value}"><div class="ec-behavior-meter-head"><span>${esc(label)}</span><span class="ec-behavior-meter-value">${percent}%</span></div><div class="ec-behavior-meter-track" role="meter" aria-valuemin="0" aria-valuemax="1" aria-valuenow="${value}" aria-label="${esc(label)}"><span class="ec-behavior-meter-fill" style="width:${percent}%"></span></div></div>`;
  };
  const row = (label, value) => `<div class="ec-behavior-row"><dt>${esc(label)}</dt><dd>${esc(value)}</dd></div>`;
  return `<section class="ec-analytics ec-behavior-card" data-mood="${esc(moodRaw)}" data-attitude="${esc(attitudeRaw)}">`
    + `<header class="ec-behavior-head"><div class="ec-behavior-heading"><p class="ec-behavior-kicker">行为预览</p><h3 class="ec-behavior-title"><span class="ec-behavior-mood">${esc(mood)}</span>${secondary ? `<span class="ec-behavior-secondary">＋ ${esc(secondary)}</span>` : ''}</h3></div><span class="ec-behavior-chip">${esc(attitude)}</span></header>`
    + `<div class="ec-behavior-meters">${meter('情绪强度', intensity)}${meter('主动性', initiative)}</div>`
    + `<dl class="ec-behavior-grid">${row('回复风格', replyStyle)}${row('语气态度', attitude)}${row('语音配置', voiceProfile)}${row('表情氛围', stickerMood)}</dl>`
    + (events.length ? `<div class="ec-behavior-events"><p class="ec-behavior-section-title">已应用事件</p><div class="ec-behavior-event-list">${eventChips}</div></div>` : '')
    + `<div class="ec-behavior-reasons-wrap"><p class="ec-behavior-section-title">判定依据</p>${reasons ? `<ul class="ec-behavior-reasons">${reasons}</ul>` : `<p class="ec-behavior-empty">暂无判定依据</p>`}</div>`
    + `</section>`;
}

export { emotionV3RadarSvg as radar, emotionV3TrendSvg as trend, emotionResultText, emotionV3Time as dateText };
