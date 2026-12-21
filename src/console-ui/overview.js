import { api, consoleRead, consoleReadShared, readErrorText, stampClock } from './api.js';
import { fmtAgoMs, formatDateTime, showConsoleToast } from './display.js';
import { refreshSessions, refreshPending } from './sessions.js';

// SnowLuma 上游健康：控制台是唯一的可视化出口（桥接侧只有日志）。
// 旧版桥接的 /api/status 没有 snowluma 字段，一律当「未知」处理，不抛错。
function renderSnowlumaHealth(sl) {
  const el = document.getElementById('snowlumaWarn');
  const strong = document.getElementById('metricSnowluma');
  const hint = document.getElementById('metricSnowlumaHint');
  if (!el || !strong || !hint) return;
  if (!sl || typeof sl !== 'object') {
    el.style.display = 'none';
    strong.textContent = '未知';
    strong.className = '';
    hint.textContent = '桥接未上报上游健康（旧版桥接）';
    return;
  }
  const degraded = sl.degraded === true;
  const connected = sl.connected === true;
  const ago = sl.lastPacketAgoMs;
  const receiving = Number.isFinite(ago);
  const goodText = sl.good === true ? 'good=true' : sl.good === false ? 'good=false' : 'good 未知';
  if (degraded) {
    strong.textContent = '已连接 · 未接收';
    strong.className = 'err';
    hint.textContent = '网关连着，但 QQ 侧数据没到';
  } else if (!connected) {
    strong.textContent = '未连接';
    strong.className = 'err';
    hint.textContent = '连不上 QQ 网关，请先启动 SnowLuma';
  } else {
    strong.textContent = '正常 · 接收中';
    strong.className = 'ok';
    hint.textContent = (receiving ? '最近一份上游事件包在 ' + fmtAgoMs(ago) + '前 · ' : '')
      + (sl.good === false ? 'good=false' : sl.good === true ? 'good=true' : 'good 未上报');
  }
  if (!degraded) { el.style.display = 'none'; return; }
  document.getElementById('snowlumaWarnHint').textContent = sl.hint
    || '桥接与 QQ 网关的 WebSocket 连着，但一直收不到 QQ 侧的数据。';
  document.getElementById('snowlumaWarnPkt').textContent = (receiving ? fmtAgoMs(ago) + '前' : '从未收到')
    + (sl.lastPacketKind ? '（' + sl.lastPacketKind + '）' : '');
  document.getElementById('snowlumaWarnGood').textContent = goodText;
  el.style.display = '';
}

// 队列监控：只读 /api/status 已带回的 queueMetrics，不新增请求。
// 字段缺失（旧版桥接）或空样本（samples=0）时给明确占位，不抛错、不伪造 0。
const QUEUE_MONITOR_ROWS = [
  { key: 'message-prompt', prefix: 'queuePrompt' },
  { key: 'message-send', prefix: 'queueSend' },
];

function setQueueText(id, text) {
  const el = document.getElementById(id);
  if (el && el.textContent !== text) el.textContent = text;
}

function queueCount(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function formatQueueMs(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return '暂无';
  if (value < 1000) return Math.round(value) + ' ms';
  return (value / 1000).toFixed(2) + ' s';
}

function renderQueueMetrics(status, options = {}) {
  const stale = options.stale === true;
  const staleEl = document.getElementById('queueStale');
  if (staleEl) staleEl.hidden = !stale;
  const hint = document.getElementById('queueMetricsHint');
  const metrics = status && typeof status === 'object' ? status.queueMetrics : null;
  const queues = metrics && typeof metrics === 'object' && metrics.queues
    && typeof metrics.queues === 'object' && !Array.isArray(metrics.queues) ? metrics.queues : null;
  for (const row of QUEUE_MONITOR_ROWS) {
    const raw = queues ? queues[row.key] : null;
    const data = raw && typeof raw === 'object' ? raw : null;
    const backlog = data ? queueCount(data.backlog) : null;
    const running = data ? queueCount(data.running) : null;
    const failed = data ? queueCount(data.failed) : null;
    setQueueText(row.prefix + 'Backlog', backlog === null ? '—' : String(backlog));
    setQueueText(row.prefix + 'Running', running === null ? '—' : String(running));
    setQueueText(row.prefix + 'Failed', failed === null ? '—' : String(failed));
    const failedWrap = document.getElementById(row.prefix + 'FailedWrap');
    if (failedWrap) failedWrap.classList.toggle('queue-err', failed !== null && failed > 0);
    for (const [key, suffix] of [['waitingMs', 'Wait'], ['executionMs', 'Exec']]) {
      const series = data && data[key] && typeof data[key] === 'object' ? data[key] : null;
      const samples = series ? queueCount(series.samples) : null;
      const hasSamples = samples !== null && samples > 0;
      setQueueText(row.prefix + suffix + 'P95', hasSamples ? formatQueueMs(series.p95) : '暂无');
      setQueueText(row.prefix + suffix + 'Samples', !series ? '' : '样本 ' + (samples === null ? 0 : samples));
    }
  }
  if (!hint) return;
  if (stale) {
    hint.textContent = options.hasLast === false
      ? '尚未成功读取运行状态 · 队列指标未知'
      : '状态可能已过期 · 上次同步 ' + stampClock(options.at);
  } else if (!queues) {
    hint.textContent = '旧版桥接未上报队列指标';
  } else {
    hint.textContent = '积压 / 运行 / 失败与 P95 随状态同步更新';
  }
}

function showConnectionAlert(kind, message) {
  const alert = document.getElementById('connectionAlert');
  if (!alert) return;
  alert.className = 'connection-alert ' + (kind === 'err' ? 'err' : 'warn');
  let line = alert.querySelector('.alert-line');
  if (!line) {
    alert.textContent = '';
    line = document.createElement('span');
    line.className = 'alert-line';
    alert.appendChild(line);
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'small retry';
    button.textContent = '立即重试';
    button.onclick = () => {
      button.disabled = true;
      void refreshAllCritical().finally(() => { button.disabled = false; });
    };
    alert.appendChild(button);
  }
  if (line.textContent !== message) line.textContent = message;
  alert.hidden = false;
}

function clearConnectionAlert() {
  const alert = document.getElementById('connectionAlert');
  if (!alert) return;
  alert.hidden = true;
  alert.textContent = '';
}

// 只有成功读到 /api/status 才走这里：总览时间、模式与活动日志都只在成功时更新。
function applyStatus(status) {
  document.querySelectorAll('#modeRow button').forEach(b => (b.classList.toggle('active', b.dataset.mode === status.mode), b.setAttribute('aria-pressed', String(b.dataset.mode === status.mode))));
  document.getElementById('roleText').textContent = status.role || '无';
  document.getElementById('roleModeText').textContent = status.roleMode === 'silent' ? '静默' : '正常';
  const modeLabel = status.mode === 'reserved2' ? '二代仿真模式' : status.mode === 'closed-agent' ? '封闭 Agent' : '聊天模式';
  updateOverview(status, modeLabel);
  renderQueueMetrics(status, { stale: false });
  document.getElementById('activity').textContent = status.activity || '（空）';
  const presetSel = document.getElementById('closedPreset');
  if (presetSel && document.activeElement !== presetSel) presetSel.value = status.closedAgentPreset || '';
}

function markStatusStale(error) {
  const mod = consoleRead.status;
  const connection = document.getElementById('statusText');
  const hasLast = !!mod.last;
  renderQueueMetrics(hasLast ? mod.last : null, { stale: true, hasLast, at: mod.at });
  if (connection) {
    connection.textContent = hasLast ? '状态已过期 · 上次 ' + stampClock(mod.at) : '无法连接桥接服务';
    connection.className = 'status-badge offline';
  }
  if (!hasLast) {
    // 一次都没成功过：这才是「未知」，不要拿它冒充任何结论，也不要伪造 0 或空。
    document.getElementById('metricDsh').textContent = '未知';
    document.getElementById('metricDsh').className = '';
    document.getElementById('metricDshHint').textContent = '尚未成功读取运行状态';
    document.getElementById('metricSnowluma').textContent = '未知';
    document.getElementById('metricSnowluma').className = '';
    document.getElementById('metricSnowlumaHint').textContent = '尚未成功读取上游健康';
    showConnectionAlert('err', '首次读取运行状态失败（' + readErrorText(error) + '）：当前没有可信数据，总览时间与模式保持未更新。');
    return;
  }
  // 有最后成功数据：保留它，只把「新鲜度」标清楚，别把上次结论抹成「连接中断」。
  document.getElementById('metricDsh').textContent = mod.last.dshReady ? '已连接' : '未连接';
  document.getElementById('metricDsh').className = mod.last.dshReady ? 'ok' : 'err';
  document.getElementById('metricDshHint').textContent = '状态可能已过期 · 上次同步 ' + stampClock(mod.at);
  renderSnowlumaHealth(mod.last.snowluma);
  document.getElementById('metricSnowlumaHint').textContent = '当前显示 ' + stampClock(mod.at) + ' 的最后成功数据';
  showConnectionAlert('warn', '运行状态更新失败（' + readErrorText(error) + '）：下面是 ' + stampClock(mod.at) + ' 的最后成功数据，总览时间与模式未更新。');
}

async function refresh() {
  const mod = consoleRead.status;
  const result = await consoleReadShared(mod, '/api/status');
  // 只有比「当前已应用的那次请求」更晚发起的请求才有权覆盖，防止旧返回盖掉新数据。
  if (result.startedAt < (mod.appliedFrom || 0)) return { ok: result.ok, ignored: true, error: result.error };
  if (!result.ok) {
    mod.error = result.error;
    markStatusStale(result.error);
    return { ok: false, error: result.error };
  }
  const status = result.data;
  if (!status || typeof status.mode !== 'string') {
    const error = new Error('状态响应缺少 mode 字段');
    mod.error = error;
    markStatusStale(error);
    return { ok: false, error };
  }
  mod.appliedFrom = result.startedAt;
  mod.last = status;
  mod.at = Date.now();
  mod.error = null;
  applyStatus(status);
  clearConnectionAlert();
  return { ok: true };
}

async function refreshPresets() {
  try {
    const r = await api('/api/presets');
    const sel = document.getElementById('closedPreset');
    sel.innerHTML = '';
    // 空值 = 使用 DSH 自己声明的默认 preset（closed-agent 的推荐选择）
    const defOpt = document.createElement('option');
    defOpt.value = '';
    defOpt.textContent = '（DSH 默认 preset）';
    sel.appendChild(defOpt);
    for (const p of r.presets) {
      const opt = document.createElement('option');
      opt.value = p.id;
      opt.textContent = p.id + (p.trust === 'user' ? '（用户）' : '');
      sel.appendChild(opt);
    }
    refresh();
  } catch {}
}

async function saveMode(mode) {
  // 不再硬编码 'router-standard'（DSH 0.1.5 已无此 preset）；
  // 留空表示让桥接使用 DSH 自己声明的默认 preset。
  const preset = document.getElementById('closedPreset').value || '';
  const r = await api('/api/mode', 'POST', { mode, closedAgentPreset: preset });
  if (r.ok) {
    refresh();
    // 桥接会把模式写穿到 DSH 设置；写穿失败时本地值会在下一次 5 秒轮询被覆盖回滚。
    // 不提示的话用户只会看到「刚切过去又自己变回来了」，无从判断原因。
    if (r.dshSynced === false) {
      alert('模式已写入本地，但未能同步到 DSH 设置（DSH 未运行？）——\n下一次轮询（约 5 秒）会把模式改回去。请检查 DSH 与桥接日志。');
    }
  } else {
    alert(r.error || '切换失败');
  }
  return r;
}

document.querySelectorAll('#modeRow button').forEach(b => b.addEventListener('click', async () => {
  if (b.disabled) return;
  await saveMode(b.dataset.mode);
}));
document.getElementById('closedPreset').addEventListener('change', async () => {
  // 切换预设立即保存（若当前是 closed-agent 则即时生效，否则供下次切换使用）
  const active = document.querySelector('#modeRow button.active');
  const mode = active ? active.dataset.mode : 'chat';
  await saveMode(mode);
});

document.getElementById('silentOn').addEventListener('click', async () => { await api('/api/role-mode', 'POST', { mode: 'silent' }); refresh(); });
document.getElementById('silentOff').addEventListener('click', async () => { await api('/api/role-mode', 'POST', { mode: 'active' }); refresh(); });

// ── 启动时间徽章 ────────────────────────────────────────────────────────────
// 控制台一打开就能看到桥接是什么时候被拉起来的、已经跑了多久、启动到就绪花了多少。
// 数据来自 /api/status 的 boot 字段（后端 PROCESS_STARTED_AT / dshReadyAt）。
let bootState = null;
function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  const total = Math.floor(ms / 1000);
  const d = Math.floor(total / 86400);
  const h = Math.floor((total % 86400) / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (d > 0) return d + ' 天 ' + h + ' 时';
  if (h > 0) return h + ' 时 ' + m + ' 分';
  if (m > 0) return m + ' 分 ' + s + ' 秒';
  return s + ' 秒';
}
function formatClock(ts) {
  if (!ts) return '—';
  try {
    return new Date(Number(ts)).toLocaleTimeString('zh-CN', { hour12: false });
  } catch { return '—'; }
}

function renderBootBadge() {
  const el = document.getElementById('bootBadge');
  if (!el) return;
  if (!bootState || !bootState.startedAt) {
    el.textContent = '拉起中…';
    el.className = 'status-badge boot-badge';
    el.title = '还没拿到桥接的启动时间，正在等它响应';
    return;
  }
  const uptime = Date.now() - Number(bootState.startedAt);
  el.textContent = '已运行 ' + formatDuration(uptime);
  el.className = 'status-badge boot-badge online';
  const tips = [
    '启动于 ' + formatDateTime(bootState.startedAt),
    '已运行 ' + formatDuration(uptime)
  ];
  if (bootState.readyInMs != null) tips.push('启动到就绪 ' + formatDuration(bootState.readyInMs));
  if (bootState.pid) tips.push('PID ' + bootState.pid);
  el.title = tips.join(' · ');
  // 总览卡片的副标题也跟着每秒刷新，别只让顶部徽章跳
  const hintEl = document.getElementById('metricBootHint');
  if (hintEl) {
    const bits = ['已运行 ' + formatDuration(uptime)];
    if (bootState.readyInMs != null) bits.push('就绪耗时 ' + formatDuration(bootState.readyInMs));
    if (bootState.pid) bits.push('PID ' + bootState.pid);
    hintEl.textContent = bits.join(' · ');
  }
}
setInterval(renderBootBadge, 1000);
function updateOverview(status, modeLabel) {
  bootState = status && status.boot ? status.boot : null;
  renderBootBadge();
  const connection = document.getElementById('statusText');
  connection.textContent = status.dshReady ? 'DSH 已连接' : 'DSH 未连接';
  connection.className = 'status-badge ' + (status.dshReady ? 'online' : 'offline');
  document.getElementById('metricDsh').textContent = status.dshReady ? '已连接' : '未连接';
  document.getElementById('metricDsh').className = status.dshReady ? 'ok' : 'err';
  document.getElementById('metricDshHint').textContent = status.dshReady ? '桥接状态已同步' : '请检查 DSH 是否运行';
  const bootEl = document.getElementById('metricBoot');
  const bootHint = document.getElementById('metricBootHint');
  if (bootEl) {
    if (bootState && bootState.startedAt) {
      bootEl.textContent = formatClock(bootState.startedAt);
      bootEl.className = 'ok';
      const bits = ['已运行 ' + formatDuration(Date.now() - Number(bootState.startedAt))];
      if (bootState.readyInMs != null) bits.push('就绪耗时 ' + formatDuration(bootState.readyInMs));
      if (bootState.pid) bits.push('PID ' + bootState.pid);
      bootHint.textContent = bits.join(' · ');
    } else {
      bootEl.textContent = '拉起中…';
      bootEl.className = '';
      bootHint.textContent = '还没拿到启动时间';
    }
  }
  renderSnowlumaHealth(status.snowluma);
  document.getElementById('metricMode').textContent = modeLabel.replace('模式', '');
  document.getElementById('metricRole').textContent = '角色 · ' + (status.role || '默认人格');
  document.getElementById('accessSummary').textContent = '管理员 ' + (status.ownerQQ || '未设置') + ' · ' + (status.allowGroups || []).length + ' 个白名单群 · ' + (status.allowPrivate || []).length + ' 位白名单好友';
  document.getElementById('lastUpdated').textContent = '状态同步于 ' + new Date().toLocaleTimeString('zh-CN', { hour12: false });
  document.getElementById('connectionAlert').hidden = true;
  const silent = status.roleMode === 'silent';
  for (const [id, active] of [['silentOn', silent], ['silentOff', !silent]]) {
    const button = document.getElementById(id);
    button.classList.toggle('active', active);
    button.setAttribute('aria-pressed', String(active));
  }
}

// 手动刷新：按这三项的真实结果提示「全成功 / 部分失败 / 全失败」，不再一律说已刷新。
async function refreshAllCritical() {
  const tasks = [
    ['运行状态', () => refresh()],
    ['会话映射', () => refreshSessions()],
    ['待处理请求', () => refreshPending()],
  ];
  const settled = await Promise.allSettled(tasks.map(([, run]) => run()));
  const failed = [];
  settled.forEach((result, index) => {
    if (result.status === 'rejected') failed.push(tasks[index][0] + '（' + readErrorText(result.reason) + '）');
    else if (result.value && result.value.ok === false) failed.push(tasks[index][0] + '（' + readErrorText(result.value.error) + '）');
  });
  if (!failed.length) showConsoleToast('已刷新运行状态、会话映射与待处理请求');
  else if (failed.length === tasks.length) showConsoleToast('全部刷新失败：' + failed.join('；'));
  else showConsoleToast('部分刷新失败：' + failed.join('；') + '（其余已更新）');
  return failed;
}
document.getElementById('refreshConsole').addEventListener('click', async function () {
  this.disabled = true;
  try { await refreshAllCritical(); } finally { this.disabled = false; }
});

export { refresh, refreshPresets };
