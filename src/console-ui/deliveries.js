import { readErrorText, apiRead } from './api.js';
import { esc } from './display.js';

// ── 最近媒体投递（2026-12-08）：图片 / 图集 / GIF / 视频统一读新接口 ──
// 有界、只读、脱敏；筛选在前端对已取回的事件做，不展示 URL/路径/内容/令牌/指纹。

const state = { busy: false, last: null, at: 0, error: null, seq: 0, timer: null };
const LABELS = {
  queued: ['已排队', 'b'], processing: ['处理中', 'b'], sending: ['发送中', 'b'],
  sent: ['已发送', 'g'], fallback: ['替代预览', 'g'], unconfirmed: ['未确认', 'y'],
  failed: ['明确失败', 'r'], deduped: ['去重命中', 'b'],
};
// 后端白名单只有这四类；旧事件没有 mediaType，一律当视频。
const MEDIA = { image: '图片', gallery: '图集', gif: 'GIF', video: '视频' };
const PROCESSING = { queued: true, processing: true, sending: true };
function clock(ts) {
  if (!ts) return '—';
  let date;
  if (typeof ts === 'number') date = new Date(ts < 1e12 ? ts * 1000 : ts);
  else if (/^\d+$/.test(String(ts))) date = new Date(Number(ts) < 1e12 ? Number(ts) * 1000 : Number(ts));
  else date = new Date(String(ts));
  if (!Number.isFinite(date.getTime())) return '—';
  return date.toLocaleTimeString('zh-CN', { hour12: false });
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
  return {
    scope: String(document.getElementById('mediaFilterScope')?.value || '').trim().toLowerCase()
      .replace(/^群\s*(?=\d)/, 'group:').replace(/^私聊\s*(?=\d)/, 'private:'),
    type: String(document.getElementById('mediaFilterType')?.value || ''),
    status: String(document.getElementById('mediaFilterStatus')?.value || ''),
  };
}
function matchesFilter(event, query) {
  if (query.scope && !String(event.scope || '').toLowerCase().includes(query.scope)) return false;
  if (query.type && mediaOf(event) !== query.type) return false;
  if (query.status === 'processing') return !!PROCESSING[event.status];
  if (query.status && event.status !== query.status) return false;
  return true;
}
function render(payload) {
  const list = document.getElementById('videoDeliveriesList');
  const summary = document.getElementById('videoDeliveriesSummary');
  if (!list || !summary) return;
  const all = Array.isArray(payload.events) ? payload.events : [];
  const query = filterQuery();
  const events = all.filter(event => matchesFilter(event, query));
  const counts = payload.counts || {};
  const parts = Object.keys(LABELS).map(key => (Number(counts[key]) > 0 ? LABELS[key][0] + ' ' + Number(counts[key]) : '')).filter(Boolean);
  const retain = Number(payload.retentionMs) > 0 ? Math.round(Number(payload.retentionMs) / 60000) + ' 分钟' : '未标明';
  const filtered = Boolean(query.scope || query.type || query.status);
  summary.textContent = (filtered ? '筛出 ' + events.length + ' / ' + (payload.windowTotal ?? all.length) : '当前窗口 ' + all.length) + ' 条'
    + (parts.length ? ' · ' + parts.join(' · ') : '')
    + ' · 事件保留 ' + retain + ' · 服务时间 ' + clock(payload.at);
  if (!events.length) {
    list.innerHTML = filtered
      ? '<div class="empty-state"><strong>没有符合筛选的投递</strong><p>清空搜索、或把类型 / 状态改回「全部」，就能看到窗口内的全部记录。</p></div>'
      : '<div class="empty-state"><strong>最近没有媒体投递记录</strong><p>记录随发送与去重事件产生；空白只代表这段时间没有事件。</p></div>';
    return;
  }
  const rows = events.map((event) => {
    const meta = LABELS[event.status] || [String(event.status || '未知'), 'b'];
    const unconfirmed = event.status === 'unconfirmed';
    const failed = event.status === 'failed';
    const statusCell = '<span class="pill ' + meta[1] + '">' + meta[0] + '</span>'
      + (unconfirmed ? ' <span class="hint" style="color:var(--warn-fg-strong)">先核对</span>' : '');
    const note = String(event.note || '');
    const noteCell = failed && !note ? '失败（无脱敏说明）' : (note || '—');
    return '<tr><td class="d-time">' + clock(event.at) + '</td>'
      + '<td class="d-scope">' + esc(String(event.scope || '—')) + '</td>'
      + '<td>' + esc(String(event.source || '—')) + '</td>'
      + '<td class="media-type">' + MEDIA[mediaOf(event)] + '</td>'
      + '<td>' + statusCell + '</td>'
      + '<td>' + esc(noteCell) + '</td></tr>';
  }).join('');
  list.innerHTML = '<table class="delivery-table"><thead><tr><th>时间</th><th>会话</th><th>来源</th><th>媒体</th><th>状态</th><th>脱敏原因</th></tr></thead><tbody>' + rows + '</tbody></table>';
}
async function refreshDeliveries(force = false) {
  if (state.busy && !force) return { ok: false, ignored: true };
  const seq = ++state.seq;
  state.busy = true;
  try {
    const query = filterQuery();
    const params = new URLSearchParams();
    if (query.scope) params.set('scopeQuery', query.scope);
    if (query.type) params.set('mediaType', query.type);
    if (query.status === 'processing') params.set('inProgress', '1');
    else if (query.status) params.set('status', query.status);
    const payload = await apiRead('/api/operations/media-deliveries' + (params.size ? '?' + params : ''));
    if (seq !== state.seq) return { ok: true, ignored: true };
    if (!payload || !Array.isArray(payload.events)) throw new Error('投递响应缺少 events');
    state.last = payload;
    state.at = Date.now();
    state.error = null;
    render(payload);
    message('已更新 · ' + clock(Date.now()), 'ok');
    return { ok: true };
  } catch (error) {
    if (seq !== state.seq) return { ok: true, ignored: true };
    state.error = error;
    if (state.last) {
      message('更新失败（' + readErrorText(error) + '）：下面是 ' + clock(state.at) + ' 的最后成功数据。', 'err');
    } else {
      const list = document.getElementById('videoDeliveriesList');
      if (list) list.innerHTML = '<div class="empty-state"><strong>投递记录读取失败</strong><p>' + esc(readErrorText(error)) + '。空白不代表没有投递。</p></div>';
      message('读取失败：' + readErrorText(error), 'err');
    }
    return { ok: false, error };
  } finally {
    if (seq === state.seq) state.busy = false;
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
document.getElementById('videoDeliveriesRefresh')?.addEventListener('click', () => void refreshDeliveries());
document.getElementById('videoDeliveriesAuto')?.addEventListener('change', function () {
  syncAuto();
  if (this.checked) void refreshDeliveries();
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
