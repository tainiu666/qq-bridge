import { api, consoleRead, consoleReadShared, setModuleState } from './api.js';
import { esc, formatDateTime } from './display.js';

// 会话搜索只过滤已经取到的数据：输入即筛，不额外打 /api/sessions。
function sessionSearchQuery() {
  return String(document.getElementById('sessionSearch')?.value || '').trim().toLowerCase();
}
function sessionKeyLabel(x) {
  const label = typeof x.label === 'string' ? x.label.trim() : '';
  return label || String(x.baseKey || x.key || '—');
}
function sessionMatches(x, query) {
  if (!query) return true;
  const hay = [x.key, x.baseKey, x.qq, x.label, x.sessionId, x.name].filter(Boolean).join(' ').toLowerCase();
  return hay.includes(query);
}
function sessionBusyPill(busy) {
  if (busy === true) return '<span class="pill b">忙碌</span>';
  if (busy === false) return '<span class="pill g">空闲</span>';
  return '<span class="pill">未知</span>';
}
function formatSessionActive(ts) {
  const value = Number(ts);
  if (!Number.isFinite(value) || value <= 0) return '未知';
  return formatDateTime(value);
}
function sessionRowsHtml(list) {
  let html = '<table><tr><th>QQ 会话</th><th>最近活动</th><th>状态</th><th>槽</th><th>当前人格</th><th></th></tr>';
  for (const x of list) {
    const ownerTag = x.owner ? ' <span class="pill r">管理员</span>' : '';
    const slotPill = x.slot === 'guest' ? '<span class="pill g">群友槽</span>'
      : x.slot === 'owner' ? '<span class="pill r">群聊</span>'
      : '<span class="pill b">私聊</span>';
    const roleCell = x.role ? `<span class="pill r">${esc(x.role)}</span>` : '<span class="meta">默认（小鲸鱼）</span>';
    const headKey = x.baseKey || x.key;
    const subKey = x.key !== headKey ? `<span class="cell-sub">槽 ${esc(x.key)}</span>` : '';
    const sessionLine = x.sessionId ? `<span class="cell-sub"><code>${esc(x.sessionId)}</code></span>` : '';
    html += `<tr><td>${esc(sessionKeyLabel(x))}${subKey}${ownerTag}${sessionLine}</td>`
      + `<td class="d-time">${esc(formatSessionActive(x.lastActivityAt))}</td>`
      + `<td>${sessionBusyPill(x.busy)}</td>`
      + `<td>${slotPill}</td><td>${roleCell}</td>`
      + `<td><button class="small" data-reset-key="${esc(x.key)}">清除上下文</button></td></tr>`;
  }
  return html + '</table>';
}

// 相同数据不重画；数据变了也要保住仍在的那个按钮的焦点与页面滚动位置。
function renderSessions(list) {
  const box = document.getElementById('sessionList');
  if (!box) return;
  const mod = consoleRead.sessions;
  const query = sessionSearchQuery();
  // 过滤词也算「数据的一部分」：只改搜索框也要重画，但不必重新请求。
  const signature = JSON.stringify(list) + '\u0000' + query;
  if (signature === mod.rendered) return;
  const active = document.activeElement;
  const focusedKey = active && box.contains(active) ? (active.dataset.resetKey || '') : '';
  const pageY = window.scrollY;
  const pageX = window.scrollX;
  const boxTop = box.scrollTop;
  const boxLeft = box.scrollLeft;
  document.getElementById('metricSessions').textContent = list.length;
  const visible = list.filter(x => sessionMatches(x, query));
  const filterMsg = document.getElementById('sessionFilterMsg');
  if (filterMsg) filterMsg.textContent = query ? ('筛出 ' + visible.length + ' / ' + list.length + ' 个会话') : (list.length ? '共 ' + list.length + ' 个会话' : '');
  box.innerHTML = !list.length
    ? '<div class="empty-state"><strong>还没有会话</strong><p>白名单中的群或好友发来消息后，会话会显示在这里。</p></div>'
    : visible.length
      ? sessionRowsHtml(visible)
      : '<div class="empty-state"><strong>没有匹配的会话</strong><p>换个 QQ 号、名字或会话 ID 试试，清空搜索框可看全部。</p></div>';
  mod.rendered = signature;
  box.querySelectorAll('[data-reset-key]').forEach(btn => btn.addEventListener('click', async () => {
    if (!confirm('确定清除该会话的上下文？下次消息将开新会话。')) return;
    const r = await api('/api/session/reset', 'POST', { key: btn.dataset.resetKey });
    alert(r.ok ? '✅ 已清除上下文' : ('❌ ' + (r.error || '失败')));
    mod.rendered = '';
    refreshSessions();
  }));
  if (focusedKey) {
    const again = Array.from(box.querySelectorAll('[data-reset-key]')).find(b => b.dataset.resetKey === focusedKey);
    if (again) again.focus({ preventScroll: true });
  }
  if (box.scrollTop !== boxTop) box.scrollTop = boxTop;
  if (box.scrollLeft !== boxLeft) box.scrollLeft = boxLeft;
  if (window.scrollY !== pageY || window.scrollX !== pageX) window.scrollTo({ top: pageY, left: pageX, behavior: 'instant' });
}

document.getElementById('sessionSearch')?.addEventListener('input', () => {
  // 还没成功读到过会话时不要画「没有会话」：那次判断交给接口结果。
  if (Array.isArray(consoleRead.sessions.last)) renderSessions(consoleRead.sessions.last);
});

// 计数与列表共用同一次在途请求、同一份数据和同一个时间戳：
// 不会出现「角标已经是新数字、表格还是旧数据」，旧返回也没有机会覆盖新数据。
function applySessionsResult(result, { render }) {
  const mod = consoleRead.sessions;
  if (result.startedAt < (mod.appliedFrom || 0)) return { ok: result.ok, ignored: true, error: result.error };
  const fail = (error) => {
    mod.error = error;
    setModuleState('sessionListState', mod.last ? 'stale' : 'first', error, mod.at, refreshSessions);
    if (!mod.last && mod.rendered === '') {
      const box = document.getElementById('sessionList');
      if (box) box.innerHTML = '<div class="empty-state"><strong>会话映射读取失败</strong><p>还没有成功读到过数据，所以这里不推断「没有会话」。修好桥接后会自动重试，也可以点上面的「重试」。</p></div>';
    }
    return { ok: false, error };
  };
  if (!result.ok) return fail(result.error);
  const list = result.data ? result.data.sessions : undefined;
  if (!Array.isArray(list)) return fail(new Error('会话响应缺少 sessions 数组'));
  mod.appliedFrom = result.startedAt;
  mod.last = list;
  mod.at = Date.now();
  mod.error = null;
  document.getElementById('metricSessions').textContent = list.length;
  if (render) renderSessions(list);
  setModuleState('sessionListState', null);
  return { ok: true };
}

function refreshSessions() {
  return consoleReadShared(consoleRead.sessions, '/api/sessions').then((result) => applySessionsResult(result, { render: true }));
}

// 非当前页时只轻量数一下，不重画表格；数据与时间戳仍和列表共用。
function refreshSessionsCount() {
  return consoleReadShared(consoleRead.sessions, '/api/sessions').then((result) => applySessionsResult(result, { render: false }));
}

function pendingWaitText(createdAt) {
  const created = Number(createdAt);
  if (!Number.isFinite(created) || created <= 0) return '未知';
  const ms = Math.max(0, Date.now() - created);
  if (ms < 60000) return Math.max(1, Math.round(ms / 1000)) + ' 秒';
  if (ms < 3600000) return Math.round(ms / 60000) + ' 分钟';
  if (ms < 86400000) return Math.round(ms / 3600000) + ' 小时';
  return Math.round(ms / 86400000) + ' 天';
}

function renderPending(list) {
  const box = document.getElementById('pendingList');
  if (!box) return;
  const mod = consoleRead.pending;
  // 等待时长每分钟都要重算，但数据本身没变：把分钟数并进签名，避免一直停在旧时长。
  const signature = JSON.stringify(list) + '\u0000' + Math.floor(Date.now() / 60000);
  if (signature === mod.rendered) return;
  const pageY = window.scrollY;
  const pageX = window.scrollX;
  const boxTop = box.scrollTop;
  const boxLeft = box.scrollLeft;
  document.getElementById('metricPending').textContent = list.length;
  document.getElementById('pendingCount').textContent = list.length;
  if (!list.length) {
    box.innerHTML = '<div class="empty-state"><strong>暂时没有待处理请求</strong><p>AI 的提问或工具审批会出现在这里，请前往对应 QQ 会话回复。</p></div>';
  } else {
    let html = '<table><tr><th>会话</th><th>类型</th><th>详情</th><th>创建</th><th>等待</th><th>操作</th></tr>';
    for (const x of list) {
      const kind = x.kind === 'approval' ? '<span class="pill r">审批</span>' : '<span class="pill b">提问</span>';
      let detail = '';
      if (x.kind === 'approval') detail = `${esc(x.toolName)}${x.reason ? '：' + esc(x.reason) : ''}`;
      else if (x.questions) detail = x.questions.map(q => esc(q.question)).join(' / ');
      const created = Number(x.createdAt);
      const createdText = Number.isFinite(created) && created > 0 ? formatDateTime(created) : '未知';
      html += `<tr><td>${esc(x.key)}</td><td>${kind}</td><td>${detail}</td>`
        + `<td class="d-time">${esc(createdText)}</td><td class="d-time">${esc(pendingWaitText(created))}</td>`
        + `<td><div class="pending-actions"><button class="small" data-goto-session="${esc(x.key)}">定位到会话</button>`
        + `<button class="small" data-view-delivery="${esc(x.key)}">查看投递</button></div></td></tr>`;
    }
    box.innerHTML = html + '</table>';

  }
  mod.rendered = signature;
  if (box.scrollTop !== boxTop) box.scrollTop = boxTop;
  if (box.scrollLeft !== boxLeft) box.scrollLeft = boxLeft;
  if (window.scrollY !== pageY || window.scrollX !== pageX) window.scrollTo({ top: pageY, left: pageX, behavior: 'instant' });
}

// 待处理同样：计数与列表吃同一份数据和同一个时间戳，旧返回不得覆盖新数据。
function applyPendingResult(result, { render }) {
  const mod = consoleRead.pending;
  if (result.startedAt < (mod.appliedFrom || 0)) return { ok: result.ok, ignored: true, error: result.error };
  const fail = (error) => {
    mod.error = error;
    setModuleState('pendingListState', mod.last ? 'stale' : 'first', error, mod.at, refreshPending);
    if (!mod.last && mod.rendered === '') {
      const box = document.getElementById('pendingList');
      if (box) box.innerHTML = '<div class="empty-state"><strong>待处理请求读取失败</strong><p>还没有成功读到过数据，所以这里不推断「没有待处理请求」。</p></div>';
    }
    return { ok: false, error };
  };
  if (!result.ok) return fail(result.error);
  const list = result.data ? result.data.pending : undefined;
  if (!Array.isArray(list)) return fail(new Error('待处理响应缺少 pending 数组'));
  mod.appliedFrom = result.startedAt;
  mod.last = list;
  mod.at = Date.now();
  mod.error = null;
  document.getElementById('metricPending').textContent = list.length;
  document.getElementById('pendingCount').textContent = list.length;
  if (render) renderPending(list);
  setModuleState('pendingListState', null);
  return { ok: true };
}

function refreshPending() {
  return consoleReadShared(consoleRead.pending, '/api/pending').then((result) => applyPendingResult(result, { render: true }));
}

function refreshPendingCount() {
  return consoleReadShared(consoleRead.pending, '/api/pending').then((result) => applyPendingResult(result, { render: false }));
}

function focusSession(key) {
  const input = document.getElementById('sessionSearch');
  if (!input) return;
  input.value = key;
  if (Array.isArray(consoleRead.sessions.last)) renderSessions(consoleRead.sessions.last);
  input.focus({ preventScroll: true });
}

export { refreshSessions, refreshPending, focusSession, refreshSessionsCount, refreshPendingCount };
