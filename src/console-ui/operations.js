import { api, apiRead, readConsoleToken, consoleRead, readErrorText } from './api.js';
import { esc } from './display.js';
import { refresh } from './overview.js';
import { refreshSessions } from './sessions.js';

document.getElementById('tsSend').addEventListener('click', async () => {
  const r = await api('/api/test-send', 'POST', {
    kind: document.getElementById('tsKind').value,
    id: document.getElementById('tsId').value.trim(),
    message: document.getElementById('tsMsg').value
  });
  document.getElementById('tsMsg2').textContent = r.ok ? ('✅ 已发送 message_id=' + r.message_id) : ('❌ ' + (r.error || '失败'));
  document.getElementById('tsMsg2').className = r.ok ? 'meta ok' : 'meta err';
});
// 桥接一重启，这条连接就会断几秒；而旧进程在收尾阶段照样回 200 / 401。
// 所以「HTTP 通了」不能当恢复：只有 boot.pid 或 boot.startedAt 变了，才算真的换了进程。
function readBootSnapshot(status) {
  const boot = status && status.boot && typeof status.boot === 'object' ? status.boot : null;
  if (!boot) return null;
  const startedAt = Number(boot.startedAt);
  // 缺字段保留 null：不能用 0 冒充，否则「单边缺失」会被当成同一时刻。
  return { pid: boot.pid == null ? null : boot.pid, startedAt: Number.isFinite(startedAt) ? startedAt : null };
}
// 只有「双方都有同一个字段」且值不同，才算换了进程；单边字段缺失不是证据
// （旧/新进程返回的 boot 字段可能不全），因此绝不能据此判定「重启完成」。
function bootChanged(oldBoot, newBoot) {
  if (!oldBoot || !newBoot) return false;
  for (const field of ['pid', 'startedAt']) {
    const before = oldBoot[field];
    const after = newBoot[field];
    if (before == null || after == null) continue;
    if (before !== after) return true;
  }
  return false;
}
function sameBootSnapshot(a, b) { return !bootChanged(a, b); }
// 原探活函数名保留：静态套件按 probeBridgeUp / res.status === 401 / 桥接已恢复 检查。
// 401 只代表「需重新验证」，绝不算就绪；只有新 boot + DSH + QQ 都就绪才写「桥接已恢复」。
async function probeBridgeUp() {
  const token = readConsoleToken();
  try {
    const res = await fetch('/api/status', { cache: 'no-store', headers: token ? { 'x-console-token': token } : {} });
    if (res.status === 401) return { ok: false, unauthorized: true, status: null, message: '需重新验证：控制台令牌无效或已过期' };
    if (!res.ok) return { ok: false, unauthorized: false, status: null, message: '桥接未响应（HTTP ' + res.status + '）' };
    const data = await res.json();
    return { ok: true, unauthorized: false, status: data && typeof data === 'object' ? data : null };
  } catch {
    return { ok: false, unauthorized: false, status: null, message: '桥接未响应' };
  }
}
async function fetchConsoleStatus() { return (await probeBridgeUp()).status; }
function resetRestartHealth() {
  const box = document.getElementById('restartHealth');
  if (!box) return;
  box.hidden = false;
  box.querySelectorAll('[data-service] [data-state]').forEach(el => { el.className = 'meta'; el.textContent = '未检查'; });
  const summary = box.querySelector('[data-summary]');
  if (summary) { summary.className = 'meta'; summary.textContent = '等待新进程'; }
}
// 三行各自有据：桥接 HTTP=status 成功；DSH=dshReady；QQ=snowluma.connected 且账号在线。
// 任一为假或未知，都不写那句总结论。纯函数便于离线单测「旧进程→新进程→三服务就绪」的判定。
function restartHealthOf(status) {
  const sl = status && status.snowluma && typeof status.snowluma === 'object' ? status.snowluma : null;
  const bridge = !!status;
  // 账号在线标志历史上有两个位置（网关对象内 / 状态根上），任一为 true 即算在线。
  const qqConnected = !!(sl && sl.connected === true);
  const accountOnline = !!((sl && sl.accountOnline === true) || (status && status.accountOnline === true));
  const dsh = bridge && status.dshReady === true;
  const qq = qqConnected && accountOnline;
  return { bridge, dsh, qq, qqConnected, accountOnline, all: bridge && dsh && qq };
}
function renderRestartHealth(status) {
  const box = document.getElementById('restartHealth');
  const empty = { bridge: false, dsh: false, qq: false };
  if (!box) return empty;
  box.hidden = false;
  const set = (service, ok, text) => {
    const row = box.querySelector('[data-service="' + service + '"]');
    const el = row && row.querySelector('[data-state]');
    if (!el) return;
    el.className = 'meta' + (ok === true ? ' ok' : ok === false ? ' err' : '');
    el.textContent = text;
  };
  const health = restartHealthOf(status);
  const bridge = health.bridge;
  set('bridge', bridge ? true : false, bridge ? '已响应' : '未响应');
  set('dsh', bridge ? health.dsh : null, !bridge ? '未知（先等桥接）' : (health.dsh ? '已就绪' : '未就绪'));
  let qqState = null;
  let qqText = '未知（先等桥接）';
  if (bridge && health.qq) { qqState = true; qqText = '已连接'; }
  else if (bridge && health.qqConnected) { qqState = false; qqText = health.accountOnline ? '未连接' : '账号离线'; }
  else if (bridge) { qqState = status.snowluma ? false : null; qqText = status.snowluma ? '未连接' : '未知（无网关数据）'; }
  set('qq', qqState, qqText);
  const summary = box.querySelector('[data-summary]');
  if (summary) {
    summary.className = 'meta' + (health.all ? ' ok' : '');
    summary.textContent = health.all ? '全部恢复' : '未全部恢复：还有服务没就绪';
  }
  return { bridge, dsh: health.dsh, qq: health.qq };
}

async function watchBridgeBack(msg, startedAt, oldBoot, tries = 0) {
  const probe = await probeBridgeUp();
  if (probe.unauthorized) {
    // 401 是「需重新验证」，不是恢复：这里直接收口，不写任何「已恢复」结论。
    msg.className = 'meta err';
    msg.textContent = '需重新验证：控制台令牌无效或已过期，这次不能判定桥接已恢复；刷新页面重新输入令牌';
    return;
  }
  const status = probe.status;
  const boot = readBootSnapshot(status);
  // 没有旧基线时宁可等到超时，也不把旧进程的 200 当成新进程。
  const fresh = !!boot && !!oldBoot && !sameBootSnapshot(oldBoot, boot);
  if (fresh) {
    const health = renderRestartHealth(status);
    const left = Math.max(1, Math.round((Date.now() - startedAt) / 1000));
    if (health.bridge && health.dsh && health.qq) {
      msg.className = 'meta ok';
      msg.textContent = '✅ 桥接已恢复：桥接 HTTP / DSH / QQ 网关均在线（' + left + ' 秒）';
      refresh();
      return;
    }
    if (tries >= 45) {
      msg.className = 'meta';
      msg.textContent = '新进程已起来（' + left + ' 秒），但仍有服务未就绪：看下面三行与服务日志';
      refresh();
      return;
    }
    msg.className = 'meta';
    msg.textContent = '新进程已起来，等待 DSH / QQ 就绪…（' + left + ' 秒）';
    setTimeout(() => watchBridgeBack(msg, startedAt, oldBoot, tries + 1), 2000);
    return;
  }
  if (tries >= 45) {
    msg.className = 'meta err';
    msg.textContent = '90 秒内没确认到新进程：旧进程可能仍在线，或缺少重启前的基线；刷新页面核对，或改用「重启桥接和配套服务」';
    return;
  }
  msg.className = 'meta';
  msg.textContent = '等待新进程…（' + (tries * 2) + ' 秒）';
  setTimeout(() => watchBridgeBack(msg, startedAt, oldBoot, tries + 1), 2000);
}

document.getElementById('restartBtn').addEventListener('click', async () => {
  if (!confirm('确定重启桥接？')) return;
  const msg = document.getElementById('restartMsg');
  msg.className = 'meta';
  msg.textContent = '正在下发重启指令…';
  const startedAt = Date.now();
  // 点击前先记下旧进程；缓存里没有就现取一次，实在取不到也只能按「没基线」保守处理。
  let knownOld = readBootSnapshot(consoleRead.status.last);
  resetRestartHealth();
  if (!knownOld) knownOld = readBootSnapshot(await fetchConsoleStatus());
  let r;
  try { r = await api('/api/restart', 'POST', {}); }
  catch (e) { r = { ok: false, error: e && e.message ? e.message : String(e) }; }
  if (!r || r.ok === false) {
    msg.className = 'meta err';
    msg.textContent = '❌ ' + ((r && r.error) || '下发失败');
    return;
  }
  const baseline = readBootSnapshot({ boot: r.old }) || knownOld;
  msg.textContent = r.message || '正在重启…';
  if (r.upgraded) { trackRestartAll(r.attempt || '', startedAt); return; }
  setTimeout(() => watchBridgeBack(msg, startedAt, baseline, 0), 1500);
});
// ── 一键安全重启全部服务 ─────────────────────────────────────────────────────
// 3100 就是被重启的这条桥接，不能"等接口返回最终结果"：发令 → 轮询 status 追进度，
// 中途断连一律当"还没回来"，界面只写一行提示，绝不弹错误框打断用户。
const RESTART_ALL_PHASE = { init: '准备', baseline: '记录基线', stopping: '正在停止选定服务',
  releasing: '等待端口释放', launching: '按依赖序启动中', verifying: '逐个探活', done: '已结束' };
const RESTART_ALL_RESULT = { ok: '全部正常', degraded: '部分降级', failed: '有关键服务未起来', busy: '已有一次重启在跑' };

// 本次尝试的关联判定：旧报告不能把轮询提前结束。
// expected 为空（旧桥接没有 attempt 字段 / 根本没发起过）时按旧行为放行。
function restartAttemptMatches(expected, reportAttempt) {
  if (!expected) return true;
  if (!reportAttempt) return false;
  return String(reportAttempt) === String(expected);
}
function renderRestartAll(st, expectedAttempt, requestedAt = 0) {
  const msg = document.getElementById('restartAllMsg');
  const box = document.getElementById('restartAllBox');
  const rep = st && st.report;
  if (!rep) return false;
  if (!restartAttemptMatches(expectedAttempt, rep.attempt) ||
      (!expectedAttempt && requestedAt && !(Date.parse(rep.startedAt) >= requestedAt))) {
    // 报告还是上一轮的：整块明细先藏起来，只留一句「等本次」，
    // 免得刚点完就显示上一次的「已结束 · 全部正常」。
    box.style.display = 'none';
    msg.className = 'meta';
    msg.textContent = '已下发，等待本次重启报告…';
    return false;
  }
  msg.className = 'meta' + (rep.result === 'ok' && !st.running ? ' ok' : (rep.result === 'failed' ? ' err' : ''));
  const bits = [RESTART_ALL_PHASE[rep.phase] || rep.phase || '', st.running ? '进行中' : (RESTART_ALL_RESULT[rep.result] || '—')];
  if (Number.isFinite(rep.durationMs)) bits.push((rep.durationMs / 1000).toFixed(1) + ' 秒');
  if (rep.release) bits.push(rep.release.ok ? '端口已全部释放' : '端口释放不完整');
  msg.textContent = bits.filter(Boolean).join(' · ');
  const rows = rep.services || [];
  if (!rows.length) { box.style.display = 'none'; return !st.running; }
  box.style.display = '';
  box.innerHTML = rows.map((s) => {
    const bad = s.start === 'failed' || s.stop === 'timeout';
    const warn = s.start === 'slow' || s.stop === 'forced' || s.start === 'skipped';
    const color = bad ? '#ff6b7a' : (warn ? '#f0b429' : '#8ba0bd');
    return '<div style="font-size:12px;line-height:1.7">' +
      '<b>' + esc(s.label) + '</b>' + (s.port ? ' <code>' + s.port + '</code>' : '') +
      ' · 停止 ' + esc(s.stop || '—') + ' · 启动 <span style="color:' + color + '">' + esc(s.start) + '</span>' +
      (s.detail ? ' · ' + esc(s.detail) : '') + '</div>';
  }).join('') + (rep.notManaged && rep.notManaged.length
    ? '<div class="meta" style="margin-top:6px">本次不管理：' + esc(rep.notManaged.map(x => x.port).join(' / ')) + '</div>' : '');
  return !st.running && Boolean(rep.result);
}

let restartAllTracking = null;
function trackRestartAll(attempt, requestedAt) {
  const tracking = { attempt, requestedAt };
  restartAllTracking = tracking;
  setTimeout(() => pollRestartAll(0, tracking), 1500);
}
async function pollRestartAll(tries = 0, tracking = restartAllTracking) {
  if (!tracking || restartAllTracking !== tracking) return;
  const { attempt: expectedAttempt, requestedAt } = tracking;
  const msg = document.getElementById('restartAllMsg');
  if (tries > 160) { msg.textContent = '跟踪超时，刷新页面看最新一次结果'; return; }
  let st = null;
  // 有界超时：桥接被掐掉的那几秒请求会挂着，不设上限会把整条轮询链卡死。
  try { st = await apiRead('/api/services/restart-all/status', { timeoutMs: 5000 }); } catch { st = null; }
  if (restartAllTracking !== tracking) return;
  // 计划任务下发失败要在桥接还活着的时候就说清楚：不会再有一份「本次报告」来了。
  const launch = st && st.launch;
  if (launch && expectedAttempt && String(launch.attempt || '') === String(expectedAttempt) && launch.ok === false) {
    msg.className = 'meta err';
    msg.textContent = '❌ 重启指令下发失败：' + (launch.error || '未知原因');
    return;
  }
  if (!st) {
    msg.className = 'meta';
    msg.textContent = '桥接正在重启，等待恢复…（' + Math.round(tries * 2) + ' 秒）';
  } else if (renderRestartAll(st, expectedAttempt, requestedAt)) {
    refresh();
    return;
  }
  setTimeout(() => pollRestartAll(tries + 1, tracking), 2000);
}

document.getElementById('restartAllBtn').addEventListener('click', async () => {
  if (!confirm('确定重启桥接和配套服务？DSH 将继续运行，当前 DSH 会话保留。\n\n流程：停选定服务 → 等端口真的释放（最多 45 秒，不行就按端口强杀）→ 按依赖序启动 → 逐个探活。\n控制台自己（7799）和 QQ 客户端不受影响；本页会短暂断连，别关它。')) return;
  const msg = document.getElementById('restartAllMsg');
  msg.className = 'meta';
  msg.textContent = '正在下发重启指令…';
  document.getElementById('restartAllBox').style.display = 'none';
  const requestedAt = Date.now();
  const request = { requestedAt };
  restartAllTracking = request;
  let attempt = '';
  try {
    const r = await api('/api/services/restart-all', 'POST', {});
    if (restartAllTracking !== request) return;
    if (!r.ok) { msg.className = 'meta err'; msg.textContent = '❌ ' + (r.error || '下发失败'); return; }
    attempt = r.attempt || '';
    msg.textContent = r.message || '已下发，正在跟踪进度…';
  } catch (e) {
    if (restartAllTracking !== request) return;
    msg.textContent = '暂未收到重启指令回执，正在核对本次结果…';
  }
  trackRestartAll(attempt, requestedAt);
});
document.getElementById('clearWsBtn').addEventListener('click', async () => {
  if (!confirm('确定清空整个「QQ 聊天」工作区？\n将归档全部 QQ 会话、清除所有上下文映射、清空活动日志。\n此操作不可撤销。')) return;
  const msgEl = document.getElementById('clearWsMsg');
  msgEl.className = 'meta';
  msgEl.textContent = '正在清空…（先备份 → 读会话列表 → 逐个停止并归档）';
  let r;
  try { r = await api('/api/workspace/reset', 'POST', {}); }
  catch (e) { r = { ok: false, error: e && e.message ? e.message : String(e) }; }
  if (r.ok) {
    msgEl.textContent = '✅ 已归档 ' + Number(r.archivedCount || 0) + ' 个会话，工作区已清空';
    msgEl.className = 'meta ok';
  } else {
    // 部分失败也要说清：归档了几个、停了几个，以及「本地映射没动」
    const bits = [r.error || '失败'];
    if (r.code === 'partial_failure') bits.push('已停止 ' + Number(r.stoppedCount || 0) + ' 个、已归档 ' + Number(r.archivedCount || 0) + ' 个；本地映射、令牌与日志未改动，可直接重试');
    if (r.busy) bits.push('等上一次清空结束再试');
    msgEl.textContent = '❌ ' + bits.join('：');
    msgEl.className = 'meta err';
  }
  refreshSessions(); refresh();
});
document.getElementById('aiNotifySend').addEventListener('click', async () => {
  const kind = document.getElementById('aiNotifyKind').value;
  const id = document.getElementById('aiNotifyId').value.trim();
  const message = document.getElementById('aiNotifyMessage').value.trim();
  if (!id || !message) { alert('请填写群号/QQ 号和提醒内容'); return; }
  const r = await api('/api/console/notify-ai', 'POST', { key: kind + ':' + id, message });
  const msg = document.getElementById('aiNotifyMsg');
  msg.textContent = r.ok ? ('✅ 已投递到 DSH：' + r.sessionId) : ('❌ ' + (r.error || '失败'));
  msg.className = r.ok ? 'meta ok' : 'meta err';
});

// ── 运行自检（2026-12-06）：手动请求 GET /api/selfcheck，按真实 report 展示 ──
(function setupSelfcheckPanel() {
  const state = { busy: false, last: null, at: 0, error: null };
  function message(text, kind) {
    const el = document.getElementById('selfcheckMsg');
    if (!el) return;
    el.textContent = text;
    el.className = 'meta' + (kind === 'err' ? ' err' : kind === 'ok' ? ' ok' : '');
  }
  function when(ts) {
    if (!ts) return '未知';
    // 兼容三种写法：毫秒数、秒级时间戳、ISO 字符串。报告结构只要给其中一种都能显示。
    let date;
    if (typeof ts === 'number') date = new Date(ts < 1e12 ? ts * 1000 : ts);
    else if (/^\d+$/.test(String(ts))) date = new Date(Number(ts) < 1e12 ? Number(ts) * 1000 : Number(ts));
    else date = new Date(String(ts));
    if (!Number.isFinite(date.getTime())) return '未知';
    return date.toLocaleString('zh-CN', { hour12: false });
  }
  function render(report) {
    const list = document.getElementById('selfcheckList');
    const summary = document.getElementById('selfcheckSummary');
    if (!list || !summary) return;
    // 图片来源健康：按这次自检报告里的来源统计渲染，失败请求不重绘，保留上次结果。
    const sourceBox = document.getElementById('imageSourceHealth');
    if (sourceBox) {
      const statusNames = { match: '有结果', no_match: '未命中', timeout: '超时', rate_limited: '限流',
        blocked: '受限', unavailable: '不可用', error: '请求异常' };
      const sourceRows = Array.isArray(report.imageSources) ? report.imageSources.slice()
        : Array.isArray(report.imageSourceHealth) ? report.imageSourceHealth.slice() : [];
      sourceRows.sort((a, b) => (Number(b && b.retrySec) || 0) - (Number(a && a.retrySec) || 0)
        || (Number(b && b.lastAt) || 0) - (Number(a && a.lastAt) || 0));
      sourceBox.innerHTML = sourceRows.map((row) => {
        if (!row || typeof row !== 'object') return '';
        const retrySec = Number(row.retrySec) || 0;
        const slow = retrySec > 0;
        const pill = slow ? 'r' : row.streak ? 'b' : 'g';
        const state = (statusNames[row.status] || (slow ? '限流' : '未知')) + (slow ? ' · 冷却 ' + retrySec + ' 秒' : '');
        const p95 = Number(row.p95ms);
        const p95Text = Number.isFinite(p95) ? (p95 / 1000).toFixed(2) + ' 秒' : '—';
        const detail = '命中 ' + (Number(row.hits) || 0) + '/' + (Number(row.total) || 0)
          + ' · 异常 ' + (Number(row.failures) || 0) + ' · 跳过 ' + (Number(row.skipped) || 0)
          + ' · 近期 P95 ' + p95Text + ' · 最近请求 ' + when(row.lastAt);
        return '<div class="check-row"><div class="check-head"><b>' + esc(String(row.label || row.id || '未知来源'))
          + '</b><span class="pill ' + pill + '">' + esc(state) + '</span></div>' + esc(detail) + '</div>';
      }).join('') || '暂无查询记录。';
    }
    // 画图表现：本地 ComfyUI 与云端两条通道，缺记录的通道明确写「暂无记录」。
    const drawBox = document.getElementById('drawHealth');
    if (drawBox) {
      const channelNames = { local: '本地 ComfyUI', cloud: '云端' };
      const drawRows = Array.isArray(report.draws) ? report.draws
        : report.draws && typeof report.draws === 'object'
          ? Object.entries(report.draws).map(([channel, row]) => ({ channel, ...(row && typeof row === 'object' ? row : {}) }))
          : [];
      const byChannel = new Map();
      for (const row of drawRows) {
        if (!row || typeof row !== 'object' || !row.channel) continue;
        const channel = String(row.channel);
        if (!byChannel.has(channel)) byChannel.set(channel, row);
      }
      const channels = ['local', 'cloud'].concat(Array.from(byChannel.keys()).filter((channel) => channel !== 'local' && channel !== 'cloud'));
      drawBox.innerHTML = channels.map((channel) => {
        const label = channelNames[channel] || channel;
        const row = byChannel.get(channel);
        const total = Number(row && row.total) || 0;
        if (!row || total <= 0) {
          return '<div class="check-row"><div class="check-head"><b>' + esc(label) + '</b></div><div class="meta">暂无记录。</div></div>';
        }
        const ok = Math.max(0, Math.min(total, Number(row.ok) || 0));
        const percent = Math.round((ok / total) * 100);
        const mean = Number(row.meanMs);
        const p95 = Number(row.p95Ms);
        const meanText = Number.isFinite(mean) ? (mean / 1000).toFixed(1) + ' 秒' : '—';
        const p95Text = Number.isFinite(p95) ? (p95 / 1000).toFixed(1) + ' 秒' : '—';
        const failures = row.failures && typeof row.failures === 'object' && !Array.isArray(row.failures)
          ? Object.entries(row.failures) : [];
        const failureText = failures.length
          ? ' · 失败：' + failures.map(([name, count]) => String(name) + ' ' + (Number(count) || 0)).join('、') : '';
        const lastText = row.lastFailure ? ' · 最近失败 ' + when(row.lastFailure) : '';
        const detail = '成功 ' + ok + '/' + total + '（' + percent + '%） · 平均 ' + meanText
          + ' · P95 ' + p95Text + ' · 待复核 ' + (Number(row.needsReview) || 0) + failureText + lastText;
        return '<div class="check-row"><div class="check-head"><b>' + esc(label) + '</b></div><div class="meta">' + esc(detail) + '</div></div>';
      }).join('');
    }
    // 异常项优先：第一眼先看到要去处理的那几条，正常的沉到后面。
    const checks = Array.isArray(report.checks) ? report.checks.slice() : [];
    checks.sort((a, b) => (a.standby ? 1 : a.ok ? 2 : 0) - (b.standby ? 1 : b.ok ? 2 : 0));
    const failed = checks.filter(check => !check.ok && !check.standby).length;
    const standby = checks.filter(check => check.standby).length;
    summary.className = 'meta ' + (report.healthy ? 'ok' : 'err');
    summary.textContent = '检查时间 ' + when(report.at) + ' · ' + (report.healthy ? '整体正常' : '存在异常')
      + ' · 共 ' + checks.length + ' 项（异常 ' + failed + (standby ? ' · 未启用 ' + standby : '') + '）'
      + (report.summary ? ' · ' + report.summary : '');
    if (!checks.length) {
      list.innerHTML = '<div class="empty-state"><strong>自检没有返回检查项</strong><p>报告里 checks 为空，本次不推断服务正常。</p></div>';
      return;
    }
    list.innerHTML = checks.map((check) => {
      const status = check.standby ? 'warn' : check.ok ? 'ok' : 'err';
      const pill = check.standby ? 'b' : check.ok ? 'g' : 'r';
      const label = check.standby ? '未启用' : check.ok ? '正常' : '异常';
      const detail = check.detail ? '<div class="meta">原因：' + esc(String(check.detail)) + '</div>' : '';
      const hint = check.hint ? '<div class="meta">建议：' + esc(String(check.hint)) + '</div>' : '';
      const id = check.id ? ' <span class="meta">' + esc(String(check.id)) + '</span>' : '';
      return '<div class="check-row ' + status + '"><div class="check-head"><b>' + esc(String(check.label || check.id || '检查项')) + '</b>'
        + '<span class="pill ' + pill + '">' + label + '</span>' + id + '</div>' + detail + hint + '</div>';
    }).join('');
  }
  async function run() {
    const button = document.getElementById('selfcheckRun');
    if (state.busy) return;
    state.busy = true;
    if (button) { button.disabled = true; button.textContent = '自检中…'; }
    message('正在请求 /api/selfcheck…');
    try {
      const report = await apiRead('/api/selfcheck', { timeoutMs: 20000 });
      if (!report || !Array.isArray(report.checks)) throw new Error('自检响应缺少 checks');
      state.last = report;
      state.at = Date.now();
      state.error = null;
      render(report);
      message('检查完成 · ' + (report.healthy ? '整体正常' : '存在异常'), report.healthy ? 'ok' : 'err');
    } catch (error) {
      state.error = error;
      if (state.last) {
        message('本次自检失败（' + readErrorText(error) + '）：下面是 ' + when(state.last.at || state.at) + ' 的最后结果，点「运行自检」重试。', 'err');
      } else {
        const list = document.getElementById('selfcheckList');
        if (list) list.innerHTML = '<div class="empty-state"><strong>自检未完成</strong><p>' + esc(readErrorText(error)) + '。不会自动重试，点「运行自检」手动重试。</p></div>';
        message('自检失败：' + readErrorText(error), 'err');
      }
    } finally {
      state.busy = false;
      if (button) { button.disabled = false; button.textContent = '运行自检'; }
    }
  }
  document.getElementById('selfcheckRun')?.addEventListener('click', () => void run());
})();
