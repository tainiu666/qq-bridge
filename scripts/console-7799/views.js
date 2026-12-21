function getPreference(key) {
  try { return localStorage.getItem('qqb-7799-' + key) || ''; } catch { return ''; }
}
function savePreference(key, value) {
  try { localStorage.setItem('qqb-7799-' + key, value); } catch {}
}
function setHtml(selector, html) {
  const element = $(selector);
  if (element._html === html) return;
  element.innerHTML = html;
  element._html = html;
  if (element.matches('.stack tbody')) {
    const headings = element.closest('table').tHead.rows[0].cells;
    for (const cell of element.querySelectorAll('td:not([colspan])')) {
      cell.dataset.heading = headings[cell.cellIndex].textContent;
    }
  }
}
function statusTag(label, tone = 'idle') {
  return `<span class="status" data-tone="${tone}">${esc(label)}</span>`;
}
function emptyRow(cols, message) {
  return `<tr><td class="empty" colspan="${cols}">${esc(message)}</td></tr>`;
}
function toast(message, duration = 3200) {
  const el = $('#toast');
  el.textContent = message;
  el.classList.add('show');
  clearTimeout(el._timer);
  el._timer = setTimeout(() => el.classList.remove('show'), duration);
}

const darkMode = matchMedia('(prefers-color-scheme: dark)');
function syncTheme() {
  const dark = document.documentElement.dataset.theme ? document.documentElement.dataset.theme === 'dark' : darkMode.matches;
  const button = $('#theme');
  button.firstElementChild.textContent = dark ? 'light_mode' : 'dark_mode';
  button.title = dark ? '切换到浅色模式' : '切换到深色模式';
  button.setAttribute('aria-label', button.title);
  historyByMetric.forEach((_, canvas) => graph(canvas));
}
$('#theme').onclick = () => {
  const theme = $('#theme .ico').textContent === 'light_mode' ? 'light' : 'dark';
  document.documentElement.dataset.theme = theme;
  savePreference('theme', theme);
  syncTheme();
};
darkMode.addEventListener('change', syncTheme);
syncTheme();

let checkRows = [];
function renderChecks(checks) {
  const order = { bad: 0, unknown: 1, idle: 2, ok: 3 };
  checkRows = (Array.isArray(checks) ? checks : []).filter(c => c && typeof c === 'object').map(c => ({
    check: c,
    key: checkPriorityOf(c) === 'key',
    state: c.standby === true ? 'idle' : checkStateOf(c)
  })).sort((a, b) => order[a.state] - order[b.state] || Number(b.key) - Number(a.key));
  const needsAttention = checkRows.filter(row => row.state === 'bad' || row.state === 'unknown');
  const alert = $('#checkAlert');
  alert.hidden = checkRows.length > 0 && !needsAttention.length;
  alert.textContent = checkRows.length ? needsAttention.length : '?';
  alert.title = checkRows.length ? '需关注 ' + needsAttention.length + ' 项' : '自检状态未知';
  alert.dataset.tone = needsAttention.some(r => r.key && r.state === 'bad') ? 'bad' : 'warn';
  const brief = $('#checkBrief');
  const counts = [ ['ok', '正常'], ['idle', '待命'], ['bad', '异常'], ['unknown', '未知'] ]
    .map(([state, label]) => {
      const count = checkRows.filter(r => r.state === state).length;
      return count ? count + ' 项' + label : '';
    });
  brief.textContent = counts.filter(Boolean).join(' · ') || '自检状态未知';
  showChecks();
}
function showChecks() {
  const rows = checkRows.filter(r => !$('#issuesOnly').checked || ['bad', 'unknown'].includes(r.state));
  const names = { idle: '待命', ok: '正常', unknown: '未知', bad: '异常' };
  setHtml('#checkTable', rows.length ? rows.map(({ check, state, key }) => `<tr>
    <td>${esc(check.label || check.id)}${key ? '<small class="priority">关键</small>' : ''}</td>
    <td>${statusTag(names[state], state)}</td>
    <td>${esc(check.detail || '暂无详情')}${check.hint ? `<p>${esc(check.hint)}</p>` : ''}</td>
    </tr>`).join('') : emptyRow(3, checkRows.length ? '当前没有需要关注的项目' : '暂未收到自检结果，请检查桥接连接。'));
}
$('#issuesOnly').onchange = showChecks;

function renderPorts(s) {
  const link = $('#fullConsole');
  const actualPort = Number(s.bridge.port) || 3100;
  link.href = 'http://127.0.0.1:' + actualPort + '/';
  link.title = '打开完整控制台 · 端口 ' + actualPort;
  const bind = s.bind || {};
  $('#follow').textContent = '端点跟随 · ' + (bind.follow ? '开启' : '关闭');
  setHtml('#bindFoot', ['http', 'ws'].map(protocol => `
    <div><strong>${protocol.toUpperCase()}</strong><code>${esc(bind[protocol + 'Url'] || '未设置')}</code>
    <span>令牌 ${esc(bind[protocol + 'Token'] || '未知')}</span></div>`).join(''));
  const identities = s.identities || [];
  setHtml('#idTable', identities.length ? identities.map(a => {
    const current = [a.bridgeHttp && 'HTTP', a.bridgeWs && 'WS'].filter(Boolean);
    return `<tr><td>${esc(a.httpPort || '—')} / ${esc(a.wsPort || '—')}</td>
      <td>${esc(a.uin)}</td><td>${esc(a.nickname || a.error || '—')}</td>
      <td>${a.online ? statusTag('已获取', 'ok') : statusTag('未获取')}</td>
      <td>${current.length ? statusTag(current.join(' + '), 'active') : '—'}</td></tr>`;
  }).join('') : emptyRow(5, '暂未获取到 SnowLuma 账号配置'));
  const ports = s.ports || [];
  setHtml('#portTable', ports.length ? ports.map(p => {
    const standby = p.lazy || p.port === 8188;
    return `<tr><td>${esc(p.port)}</td><td>${esc(p.label)}</td>
      <td>${p.open ? statusTag('监听中', 'ok') : statusTag(standby ? '按需待命' : '未监听')}</td></tr>`;
  }).join('') : emptyRow(3, '暂未获取到端口状态'));
}

// 刷新后继续等待本次重启，收到对应的结束报告才恢复展示历史记录。
let pendingRestartAttempt = '';
let pendingRestartSince = 0;
try {
  pendingRestartAttempt = sessionStorage.getItem('qqb-restart-attempt') || '';
  pendingRestartSince = Number(sessionStorage.getItem('qqb-restart-since')) || 0;
} catch {}
function rememberRestartAttempt(id) {
  pendingRestartAttempt = id || '';
  pendingRestartSince = id ? Date.now() : 0;
  try {
    if (id) {
      sessionStorage.setItem('qqb-restart-attempt', id);
      sessionStorage.setItem('qqb-restart-since', String(pendingRestartSince));
    } else {
      sessionStorage.removeItem('qqb-restart-attempt');
      sessionStorage.removeItem('qqb-restart-since');
    }
  } catch {}
}
const RESTART_REPORT_TIMEOUT_MS = 5 * 60 * 1000;
function restartWaitState(now) {
  if (!pendingRestartAttempt) return { waiting: false, timedOut: false, elapsed: 0 };
  const since = pendingRestartSince || now;
  const elapsed = Math.max(0, now - since);
  return { waiting: true, timedOut: elapsed > RESTART_REPORT_TIMEOUT_MS, elapsed: elapsed };
}
function tickRestartWait(rs) {
  if (!pendingRestartAttempt) return;
  if (currentReport(rs)) return;
  const wait = restartWaitState(Date.now());
  setHtml('#rsPill', statusTag(wait.timedOut ? '等待超时' : '等待报告', wait.timedOut ? 'bad' : 'active'));
  const phase = $('#rsPhase');
  if (phase) phase.textContent = wait.timedOut ? '等待本次重启报告超时，请点击重新同步' : '等待本次重启报告…';
  const btn = $('#rsResync');
  if (btn) btn.hidden = !wait.timedOut;
}
function currentReport(rs) {
  if (!pendingRestartAttempt) return rs?.report;
  const match = pickRestartAttempt({ pendingAttempt: pendingRestartAttempt, reportAttempt: rs?.report?.attempt });
  return match ? rs.report : null;
}
const phases = { init: '准备', baseline: '记录基线', stopping: '正在停止', releasing: '等待端口释放',
  launching: '正在启动', verifying: '检查服务响应', done: '已结束' };
const results = { ok: '全部正常', degraded: '部分降级', failed: '关键服务失败', busy: '重启中' };
function stageLabel(value) {
  const labels = { preserved:'保留会话', ready: '已就绪', closed: '已停止', slow: '较慢', forced: '强制关闭', failed: '失败',
    timeout: '超时', 'was-down': '原已停止', pending: '等待中', skipped: '已跳过' };
  const tones = { ready: 'ok', closed: 'ok', slow: 'warn', forced: 'warn', failed: 'bad', timeout: 'bad' };
  return statusTag(labels[value] || value || '—', tones[value]);
}
let restartRunning = false;
function renderRestart(rs) {
  const section = $('#restartSec');
  const report = currentReport(rs);
  const waiting = Boolean(pendingRestartAttempt && !report);
  const wait = waiting ? restartWaitState(Date.now()) : { timedOut: false };
  const active = Boolean(rs?.running || waiting);
  const wasActive = section.dataset.active === 'true';
  section.dataset.active = String(active);
  restartRunning = Boolean(rs?.running);
  syncActions();
  section.hidden = !active && !report;
  if (section.hidden) return;
  if (active) section.open = true;
  else if (wasActive) section.open = false;
  $('#rsTitle').textContent = active ? (rs?.report?.dshMode==='restart'?'完整重启进度':'安全重启进度') : (report?.dshMode==='restart'?'最近一次完整重启':'最近一次安全重启');
  const result = report?.result;
  const tone = active ? 'active' : result === 'ok' ? 'ok' : result === 'failed' ? 'bad' : 'warn';
  const label = waiting ? (wait.timedOut ? '等待超时' : '等待报告') : active ? '重启中' : results[result] || '结果未知';
  setHtml('#rsPill', statusTag(label, wait.timedOut ? 'bad' : tone));
  const time = report?.finishedAt || report?.startedAt;
  $('#rsTime').textContent = time ? new Date(time).toLocaleString('zh-CN', { hour12: false }) : '';
  $('#rsPhase').textContent = waiting ? (wait.timedOut ? '等待本次重启报告超时，请点击重新同步' : '等待本次重启报告…') : phases[report?.phase] || report?.phase || '正在重启';
  const notes = [];
  if (waiting) notes.push('本次请求 ' + pendingRestartAttempt);
  if (report) {
    if (report.trigger) notes.push('发起方 ' + report.trigger);
    if (Number.isFinite(report.durationMs)) notes.push('耗时 ' + fmtSpeed(report.durationMs));
    if (report.release) notes.push(report.release.ok ? '端口已释放' : '部分端口未释放');
    if (rs.warnings?.length) notes.push(...rs.warnings);
  }
  $('#rsMeta').textContent = notes.join(' · ');
  const resync = $('#rsResync');
  if (resync) resync.hidden = !(waiting && wait.timedOut);
  const rows = report?.services || [];
  setHtml('#rsRows', rows.length ? rows.map(r => `<tr>
    <td>${esc(r.label)} ${esc(r.port || '')}</td><td>${stageLabel(r.stop)}</td><td>${stageLabel(r.start)}</td>
    <td>${esc(r.detail || fmtSpeed(r.readyInMs))}</td></tr>`).join('') : emptyRow(4, '暂无服务明细'));
  if (!active && pendingRestartAttempt && (report.phase === 'done' || result)) rememberRestartAttempt('');
}

let logs = null;
let logSource = 'bridge';
function renderLogs(resetScroll = false) {
  const output = $('#logOutput');
  const query = $('#logSearch').value.trim().toLowerCase();
  const lines = Array.isArray(logs?.[logSource]) ? logs[logSource] : [];
  const visible = query ? lines.filter(line => line.toLowerCase().includes(query)) : lines;
  const message = !logs && $('#logError').hidden ? '正在读取日志…' : lines.length ? '未找到匹配的日志' : '暂无日志';
  const text = visible.join('\n') || message;
  const atBottom = output.scrollHeight - output.clientHeight - output.scrollTop < 5;
  if (text !== output.textContent || resetScroll) {
    output.textContent = text;
    if (resetScroll || atBottom) output.scrollTop = output.scrollHeight;
  }
  $('#copyLog').disabled = !visible.length;
  $('#lastStart').hidden = logSource !== 'start';
  $('#logCount').textContent = query ? `${visible.length} / ${lines.length} 行` : `最近 ${lines.length} 行`;
}
function updateLogs(data) {
  logs = data;
  $('#logError').hidden = true;
  renderLogs();
}
function showLogError(error) {
  $('#logError').textContent = (logs ? '日志更新失败，显示上次结果。' : '日志加载失败。') + error.message;
  $('#logError').hidden = false;
  if (!logs) renderLogs();
}
$('#logSearch').oninput = () => renderLogs(true);
$('#copyLog').onclick = async () => {
  try { await navigator.clipboard.writeText($('#logOutput').textContent); toast('已复制当前日志'); }
  catch { toast('复制失败，请选中日志手动复制'); }
};

const titles = { overview: '资源监控', health: '健康检查', ports: '接口指向', logs: '运行日志' };
function showView() {
  const [page, source] = location.hash.slice(1).split('/');
  const view = Object.hasOwn(titles, page) ? page : 'overview';
  for (const link of document.querySelectorAll('nav a')) {
    if (link.hash === '#' + view) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  for (const section of document.querySelectorAll('[data-view]')) section.hidden = section.dataset.view !== view;
  $('#pageTitle').textContent = titles[view];
  $('#summary').classList.toggle('compact', view !== 'overview');
  if (view !== 'logs') return;
  const links = [...document.querySelectorAll('#logNav a')];
  const active = links.find(link => link.hash === '#logs/' + source) || links[0];
  for (const link of links) {
    if (link === active) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  const next = active.hash.split('/')[1];
  if (next !== logSource) $('#logSearch').value = '';
  logSource = next;
  renderLogs(true);
}
window.addEventListener('hashchange', event => {
  showView();
  if (!new URL(event.oldURL).hash.startsWith('#logs') || !location.hash.startsWith('#logs')) window.scrollTo(0, 0);
});
showView();
