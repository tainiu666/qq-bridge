let refreshing = false;
// 【2026-12-08 离线恢复】请求必须带超时。原来 fetch 没有超时，控制台重启那几秒
// 请求会一直挂着，refreshing 卡在 true，页面此后再也不刷新——看起来就是「死了」。
// 现在 8 秒必返回，失败交给退避重试。
const REQ_TIMEOUT_MS = 8000;
async function consoleRequest(route, options = {}, timeout = REQ_TIMEOUT_MS) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const response = await fetch(route, { ...options, cache: 'no-store', signal: ctrl.signal });
    const text = await response.text();
    let data;
    try { data = JSON.parse(text); } catch {}
    if (!response.ok) {
      const err = new Error((data && data.error) || ('HTTP ' + response.status));
      err.status = response.status;
      throw err;
    }
    if (!data || typeof data !== 'object') throw new Error('控制台返回的数据格式无效');
    return data;
  } catch (e) {
    if (e && e.name === 'AbortError') throw new Error('请求超时（' + (timeout / 1000) + ' 秒）');
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

let paused = false;
// 【2026-12-08 离线恢复】离线条：要写清「第几次失败、几秒后重试」，并且能手动重试。
// 只改顶栏文字等于没说——页面看起来还是「一动不动」。
function renderOffline(text, tone) {
  const bar = $('#offlineBar');
  if (!bar) return;
  const dot = $('#offlineDot');
  if (dot) dot.className = 'dot ' + (tone === 'warn' ? 'warn' : 'bad');
  const el = $('#offlineText');
  if (el) el.textContent = text;
  bar.dataset.recovered = '0';
  bar.dataset.tone = tone === 'warn' ? 'warn' : 'bad';
  clearTimeout(bar._t);
  bar.hidden = false;
}

function renderOnline(note) {
  const bar = $('#offlineBar');
  if (!bar || bar.hidden) return;
  const dot = $('#offlineDot');
  if (dot) dot.className = 'dot ok';
  const el = $('#offlineText');
  if (el) el.textContent = note || '已恢复：控制台在响应';
  bar.dataset.recovered = '1';
  bar.dataset.tone = 'ok';
  clearTimeout(bar._t);
  bar._t = setTimeout(() => { bar.hidden = true; }, 4000);
}

// 【2026-12-08 刷新语义】三个手动入口（立即刷新 / 立即重试 / R 键）都要真采：
//   · 一律带 fresh=1；暂停只停自动轮询，手动照常工作；
//   · 同一时刻只允许一个 /api/state；撞上正在进行的请求就排队（pendingManual），不静默丢；
//   · 提示语必须等请求结果回来再写，不能点完先喊「已刷新」。
let pendingManual = false;

async function refresh(force = false) {
  // 暂停只停自动轮询：强制请求（手动刷新 / 重试 / R）照常进行
  // Keep tracking operations already in progress while the tab is hidden.
  if (!force && document.hidden && !pendingOperation && !pendingRestartAttempt && !restartRunning) {
    scheduleRefresh();
    return { ok: false, skipped: true };
  }
  if (!force && paused) { scheduleRefresh(); return { ok: false, skipped: true, error: '自动刷新已暂停' }; }
  if (refreshing) {
    // 手动刷新撞上轮询/上一份请求：记下来，等当前这一份结束立刻补做，而不是丢掉
    if (force) pendingManual = true;
    return { ok: false, queued: true, error: '正在刷新，这一次已排队' };
  }
  clearTimeout(refreshTimer);
  refreshTimer = null;
  refreshing = true;
  const route = '/api/state' + (force ? '?fresh=1' : '');
  const refreshLogs = document.hidden ? Promise.resolve() : consoleRequest('/api/logs')
    .then(data => { if (!document.hidden) updateLogs(data); })
    .catch(error => { if (!document.hidden) showLogError(error); });
  try {
    const wasOffline = failStreak > 0;
    const data = await consoleRequest(route);
    render(data);
    failStreak = 0;
    if (wasOffline) renderOnline('已恢复：控制台在响应');
    return { ok: true, at: data && data.at, state: data };
  } catch (e) {
    const msg = e && e.message ? e.message : String(e);
    failStreak++;
    showSummary(null);
    const next = paused ? '自动刷新已暂停，点「立即重试」或按 R' : Math.round(pollDelay() / 1000) + ' 秒后自动重试';
    renderOffline('第 ' + failStreak + ' 次请求失败，' + msg + '（' + next + '）');
    return { ok: false, error: msg };
  } finally {
    await refreshLogs;
    refreshing = false;
    if (pendingManual) {
      // 排队的手动刷新：立刻补一份 fresh，并且同样「结果回来再提示」。
      // 只补一份（连点也不会刷爆）：走 manualRefresh，成功/失败都会给出真实结论。
      pendingManual = false;
      setTimeout(() => { void manualRefresh(); }, 0);
    } else {
      scheduleRefresh();
    }
  }
}

// 三个手动入口统一走这里：结果回来再提示；失败说清真实错误和下一步
async function manualRefresh() {
  const ico = document.querySelector('#btnRefresh .ico');
  if (ico) { ico.classList.remove('spin'); void ico.getBoundingClientRect(); ico.classList.add('spin'); }
  const r = await refresh(true);
  if (r && r.ok) toast('已刷新 · ' + fmtClock(r.at || Date.now()));
  else if (r && r.queued) toast('正在刷新，这一次已排队，结果回来再提示…', 2600);
  else toast('刷新失败，点「立即重试」或按 R 重新获取', 5000);
  return r;
}

const ACT = {
  start: { tip: '正在请求启动…', done: '已发送启动指令，可在启动日志查看进度' },
  stop: {
    tip: '正在请求关闭…', done: '已发送关闭指令', label: '关闭全部',
    confirm: '将停止桥接与配套服务，保留 QQ 客户端与 DSH。'
  },
  restartFull: {
    tip: '正在请求完整重启…', done: '完整重启已提交，请查看进度', label: '完整重启',
    confirm: '将关闭并重新启动 DeepSeek Harness、桥接和配套服务。所有正在执行的 DSH 任务都会中断，请先保存工作。只想恢复连接时请选择安全重启。'
  },
  restart: {
    tip: '正在请求安全重启…', done: '已发送重启指令，可在总览查看进度', label: '安全重启',
    confirm: '将停止桥接与配套服务，等端口释放后依次启动和检查。预计需要 1–4 分钟，保留运行中的 DSH，未运行时自动补拉，并核对接口就绪。'
  },
  dshStart: {
    tip: '正在请求启动 DSH…', done: '启动 DSH 已提交，请查看操作进度', label: '启动 DSH',
    confirm: '将启动 DeepSeek Harness 服务；未就绪时由守护按退避自动重试。'
  },
  dshRestart: {
    tip: '正在请求重启 DSH…', done: '重启 DSH 已提交，请查看操作进度', label: '重启 DSH',
    confirm: '将单独重启 DeepSeek Harness，请先保存工作。检测到任务占用或无法确认时会取消操作。'
  },
  dshPause: {
    tip: '正在请求暂停 DSH 守护…', done: '暂停 DSH 守护已提交，请查看操作进度', label: '暂停守护',
    confirm: '将暂停 DSH 自动守护，不再自动拉起异常退出的 DSH（不会立即停止当前进程）。'
  },
  dshResume: {
    tip: '正在请求恢复 DSH 守护…', done: '恢复 DSH 守护已提交，请查看操作进度', label: '恢复守护',
    confirm: '将恢复 DSH 自动守护；DSH 未运行时守护会自动拉起。'
  }
};

let busy = false;
function savePendingOperation() {
  try {
    if (pendingOperation) sessionStorage.setItem('qqb-operation-pending', JSON.stringify(pendingOperation));
    else sessionStorage.removeItem('qqb-operation-pending');
  } catch {}
}
function loadPendingOperation() {
  try {
    const raw = sessionStorage.getItem('qqb-operation-pending');
    if (!raw) return null;
    const p = JSON.parse(raw);
    if (!p || typeof p !== 'object' || !p.action || !Number.isFinite(Number(p.since))) return null;
    return { attempt: String(p.attempt || ''), action: String(p.action), since: Number(p.since) };
  } catch { return null; }
}
pendingOperation = loadPendingOperation();
function rememberOperationAttempt(attempt, action) {
  pendingOperation = { attempt: String(attempt || ''), action: String(action || ''), since: Date.now() };
  savePendingOperation();
}
function actionLockState(ctx) {
  const c = ctx && typeof ctx === 'object' ? ctx : {};
  const op = c.operation && typeof c.operation === 'object' ? c.operation : null;
  const pending = c.pending && typeof c.pending === 'object' ? c.pending : null;
  const now = Number.isFinite(c.now) ? c.now : Date.now();
  const wait = operationWaitState(op, pending, now);
  const running = Boolean(op && op.running);
  // 2026-12-26：服务端 operation 卡死（例如 DSH 重启拖了 3 分钟）时 running 一直是 true，
  // 按钮会被一直锁住。超过该动作的超时上限就视为僵死、不再锁按钮；
  // 并发安全由服务端命名管道互斥兜底（真的还在跑会返回 409「已有运维操作执行中」）。
  const startedAt = op ? Number(op.startedAt) : NaN;
  const stale = running && Number.isFinite(startedAt) && startedAt > 0 && now - startedAt > operationTimeout(op && op.action);
  const activeRunning = running && !stale;
  const base = Boolean(c.busy || c.restartRunning || activeRunning || wait.waiting);
  const allowStop = Boolean(activeRunning && op && op.action === 'start' && !c.busy && !c.restartRunning);
  return { base: base, allowStop: allowStop, waiting: wait.waiting, timedOut: wait.timedOut, stale: stale };
}
function isActionLocked(action, ctx) {
  const state = actionLockState(ctx);
  if (action === 'stop' && state.allowStop) return false;
  return state.base;
}
function currentActionContext() {
  return {
    busy: busy,
    restartRunning: restartRunning,
    operation: lastRenderedState ? lastRenderedState.operation : null,
    pending: pendingOperation,
    now: Date.now()
  };
}
function syncActions() {
  const ctx = currentActionContext();
  for (const button of document.querySelectorAll('.actions button')) {
    button.disabled = isActionLocked(button.dataset.action || '', ctx);
  }
}
function confirmAction(action, meta) {
  const dialog = $('#confirmAct');
  dialog.returnValue = '';
  dialog.dataset.action = action;
  $('#confirmTitle').textContent = '确定' + meta.label + (/(DSH|守护)$/.test(meta.label) ? '？' : '服务？');
  $('#confirmDescription').textContent = meta.confirm;
  $('#acceptAct').textContent = meta.label;
  dialog.showModal();
  return new Promise(resolve => {
    dialog.addEventListener('close', () => resolve(dialog.returnValue === 'confirm'), { once: true });
  });
}

// 桌面启动凭据只用于打开完整控制台，不授予启停权限。
const launchReady = (async () => {
  if (!location.hash.startsWith('#launch=')) {
    try { return sessionStorage.getItem('fullConsoleSession'); } catch { return null; }
  }
  const proof = location.hash.slice(8);
  history.replaceState(null, '', location.pathname);
  if (!/^[a-f0-9]{64}$/.test(proof)) return null;
  try {
    const { session } = await consoleRequest('/api/launch', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-launch-proof': proof }, body: '{}'
    });
    try { sessionStorage.setItem('fullConsoleSession', session); } catch {}
    return session;
  } catch { return null; }
})();

let openingFull = false;
$('#fullConsole').onclick = async event => {
  event.preventDefault();
  if (openingFull) return;
  openingFull = true;
  const link = event.currentTarget;
  const tab = window.open('about:blank', '_blank');
  if (tab) tab.opener = null;
  let target = link.href;
  try {
    const session = await launchReady;
    let token;
    try { token = localStorage.getItem('consoleToken'); } catch {}
    if (session || token) {
      const headers = { 'content-type': 'application/json' };
      if (session) headers['x-launch-session'] = session;
      if (token) headers['x-console-token'] = token;
      const { port, code } = await consoleRequest('/api/full-console', { method: 'POST', headers, body: '{}' });
      if (Number.isInteger(port) && /^[a-f0-9]{64}$/.test(code)) {
        target = 'http://127.0.0.1:' + port + '/#desktop=' + code;
      }
    }
  } catch (error) {
    if (error.status !== 401) {
      tab?.close();
      toast(error.message, 6000);
      return;
    }
  } finally { openingFull = false; }
  if (tab) tab.location.replace(target);
  else location.assign(target);
};

async function actionRequest(action) {
  let token = '';
  try { token = localStorage.getItem('consoleToken') || ''; } catch {}
  const send = (t) => consoleRequest('/api/action', {
    method: 'POST', headers: { 'content-type': 'application/json', ...(t ? { 'x-console-token': t } : {}) }, body: JSON.stringify({ action })
  }, 23000);
  try {
    return await send(token);
  } catch (e) {
    if (e.status !== 401) throw e;
    const entered = typeof prompt === 'function' ? prompt('请输入控制台访问令牌（config.json 的 consoleToken 或 state/console-token）：') : null;
    if (!entered) throw e;
    token = String(entered).trim();
    try { localStorage.setItem('consoleToken', token); } catch {}
    return send(token);
  }
}
async function act(action) {
  if ($('#confirmAct').open) return;
  const meta = ACT[action];
  if (!meta) return;
  if (isActionLocked(action, currentActionContext())) return;
  if (meta.confirm && !await confirmAction(action, meta)) return;
  if (busy || restartRunning) return;
  busy = true;
  syncActions();
  toast(meta.tip, 90000);
  try {
    const d = await actionRequest(action);
    // 所有动作都带 attempt：只认本次提交对应的 operation，旧报告不会被当成本次结果
    if (d && d.ok) {
      rememberOperationAttempt(d.attempt || '', action);
      if ((action === 'restart' || action === 'restartFull') && d.attempt) {
        rememberRestartAttempt(d.attempt);
        renderRestart(null);
      }
    } else {
      pendingOperation = null;
      savePendingOperation();
    }
    renderOperation(lastRenderedState ? lastRenderedState.operation : null);
    const reason = d && (d.error || d.output) ? (d.error || d.output) : '服务端未返回原因';
    toast(d && d.ok ? meta.done : ('失败：' + reason), d && d.ok ? 5000 : 7000);
  } catch (e) {
    toast('指令发送失败：' + (e && e.message ? e.message : String(e)), 7000);
  } finally {
    busy = false;
    syncActions();
    setTimeout(() => { void refresh(true); }, 900);
  }
}

$('#btnStart').onclick = () => act('start');
$('#btnStop').onclick = () => act('stop');
$('#btnRestartFull').onclick = () => act('restartFull');
$('#btnRestart').onclick = () => act('restart');
$('#btnDshStart').onclick = () => act('dshStart');
$('#btnDshRestart').onclick = () => act('dshRestart');
$('#btnDshPause').onclick = () => act('dshPause');
$('#btnDshResume').onclick = () => act('dshResume');
// 2026-12-08：轮询改成「有界退避 + 自调度」。
// 前台 5 秒、闲置 15 秒、隐藏且空闲时只检查是否恢复；连续失败按 2→4→8→16→30 秒退避，恢复后立刻回到 5 秒。
let refreshTimer = null;
let failStreak = 0;
let lastActivity = Date.now();
function markActivity() {
  const idle = Date.now() - lastActivity >= 60000;
  lastActivity = Date.now();
  if (idle && !document.hidden && !paused && !refreshing) void refresh();
}
for (const event of ['pointerdown', 'keydown', 'scroll']) {
  document.addEventListener(event, markActivity, { passive: true });
}
function pollDelay() {
  if (failStreak > 0) return Math.min(30000, 2000 * Math.pow(2, Math.min(failStreak - 1, 4)));
  if (pendingOperation || pendingRestartAttempt || restartRunning) return 5000;
  if (document.hidden) return 60000;
  return Date.now() - lastActivity >= 60000 ? 15000 : 5000;
}
function scheduleRefresh() {
  // 只留一个 timer：清掉旧的再设。visibilitychange / 暂停恢复 / 动作后刷新
  // 都只可能留下这一份轮询，不会叠出双份。
  clearTimeout(refreshTimer);
  refreshTimer = null;
  if (paused || refreshing) return;
  refreshTimer = setTimeout(() => { refreshTimer = null; void refresh(); }, pollDelay());
}
document.addEventListener('visibilitychange', () => {
  lastActivity = Date.now();
  if (document.hidden) scheduleRefresh();
  else void refresh();
});

// 键盘：R 立即刷新、P 暂停/继续（输入框里敲不拦）
document.addEventListener('keydown', (e) => {
  if (e.ctrlKey || e.metaKey || e.altKey || e.repeat || $('#confirmAct').open) return;
  if (e.target && /^(input|textarea|select)$/i.test(e.target.tagName)) return;
  // R 必须真采（fresh=1）并且等结果再提示；暂停时也照常工作
  if (e.key === 'r' || e.key === 'R') void manualRefresh();
  else if (e.key === 'p' || e.key === 'P') $('#btnPause').click();
});
// 立即刷新 / 暂停轮询（页面开着的时候不想让它一直转就按暂停）
$('#btnRefresh').onclick = () => { void manualRefresh(); };
$('#btnPause').onclick = () => {
  paused = !paused;
  const b = $('#btnPause');
  $('#txtPause').textContent = paused ? '继续' : '暂停';
  $('#updateLabel').textContent = paused ? '已暂停' : '更新于';
  b.title = paused ? '继续自动刷新 (P)' : '暂停自动刷新 (P)';
  $('#icoPause').hidden = paused;
  $('#icoPlay').hidden = !paused;
  b.classList.toggle('on', paused);
  b.setAttribute('aria-pressed', paused ? 'true' : 'false');
  if (paused) { clearTimeout(refreshTimer); refreshTimer = null; scheduleRefresh(); }
  else void refresh();
  toast(paused ? '已暂停自动刷新（手动刷新 / 重试 / R 仍然可用）' : '已恢复自动刷新');
};

$('#btnRetry').onclick = () => { void manualRefresh(); };

function resyncWaiting() {
  if (pendingOperation && lastRenderedState && !operationMatches(lastRenderedState.operation, pendingOperation)) {
    pendingOperation = { attempt: pendingOperation.attempt, action: pendingOperation.action, since: Date.now() };
    savePendingOperation();
  }
  if (pendingRestartAttempt) {
    pendingRestartSince = Date.now();
    try { sessionStorage.setItem('qqb-restart-since', String(pendingRestartSince)); } catch {}
  }
  if (lastRenderedState) {
    renderDsh(lastRenderedState);
    renderOperation(lastRenderedState.operation);
    renderRestart(lastRenderedState.restart);
  }
  syncActions();
  void manualRefresh();
}
$('#opResync').onclick = () => resyncWaiting();
$('#rsResync').onclick = () => resyncWaiting();
setInterval(() => {
  if (document.hidden || !lastRenderedState) return;
  renderDsh(lastRenderedState);
  renderOperation(lastRenderedState.operation);
  tickRestartWait(lastRenderedState.restart);
  syncActions();
}, 1000);
void refresh();
