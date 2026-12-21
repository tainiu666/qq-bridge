// 后端的 computeServiceHealth 同时提供四项状态与整页结论。
const healthLabels = {
  guard:['守护','正常','异常'],
  supervisor:['DSH 守护','正常','异常'],
  bridge: ['桥接', '可达', '无响应'],
  dsh: ['DSH', '就绪', '未就绪'],
  snowluma: ['SnowLuma', '已连接', '未连接'],
  account: ['账号', '在线', '离线']
};

function showSummary(health) {
  const tone = health?.tone || 'warn';
  const symbol = { ok: 'check', warn: 'help', bad: 'error', unknown:'pause' }[tone];
  $('#summary').dataset.tone = tone;
  $('#dotOverall').textContent = symbol;
  const title = $('#txtOverall');
  const text = health?.text || '状态更新失败';
  if (title.textContent !== text) title.textContent = text;
  const line = health?.overall==='stopped'?esc(health.detail):health ? health.items.map(({ id, state }) => {
    const [name, good, bad] = healthLabels[id] || ['服务','正常','异常'];
    const value = state === 'ok' ? good : state === 'bad' ? bad : '未知';
    return `<span class="signal ${state}"><i></i>${name}${/[a-z]$/i.test(name) ? ' ' : ''}${value}</span>`;
  }).join('') : '等待恢复，读数以更新时间为准';
  setHtml('#healthLine', line);
}

// 只保留这个页面实际收到的最近 48 次连续读数。缺失时断开曲线。
const historyByMetric = new Map();
function graph(canvas) {
  const data = historyByMetric.get(canvas);
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  if (!w || !h || !data) return;
  const scale = window.devicePixelRatio || 1;
  canvas.width = Math.round(w * scale);
  canvas.height = Math.round(h * scale);
  const ctx = canvas.getContext('2d');
  if (!ctx || data.length < 2) return;
  ctx.scale(scale, scale);
  const color = getComputedStyle(canvas).color;
  const max = Math.max(...data);
  const min = Math.min(...data);
  const spread = Math.max(max - min, max * 0.03, 1);
  const y = val => h / 2 - (val - (min + max) / 2) * (h - 10) / spread;
  const end = w - 4;
  const line = new Path2D();
  const step = end / (data.length - 1);
  line.moveTo(0, y(data[0]));
  for (let i = 1; i < data.length; i++) {
    const half = (i - 0.5) * step;
    line.bezierCurveTo(half, y(data[i - 1]), half, y(data[i]), i * step, y(data[i]));
  }
  ctx.strokeStyle = color;
  ctx.lineWidth = 2;
  ctx.stroke(line);
  line.lineTo(end, h);
  line.lineTo(0, h);
  const fill = ctx.createLinearGradient(0, 0, 0, h);
  fill.addColorStop(0, color);
  ctx.globalAlpha = 0.22;
  ctx.fillStyle = color;
  fill.addColorStop(1, ctx.fillStyle.startsWith('#') ? ctx.fillStyle + '00' : 'transparent');
  ctx.fillStyle = fill;
  ctx.fill(line);
  ctx.globalAlpha = 1;
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.arc(end, y(data.at(-1)), 3, 0, Math.PI * 2);
  ctx.fill();
}
const graphSize = new ResizeObserver(entries => entries.forEach(entry => graph(entry.target)));
document.querySelectorAll('.metric canvas').forEach(canvas => graphSize.observe(canvas));

function metric(selector, value, unit, note, percent, tone = '') {
  const box = $(selector);
  const known = Number.isFinite(value);
  box.dataset.tone = tone;
  box.querySelector('strong').textContent = known ? value : '—';
  box.querySelector('.metric-row span').textContent = known ? unit : '暂无数据';
  if (note) box.querySelector('.metric-note').textContent = note;
  const meter = box.querySelector('.meter');
  if (meter) {
    meter.firstElementChild.style.width = Math.max(0, Math.min(100, percent || 0)) + '%';
    meter.title = known ? percent.toFixed(1) + '%' : '';
  }
  const canvas = box.querySelector('canvas');
  const data = historyByMetric.get(canvas) || [];
  if (!known || canvas.dataset.unit !== unit) data.length = 0;
  if (known) data.push(value);
  if (data.length > 48) data.shift();
  canvas.dataset.unit = unit;
  historyByMetric.set(canvas, data);
  canvas.title = data.length > 1 ? `近 ${data.length} 次采样，范围 ${Math.min(...data)} – ${Math.max(...data)}` : '';
  graph(canvas);
}

function renderMetrics(s) {
  const { usedMB, totalMB, util } = s.gpu || {};
  const usage = memoryUsage(s.gpu);
  const memory = usage == null ? null : usedMB;
  metric('#vram', memory, `/ ${totalMB} MiB`, '', usage, memoryTone(usage));
  metric('#gpu', util, '%', '', util, Number.isFinite(util) ? (util > 92 ? 'warn' : 'ok') : 'unknown');
  const proc = s.procs || {};
  metric('#processes', proc.qq, '个', `桥接 ${proc.bridge ?? '—'}　守护 ${proc.guard ?? '—'}　网关 ${proc.snowluma ?? '—'}`);
  const disk = s.selfcheck?.find(c => c?.id === 'disk' || /磁盘/.test(c?.label));
  const space = /剩余\s*(\d+(?:\.\d+)?)\s*(TB|GB|MB)/i.exec(disk?.detail || '');
  const status = { ok: '空间充足', bad: '空间不足', unknown: '状态未知' }[checkStateOf(disk)];
  metric('#disk', space ? Number(space[1]) : null, space?.[2].toUpperCase(),
    space ? '磁盘自检 · ' + status : '自检未上报', null, disk?.ok === false ? 'warn' : '');
}

function memoryUsage(gpu) {
  if (!Number.isFinite(gpu?.usedMB) || !(gpu.totalMB > 0)) return null;
  return gpu.usedMB / gpu.totalMB * 100;
}
function memoryTone(percent) {
  if (percent == null) return 'unknown';
  if (percent > 92) return 'bad';
  return percent > 80 ? 'warn' : 'ok';
}

// 固定的分组和原生 details 只创建一次。轮询逐项更新文本，保留焦点和展开状态。
const serviceGroups = [
  { name: '账号与链路', icon: 'hub', color: 'blue', entries: [
    ['qq', 'QQ 客户端'], ['snowluma', 'SnowLuma 网关'], ['fish', '小肥鱼账号链路'], ['bridge', '桥接服务']
  ] },
  { name: '音画能力', icon: 'auto_awesome', color: 'violet', entries: [
    ['api', '语音克隆'], ['sing', '唱歌引擎'], ['comfyui', '画图引擎'], ['heartbeat', '网关心跳']
  ] },
  { name: '守护与资源', icon: 'verified_user', color: 'teal', entries: [
    ['reap', '空闲回收'], ['memory', '显存'], ['guard', '看门狗'], ['hider', '隐藏控制台窗口']
  ] }
];
const serviceRows = new Map();
function syncServices() {
  const expanded = [...serviceRows.values()].every(row => row.open);
  $('#toggleServices span').textContent = expanded ? '收起明细' : '展开明细';
  $('#toggleServices').setAttribute('aria-expanded', String(expanded));
}
function initServices() {
  const saved = getPreference('services').split(',');
  const host = $('#cardsFull');
  host.innerHTML = serviceGroups.map(group => `
    <article class="panel group ${group.color}">
      <h3><i class="ico" aria-hidden="true">${group.icon}</i>${group.name}</h3>
      ${group.entries.map(([id, name]) => `
        <details data-service="${id}">
          <summary>${name}<span class="reading"></span><i class="ico chevron" aria-hidden="true">expand_more</i></summary>
          <div class="row-info"><p></p><small></small></div>
        </details>`).join('')}
    </article>`).join('');
  for (const row of host.querySelectorAll('details')) {
    serviceRows.set(row.dataset.service, row);
    row.open = saved.includes(row.dataset.service);
  }
  host.addEventListener('toggle', () => {
    syncServices();
    const open = [...host.querySelectorAll('details[open]')].map(row => row.dataset.service);
    savePreference('services', open.join(','));
  }, true);
  host.setAttribute('aria-busy', 'false');
  const button = $('#toggleServices');
  button.disabled = false;
  button.onclick = () => {
    const open = button.getAttribute('aria-expanded') !== 'true';
    for (const row of serviceRows.values()) row.open = open;
    syncServices();
  };
  syncServices();
}

function renderServices(s, keys) {
  if (!serviceRows.size) initServices();
  const proc = s.procs || {};
  const voicePort = s.voice?.port ?? 15080;
  const port = number => s.ports?.find(p => p.port === number)?.open;
  const open = port(voicePort);
  const drawing = port(8188);
  const sing = s.selfcheck?.find(c => c?.id === 'svc');
  const { snowluma: sl, port: bridgePort, mode, error } = s.bridge || {};
  const account = { ok: '账号在线', bad: '账号离线', unknown: '账号状态未知' }[keys.account];
  const dsh = { ok: 'DSH 已就绪', bad: 'DSH 未就绪', unknown: 'DSH 状态未知' }[keys.dsh];
  const labels = { qq: 'QQ 客户端', snowluma: 'SnowLuma WebUI', fish: '小肥鱼 HTTP',
    bridge: '桥接 HTTP', api: '语音克隆 GSV', comfyui: 'ComfyUI 画图', guard: '看门狗', hider: '藏黑框' };
  const report = currentReport(s.restart);
  function update(id, value, tone, info) {
    const row = serviceRows.get(id);
    const started = s.procStart?.[id]?.startedAt;
    const recent = labels[id] && report?.services?.find(item => item.label === labels[id]);
    const detail = [];
    if (started) detail.push('启动于 ' + fmtClock(started));
    if (Number.isFinite(recent?.readyInMs)) detail.push('上次重启耗时 ' + fmtSpeed(recent.readyInMs));
    const reading = row.querySelector('.reading');
    reading.dataset.tone = tone;
    if (reading.textContent !== value) reading.textContent = value;
    const meta = row.querySelector('p');
    if (meta.textContent !== info) meta.textContent = info;
    const time = row.querySelector('small');
    if (time.textContent !== detail.join(' · ')) time.textContent = detail.join(' · ');
  }
  const count = (n, unit) => Number.isFinite(n) ? n + unit : '未知';
  update('qq', count(proc.qq, ' 个进程'), proc.qq ? 'ok' : proc.qq === 0 ? 'bad' : 'unknown', 'QQ 客户端进程 · ' + account);
  const gateway = { ok: '已连接', bad: '未连接', unknown: '未知' }[keys.snowluma];
  const snowState = keys.snowluma === 'ok' ? keys.account : keys.snowluma;
  update('snowluma', gateway, snowState, account + ' · 宿主端口 5099');
  const endpoints = [port(3000), port(3001)];
  const fish = endpoints.every(Boolean) ? 'ok' : endpoints.includes(false) ? 'bad' : 'unknown';
  update('fish', { ok: 'HTTP + WS', bad: '端口缺失', unknown: '端口未知' }[fish],
    fish === 'ok' ? keys.account : fish, 'HTTP 3000 / WS 3001 · ' + account);
  const bridge = { ok: 'HTTP 可达', bad: '无响应', unknown: '未知' }[keys.bridge];
  update('bridge', bridge, keys.bridge === 'ok' ? keys.dsh : keys.bridge,
    [bridgePort, dsh, Date.now()-s.desktop?.at<45000 && s.desktop.status!=='ready' && s.desktop.detail, mode && '模式 ' + mode, error].filter(Boolean).join(' · '));
  function optional(id, online, label, info) {
    if (online == null) return update(id, '未知', 'unknown', info);
    update(id, online ? label : '按需待命', online ? 'ok' : 'idle', info);
  }
  optional('api', open, '端口就绪', 'GPT-SoVITS · ' + voicePort + (open ? '' : ' · 首次合成约 6–17 秒'));
  const singing = sing?.standby ? 'idle' : checkStateOf(sing);
  update('sing', { idle: '未启用', ok: '已就绪', bad: '缺少依赖', unknown: '未知' }[singing],
    singing === 'bad' ? 'warn' : singing, sing?.detail || '暂未收到 seed-vc 自检结果');
  optional('comfyui', drawing, '在线', 'ComfyUI · 8188 · 按需启动');
  const heartbeat = sl?.lastPacketAgoMs;
  update('heartbeat', Number.isFinite(heartbeat) ? Math.round(heartbeat / 1000) + ' 秒前' : '未知',
    sl?.connected && !sl.silent && Number.isFinite(heartbeat) ? 'ok' : 'unknown', sl?.lastPacketKind || '暂未收到数据包');
  const reap = proc.bridge || proc.guard;
  const inactive = proc.bridge === 0 && proc.guard === 0;
  update('reap', proc.bridge ? '桥接内置' : proc.guard ? '守护接管' : inactive ? '未运行' : '未知',
    reap ? 'ok' : 'warn',
    (reap ? '语音服务空闲 ' + (s.voice?.idleMinutes ?? 2) + ' 分钟后回收' : '暂未检测到桥接或守护进程') +
    (proc.idle ? ' · 旧版 gsv-idle 进程 ' + proc.idle + ' 个' : ''));
  const percent = memoryUsage(s.gpu);
  const memoryInfo = [
    Number.isFinite(s.gpu?.util) ? 'GPU 占用 ' + s.gpu.util + '%' : 'GPU 占用未知',
    drawing && 'ComfyUI 在运行', open && 'TTS 在运行'
  ];
  update('memory', percent == null ? '未知' : Math.round(percent) + '% 已用',
    memoryTone(percent), memoryInfo.filter(Boolean).join(' · '));
  update('guard', count(proc.guard, ' 个'), proc.guard ? 'ok' : 'warn', '桥接意外退出后自动拉起');
  update('hider', count(proc.hider, ' 个'), proc.hider ? 'ok' : 'warn', '负责隐藏 SnowLuma 控制台窗口');
}

// ── 运维系统 V2：DSH 守护与操作进度 ──────────────────────────────
let lastRenderedState = null;
let pendingOperation = null;

function fmtWhen(v) {
  if (!Number.isFinite(v) || v <= 0) return '—';
  try { return new Date(v).toLocaleString('zh-CN', { hour12: false }); } catch { return '—'; }
}

function fmtCountdown(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '即将重试';
  const total = Math.ceil(ms / 1000);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return m > 0 ? m + ' 分 ' + s + ' 秒后重试' : s + ' 秒后重试';
}

function dshView(desktop, now) {
  const d = desktop && typeof desktop === 'object' ? desktop : null;
  const src = d || {};
  const raw = String(src.status || '').toLowerCase();
  const labels = {
    waiting:'等待接口',backoff:'退避等待',orphan:'残留辅助进程',stale:'守护未更新',ready: '运行中', running: '运行中', ok: '运行中', healthy: '运行中',
    starting: '启动中', restarting: '重启中', stopping: '停止中',
    stopped: '已停止', offline: '已停止', exited: '已停止',
    error: '异常', failed: '异常', crashed: '异常', paused: '已暂停'
  };
  const tones = {
    waiting:'warn',backoff:'warn',orphan:'bad',stale:'warn',ready: 'ok', running: 'ok', ok: 'ok', healthy: 'ok',
    error: 'bad', failed: 'bad', crashed: 'bad',
    starting: 'warn', restarting: 'warn', stopping: 'warn', paused: 'warn'
  };
  const paused = src.paused === true;
  const known = Object.hasOwn(labels, raw);
  const pid = Number.isFinite(src.pid) && src.pid > 0 ? String(src.pid) : '—';
  const port = Number.isFinite(src.port) && src.port > 0 ? String(src.port) : '—';
  const nextRetryAt = Number(src.nextRetryAt);
  const busy = src.busy === 0 ? '空闲' : (Number.isFinite(src.busy) ? src.busy + ' 个任务占用' : '—');
  return {
    tone: paused ? 'warn' : (tones[raw] || 'idle'),
    label: paused ? '已暂停' : (known ? labels[raw] : (raw ? raw : '未知')),
    detail: src.detail ? String(src.detail) : (d ? '暂无补充说明' : '暂未收到 DSH 守护状态'),
    pid: pid,
    port: port,
    endpoint: port !== '—' ? 'http://127.0.0.1:' + port : '—',
    guard: paused ? '已暂停' : raw==='stale'||!raw?'未确认':'自动守护中',
    lastStart: fmtWhen(Number(src.lastStartAt)),
    lastError: src.lastError ? String(src.lastError) : '无',
    lastErrorTone: src.lastError ? 'bad' : '',
    recoveries: Number.isFinite(src.recoveries) ? String(src.recoveries) : '—',
    attempts: Number.isFinite(src.attempts) ? String(src.attempts) : '—',
    countdown: paused ? '已暂停' : (Number.isFinite(nextRetryAt) && nextRetryAt > 0 ? fmtCountdown(nextRetryAt - now) : '—'),
    busy: busy,
    at: fmtClock(Number(src.at))
  };
}

const operationLabels = {
  start: '启动全部', stop: '关闭全部', restart: '安全重启', restartFull: '完整重启',
  dshStart: '启动 DSH', dshRestart: '重启 DSH', dshPause: '暂停 DSH 守护', dshResume: '恢复 DSH 守护'
};
const operationPhases = {
  pausing:'等待暂停', init: '准备', baseline: '记录基线', queued: '排队中', preparing: '准备中',
  starting: '正在启动', stopping: '正在停止', restarting: '正在重启',
  releasing: '等待端口释放', launching: '正在拉起', verifying: '正在校验',
  waiting: '等待就绪', running: '执行中', cancelling: '正在取消',
  cancelled: '已取消', done: '已完成'
};
function operationTimeout(action) {
  return action === 'restart' || action === 'restartFull' ? 300000 : 120000;
}
function operationActionLabel(action) {
  return operationLabels[action] || action || '操作';
}
function operationPhaseLabel(phase) {
  return operationPhases[phase] || phase || '—';
}
function operationMatches(op, pending) {
  if (!pending) return Boolean(op);
  if (!op || typeof op !== 'object') return false;
  if (pending.attempt && op.attempt && String(op.attempt) === String(pending.attempt)) return true;
  if (!pending.attempt || !op.attempt) {
    return String(op.action || '') === String(pending.action || '') &&
      Number(op.startedAt || 0) >= Number(pending.since || 0) - 1000;
  }
  return false;
}
function operationWaitState(op, pending, now) {
  const timeoutMs = operationTimeout(pending && pending.action);
  if (!pending) return { matched: Boolean(op), waiting: false, pending: false, timedOut: false, timeoutMs: timeoutMs, elapsed: 0 };
  if (operationMatches(op, pending)) return { matched: true, waiting: false, pending: false, timedOut: false, timeoutMs: timeoutMs, elapsed: 0 };
  const elapsed = Math.max(0, Number(now || 0) - Number(pending.since || 0));
  const timedOut = elapsed > timeoutMs;
  return { matched: false, waiting: !timedOut, pending: true, timedOut: timedOut, timeoutMs: timeoutMs, elapsed: elapsed };
}
function operationView(op, pending, now) {
  const src = op && typeof op === 'object' ? op : null;
  const wait = operationWaitState(src, pending, now);
  if (!src && !pending) return { visible: false, waiting: false, timedOut: false, matched: false };
  if (!wait.matched) {
    const action = pending ? pending.action : '';
    return {
      visible: true, waiting: !wait.timedOut, timedOut: wait.timedOut, matched: false, running: true,
      tone: wait.timedOut ? 'bad' : 'active',
      actionLabel: operationActionLabel(action),
      phaseLabel: wait.timedOut ? '等待超时' : '等待本次操作报告…',
      resultLabel: wait.timedOut ? '等待超时' : '等待报告',
      detail: wait.timedOut ? '等待超时，请点击重新同步获取最新状态。' : '操作已提交，等待服务端回报实际进度…',
      meta: '本次请求' + (pending && pending.attempt ? ' ' + pending.attempt : '') + ' · 已等待 ' + fmtDur(wait.elapsed),
      progress: 20, resync: wait.timedOut, attempt: pending && pending.attempt ? pending.attempt : ''
    };
  }
  const actionLabel = operationActionLabel(src.action);
  const running = src.running === true;
  const result = ['ok', 'failed', 'degraded'].includes(src.result) ? src.result : '';
  const resultLabel = running ? '进行中' : result === 'ok' ? '成功' : result === 'failed' ? '失败' : result === 'degraded' ? '部分降级' : '结果未知';
  const tone = running ? 'active' : result === 'ok' ? 'ok' : result === 'failed' ? 'bad' : result === 'degraded' ? 'warn' : 'idle';
  const started = Number(src.startedAt);
  const finished = Number(src.finishedAt);
  const hasStart = Number.isFinite(started) && started > 0;
  const hasFinish = Number.isFinite(finished) && finished > 0;
  const elapsed = hasStart ? Math.max(0, (hasFinish ? finished : now) - started) : null;
  const stale = running && elapsed != null && elapsed > wait.timeoutMs;
  const phaseOrder = ['queued', 'preparing', 'starting', 'stopping', 'restarting', 'releasing', 'launching', 'verifying', 'waiting', 'running'];
  const phaseIndex = phaseOrder.indexOf(String(src.phase || ''));
  const progress = running ? (phaseIndex >= 0 ? 30 + Math.min(60, phaseIndex * 7) : 50) : 100;
  const meta = [
    src.attempt ? '编号 ' + src.attempt : '',
    hasStart ? '开始 ' + fmtClock(started) : '',
    hasFinish ? '结束 ' + fmtClock(finished) : '',
    elapsed != null ? '耗时 ' + fmtDur(elapsed) : ''
  ].filter(Boolean).join(' · ');
  return {
    visible: true, waiting: false, timedOut: stale, matched: true, running: running,
    tone: stale ? 'bad' : tone, actionLabel: actionLabel,
    phaseLabel: stale ? '执行超时' : operationPhaseLabel(src.phase),
    resultLabel: stale ? '超时' : resultLabel,
    detail: src.detail ? String(src.detail) : (running ? '操作执行中…' : (result === 'ok' ? '操作已完成' : result === 'failed' ? '操作失败' : result === 'degraded' ? '操作部分降级' : '暂无详情')),
    meta: meta, progress: progress, resync: stale, attempt: src.attempt ? String(src.attempt) : ''
  };
}

function renderDsh(s) {
  const panel = $('#dshPanel');
  if (!panel) return;
  const desktop = s && s.desktop && typeof s.desktop === 'object' ? s.desktop : null;
  const v = dshView(desktop, Date.now());
  const status = $('#dshStatus');
  status.textContent = v.label;
  status.dataset.tone = v.tone;
  $('#dshDetail').textContent = v.detail;
  $('#dshPid').textContent = v.pid;
  $('#dshEndpoint').textContent = s.bridge?.dshReady===true?'已连接':s.bridge?.dshReady===false?'未连接':'未知';
  $('#dshEndpoint').title=v.endpoint;
  $('#dshPort').textContent = v.port;
  $('#dshGuard').textContent = v.guard;
  $('#dshLastStart').textContent = v.lastStart;
  const err = $('#dshLastError');
  err.textContent = v.lastError;
  err.dataset.tone = v.lastErrorTone;
  $('#dshRecoveries').textContent = v.recoveries;
  $('#dshCountdown').textContent = v.countdown;
  $('#dshBusy').textContent = v.busy;
  $('#dshAttempts').textContent = v.attempts;
}

function renderOperation(op) {
  const panel = $('#operationPanel');
  if (!panel) return;
  const v = operationView(op, pendingOperation, Date.now());
  panel.hidden = !v.visible;
  if (!v.visible) return;
  setHtml('#opPill', statusTag(v.resultLabel, v.tone));
  $('#opTitle').textContent = '操作进度 · ' + v.actionLabel + (v.waiting ? ' · 等待报告' : '');
  $('#opDetail').textContent = v.detail;
  $('#opMeta').textContent = v.meta;
  const bar = $('#opBar');
  bar.style.width = v.progress + '%';
  bar.dataset.tone = v.tone;
  panel.dataset.tone = v.tone;
  const resync = $('#opResync');
  if (resync) resync.hidden = !v.resync;
  if (pendingOperation && v.matched && !v.running) {
    pendingOperation = null;
    savePendingOperation();
  }
}

function render(s) {
  if (!s.at || !s.bridge) throw new Error('缺少控制台状态数据');
  lastRenderedState = s;
  const health = computeServiceHealth(s);
  renderDsh(s);
  renderOperation(s.operation);
  renderServices(s, health.keys);
  renderMetrics(s);
  renderChecks(s.selfcheck);
  renderPorts(s);
  renderRestart(s.restart);
  showSummary(health);
  $('#stamp').textContent = fmtClock(s.at);
  const boot = s.console;
  $('#bootLine').textContent = boot?.startedAt ? [
    '控制台启动于 ' + fmtClock(boot.startedAt), '已运行 ' + fmtDur(boot.uptimeMs ?? Date.now() - boot.startedAt),
    Number.isFinite(boot.readyInMs) && '启动耗时 ' + fmtSpeed(boot.readyInMs), boot.pid && 'PID ' + boot.pid
  ].filter(Boolean).join('  ·  ') : '';
  $('#host').textContent = location.host;
  $('#lastStart').textContent = s.startLogMtime ? '最近启动于 ' + fmtClock(s.startLogMtime) : '';
}
