import { readErrorText, apiRead } from './api.js';
import { esc } from './display.js';

// ── 最近媒体投递（2026-12-19 优化）：图片 / 图集 / GIF / 视频统一读新接口 ──
// 有界、只读、脱敏；筛选在前端对已取回的事件做，不展示 URL/路径/内容/令牌/指纹。
// 轮询结果与上一次一致时不重建 DOM，避免整表闪烁与选中/焦点丢失。

const state = { busy: false, last: null, at: 0, error: null, seq: 0, timer: null, renderKey: '' };
const LABELS = {
  queued: ['已排队', 'b'], processing: ['处理中', 'b'], sending: ['发送中', 'b'],
  sent: ['已发送', 'g'], fallback: ['替代预览', 'g'], unconfirmed: ['未确认', 'y'],
  failed: ['明确失败', 'r'], deduped: ['去重命中', 'b'],
};
// 后端白名单只有这四类；旧事件没有 mediaType，一律当视频。
const MEDIA = { image: '图片', gallery: '图集', gif: 'GIF', video: '视频' };
const MEDIA_ORDER = ['image', 'gallery', 'gif', 'video'];
const PROCESSING = { queued: true, processing: true, sending: true };
const STATUS_QUICK = [
  ['', '全部'], ['unconfirmed', '未确认'], ['failed', '失败'],
  ['processing', '处理中'], ['sent', '已发送'], ['deduped', '去重'], ['fallback', '替代预览'],
];

function toDate(ts) {
  if (!ts && ts !== 0) return null;
  let date;
  if (typeof ts === 'number') date = new Date(ts < 1e12 ? ts * 1000 : ts);
  else if (/^\d+$/.test(String(ts))) date = new Date(Number(ts) < 1e12 ? Number(ts) * 1000 : Number(ts));
  else date = new Date(String(ts));
  return Number.isFinite(date.getTime()) ? date : null;
}
function clock(ts) {
  const date = toDate(ts);
  return date ? date.toLocaleTimeString('zh-CN', { hour12: false }) : '—';
}
function ageText(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '';
  if (ms < 5000) return '刚刚';
  if (ms < 60000) return Math.round(ms / 1000) + ' 秒前';
  if (ms < 3600000) return Math.round(ms / 60000) + ' 分钟前';
  if (ms < 86400000) return Math.round(ms / 3600000) + ' 小时前';
  return Math.round(ms / 86400000) + ' 天前';
}
function eventClock(ts, nowTs) {
  const date = toDate(ts);
  if (!date) return { text: '—', full: '', age: '' };
  const now = toDate(nowTs) || new Date();
  const sameDay = date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth() && date.getDate() === now.getDate();
  const time = date.toLocaleTimeString('zh-CN', { hour12: false });
  const pad = (n) => String(n).padStart(2, '0');
  const text = sameDay ? time : (pad(date.getMonth() + 1) + '-' + pad(date.getDate()) + ' ' + time);
  return { text, full: date.toLocaleString('zh-CN', { hour12: false }), age: ageText(now.getTime() - date.getTime()) };
}
function message(text, kind) {
  const el = document.getElementById('videoDeliveriesMsg');
  if (!el) return;
  el.textContent = text;
  el.className = 'meta' + (kind === 'err' ? ' err' : kind === 'ok' ? ' ok' : '');
}
function mediaOf(event) {
  const type = String((event && event.mediaType) || '').toLowerCase();
  return MEDIA[type] ? type : 'video';
}
function filterQuery() {
  const limitEl = document.getElementById('videoDeliveriesLimit');
  return {
    scope: String(document.getElementById('mediaFilterScope')?.value || '').trim().toLowerCase()
      .replace(/^群\s*(?=\d)/, 'group:').replace(/^私聊\s*(?=\d)/, 'private:'),
    type: String(document.getElementById('mediaFilterType')?.value || ''),
    status: String(document.getElementById('mediaFilterStatus')?.value || ''),
    limit: String(limitEl?.value || '60'),
  };
}
function matchesFilter(event, query) {
  if (query.scope && !String(event.scope || '').toLowerCase().includes(query.scope)) return false;
  if (query.type && mediaOf(event) !== query.type) return false;
  if (query.status === 'processing') return !!PROCESSING[event.status];
  if (query.status && event.status !== query.status) return false;
  return true;
}
function mediaCountsOf(payload, fallbackEvents) {
  const provided = payload && payload.mediaTypeCounts && typeof payload.mediaTypeCounts === 'object' ? payload.mediaTypeCounts : null;
  const out = {};
  if (provided) {
    for (const type of MEDIA_ORDER) out[type] = Number(provided[type]) || 0;
    return out;
  }
  for (const event of fallbackEvents) {
    const type = mediaOf(event);
    out[type] = (out[type] || 0) + 1;
  }
  return out;
}
function chip(attr, value, label, count, pressed) {
  return '<button type="button" class="delivery-chip" ' + attr + '="' + esc(value) + '" aria-pressed="' + (pressed ? 'true' : 'false') + '">'
    + esc(label) + '<span class="delivery-chip-count">' + Number(count || 0) + '</span></button>';
}
function renderQuickFilters(payload, query, events) {
  const typeBox = document.getElementById('videoDeliveriesQuick');
  const statusBox = document.getElementById('videoDeliveriesStatusQuick');
  const total = Number.isFinite(Number(payload.windowTotal)) ? Number(payload.windowTotal) : events.length;
  if (typeBox) {
    const counts = mediaCountsOf(payload, events);
    typeBox.innerHTML = [chip('data-delivery-type', '', '全部', total, query.type === '')]
      .concat(MEDIA_ORDER.map(type => chip('data-delivery-type', type, MEDIA[type], counts[type] || 0, query.type === type)))
      .join('');
  }
  if (statusBox) {
    const counts = payload.counts || {};
    const processing = Number(counts.queued || 0) + Number(counts.processing || 0) + Number(counts.sending || 0);
    const statusTotal = Number.isFinite(Number(payload.windowTotal)) ? Number(payload.windowTotal)
      : Object.values(counts).reduce((sum, n) => sum + (Number(n) || 0), 0);
    statusBox.innerHTML = STATUS_QUICK.map(([value, label]) => {
      const count = value === '' ? statusTotal : value === 'processing' ? processing : Number(counts[value] || 0);
      return chip('data-delivery-status', value, label, count, query.status === value);
    }).join('');
  }
}
function render(payload) {
  const list = document.getElementById('videoDeliveriesList');
  const summary = document.getElementById('videoDeliveriesSummary');
  if (!list || !summary) return;
  const all = Array.isArray(payload.events) ? payload.events : [];
  const query = filterQuery();
  const events = all.filter(event => matchesFilter(event, query));
  renderQuickFilters(payload, query, all);
  const counts = payload.counts || {};
  const parts = Object.keys(LABELS).map(key => (Number(counts[key]) > 0 ? LABELS[key][0] + ' ' + Number(counts[key]) : '')).filter(Boolean);
  const retain = Number(payload.retentionMs) > 0 ? Math.round(Number(payload.retentionMs) / 60000) + ' 分钟' : '未标明';
  const filtered = Boolean(query.scope || query.type || query.status);
  const totalWindow = payload.windowTotal ?? all.length;
  const reset = document.getElementById('videoDeliveriesReset');
  if (reset) reset.disabled = !filtered && query.limit === '60';
  summary.textContent = (filtered ? '筛出 ' + events.length + ' / ' + totalWindow : '当前窗口 ' + all.length) + ' 条'
    + (parts.length ? ' · ' + parts.join(' · ') : '')
    + ' · 事件保留 ' + retain + ' · 服务时间 ' + clock(payload.at);
  const clearButton = '<button type="button" class="small" data-clear-delivery-filters>清空筛选</button>';
  if (!events.length) {
    list.innerHTML = filtered
      ? '<div class="empty-state"><strong>没有符合筛选的投递</strong><p>清空搜索、或把类型 / 状态改回「全部」，就能看到窗口内的全部记录。</p>' + clearButton + '</div>'
      : '<div class="empty-state"><strong>最近没有媒体投递记录</strong><p>记录随发送与去重事件产生；空白只代表这段时间没有事件。</p></div>';
    return;
  }
  const now = Number(payload.at) || Date.now();
  const rows = events.map((event) => {
    const meta = LABELS[event.status] || [String(event.status || '未知'), 'b'];
    const unconfirmed = event.status === 'unconfirmed';
    const failed = event.status === 'failed';
    const statusCell = '<span class="pill ' + meta[1] + '">' + esc(meta[0]) + '</span>'
      + (unconfirmed ? ' <span class="hint" style="color:var(--warn-fg-strong)">先核对</span>' : '');
    const note = String(event.note || '');
    const noteCell = failed && !note ? '失败（无脱敏说明）' : (note || '—');
    const time = eventClock(event.at, now);
    const scope = String(event.scope || '—');
    const scopeCell = '<button type="button" class="delivery-scope-link" data-filter-scope="' + esc(scope) + '" title="只看该会话">' + esc(scope) + '</button>';
    return '<tr><td class="d-time" data-label="时间" title="' + esc(time.full) + '">' + esc(time.text)
      + '<span class="cell-sub">' + esc(time.age) + '</span></td>'
      + '<td class="d-scope" data-label="会话">' + scopeCell + '</td>'
      + '<td data-label="来源">' + esc(String(event.source || '—')) + '</td>'
      + '<td class="media-type" data-label="媒体">' + esc(MEDIA[mediaOf(event)]) + '</td>'
      + '<td data-label="状态">' + statusCell + '</td>'
      + '<td data-label="脱敏原因">' + esc(noteCell) + '</td></tr>';
  }).join('');
  list.innerHTML = '<table class="delivery-table"><caption class="sr-only">最近媒体投递记录，最新在前</caption><thead><tr><th scope="col">时间</th><th scope="col">会话</th><th scope="col">来源</th><th scope="col">媒体</th><th scope="col">状态</th><th scope="col">脱敏原因</th></tr></thead><tbody>' + rows + '</tbody></table>';
}
async function refreshDeliveries(force = false) {
  if (state.busy && !force) return { ok: false, ignored: true };
  const seq = ++state.seq;
  state.busy = true;
  const list = document.getElementById('videoDeliveriesList');
  const refreshBtn = document.getElementById('videoDeliveriesRefresh');
  if (list) list.setAttribute('aria-busy', 'true');
  if (refreshBtn) refreshBtn.disabled = true;
  try {
    const query = filterQuery();
    const params = new URLSearchParams();
    if (query.scope) params.set('scopeQuery', query.scope);
    if (query.type) params.set('mediaType', query.type);
    if (query.status === 'processing') params.set('inProgress', '1');
    else if (query.status) params.set('status', query.status);
    if (query.limit && query.limit !== '60') params.set('limit', query.limit);
    const payload = await apiRead('/api/operations/media-deliveries' + (params.size ? '?' + params : ''));
    if (seq !== state.seq) return { ok: true, ignored: true };
    if (!payload || !Array.isArray(payload.events)) throw new Error('投递响应缺少 events');
    state.last = payload;
    state.at = Date.now();
    state.error = null;
    const renderKey = JSON.stringify({ payload: { ...payload, at: 0 }, query });
    if (renderKey !== state.renderKey) {
      state.renderKey = renderKey;
      render(payload);
    }
    message('已更新 · ' + clock(Date.now()), 'ok');
    return { ok: true };
  } catch (error) {
    if (seq !== state.seq) return { ok: true, ignored: true };
    state.error = error;
    if (state.last) {
      message('更新失败（' + readErrorText(error) + '）：下面是 ' + clock(state.at) + ' 的最后成功数据。', 'err');
    } else {
      const listEl = document.getElementById('videoDeliveriesList');
      if (listEl) listEl.innerHTML = '<div class="empty-state"><strong>投递记录读取失败</strong><p>' + esc(readErrorText(error)) + '。空白不代表没有投递。</p><button type="button" class="small" data-retry-deliveries>重试</button></div>';
      message('读取失败：' + readErrorText(error), 'err');
    }
    return { ok: false, error };
  } finally {
    if (seq === state.seq) {
      state.busy = false;
      if (refreshBtn) refreshBtn.disabled = false;
      if (list) list.setAttribute('aria-busy', 'false');
    }
  }
}
function syncAuto() {
  if (state.timer) { clearInterval(state.timer); state.timer = null; }
  const auto = document.getElementById('videoDeliveriesAuto');
  if (!auto || !auto.checked) return;
  state.timer = setInterval(() => {
    if (document.hidden) return;
    if (document.getElementById('section-video-deliveries').hidden) return;
    void refreshDeliveries();
  }, 5000);
}
function resetFilters() {
  const scope = document.getElementById('mediaFilterScope');
  if (scope) scope.value = '';
  for (const [id, value] of [['mediaFilterType', ''], ['mediaFilterStatus', ''], ['videoDeliveriesLimit', '60']]) {
    const el = document.getElementById(id);
    if (el) el.value = value;
  }
  void refreshDeliveries(true);
}
async function clearDeliveries() {
  if (!window.confirm('清除最近的媒体投递记录？进行中的投递会保留，去重与发送账本不受影响。')) return;
  const btn = document.getElementById('videoDeliveriesClear');
  const seq = ++state.seq;
  state.busy = true;
  if (btn) btn.disabled = true;
  try {
    const payload = await apiRead('/api/operations/media-deliveries/clear', { method: 'POST', body: {}, timeoutMs: 15000 });
    if (seq !== state.seq) return;
    if (!payload || !Array.isArray(payload.events)) throw new Error('清除响应缺少 events');
    state.last = payload;
    state.at = Date.now();
    state.error = null;
    state.renderKey = '';
    render(payload);
    state.renderKey = JSON.stringify({ payload: { ...payload, at: 0, cleared: undefined, kept: undefined }, query: filterQuery() });
    const cleared = Number(payload.cleared) || 0;
    const kept = Number(payload.kept) || 0;
    message('已清除 ' + cleared + ' 条记录' + (kept ? '，保留 ' + kept + ' 条进行中的投递' : ''), 'ok');
  } catch (error) {
    if (seq === state.seq) message('清除失败：' + readErrorText(error), 'err');
  } finally {
    if (seq === state.seq) {
      state.busy = false;
      if (btn) btn.disabled = false;
    }
  }
}
document.getElementById('videoDeliveriesRefresh')?.addEventListener('click', () => void refreshDeliveries());
document.getElementById('videoDeliveriesAuto')?.addEventListener('change', function () {
  syncAuto();
  if (this.checked) void refreshDeliveries();
});
document.getElementById('videoDeliveriesReset')?.addEventListener('click', resetFilters);
document.getElementById('videoDeliveriesLimit')?.addEventListener('change', () => void refreshDeliveries(true));
document.getElementById('videoDeliveriesClear')?.addEventListener('click', () => void clearDeliveries());
function quickFilter(containerId, attr, selectId) {
  const box = document.getElementById(containerId);
  if (!box) return;
  box.addEventListener('click', (event) => {
    const button = event.target.closest('button[' + attr + ']');
    if (!button) return;
    const select = document.getElementById(selectId);
    if (!select) return;
    const value = button.getAttribute(attr) || '';
    const next = value && select.value === value ? '' : value;
    if (select.value === next) return;
    select.value = next;
    void refreshDeliveries(true);
  });
}
quickFilter('videoDeliveriesQuick', 'data-delivery-type', 'mediaFilterType');
quickFilter('videoDeliveriesStatusQuick', 'data-delivery-status', 'mediaFilterStatus');
document.getElementById('videoDeliveriesList')?.addEventListener('click', (event) => {
  const scopeButton = event.target.closest('[data-filter-scope]');
  if (scopeButton) {
    const input = document.getElementById('mediaFilterScope');
    if (input) { input.value = scopeButton.getAttribute('data-filter-scope') || ''; input.focus({ preventScroll: true }); }
    void refreshDeliveries(true);
    return;
  }
  if (event.target.closest('[data-clear-delivery-filters]')) { resetFilters(); return; }
  if (event.target.closest('[data-retry-deliveries]')) void refreshDeliveries(true);
});
let filterTimer;
['mediaFilterScope', 'mediaFilterType', 'mediaFilterStatus'].forEach((id) => {
  const el = document.getElementById(id);
  if (!el) return;
  el.addEventListener(el.tagName === 'SELECT' ? 'change' : 'input', () => {
    clearTimeout(filterTimer);
    filterTimer = setTimeout(() => { void refreshDeliveries(true); }, el.tagName === 'SELECT' ? 0 : 180);
  });
});
// 先应用搜索或待处理跳转的筛选，再发起一次查询。序号保证旧请求晚到时以新结果为准。
function openDeliveries({ mediaType, status, scope } = {}) {
  clearTimeout(filterTimer);
  if (mediaType !== undefined) document.getElementById('mediaFilterType').value = mediaType;
  if (status !== undefined) document.getElementById('mediaFilterStatus').value = status;
  if (scope !== undefined) {
    const input = document.getElementById('mediaFilterScope');
    input.value = scope;
    input.focus({ preventScroll: true });
  }
  return refreshDeliveries(true);
}

export { openDeliveries };
