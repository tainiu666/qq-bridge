// 运维系统 V2 离线 UI 回归：只用 Node 内置模块，不依赖任何外部包。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const UI = path.join(HERE, 'console-7799');
const read = (name) => fs.readFileSync(path.join(UI, name), 'utf8');
const formatSource = read('format.js');
const dashboardSource = read('dashboard.js');
const viewsSource = read('views.js');
const pollSource = read('poll.js');
const htmlSource = read('index.html');
const cssSource = read('style.css');

const results = [];
function test(name, fn) {
  try { fn(); results.push({ name, ok: true }); }
  catch (error) { results.push({ name, ok: false, error }); }
}

function extractFunction(source, name) {
  const start = source.indexOf('function ' + name + '(');
  if (start < 0) throw new Error('缺少函数 ' + name);
  let depth = 0;
  for (let i = source.indexOf('{', start); i < source.length; i++) {
    if (source[i] === '{') depth++;
    else if (source[i] === '}') { depth--; if (depth === 0) return source.slice(start, i + 1); }
  }
  throw new Error('函数未闭合 ' + name);
}
function extractConstObject(source, name) {
  const start = source.indexOf('const ' + name + ' = {');
  if (start < 0) throw new Error('缺少常量 ' + name);
  const end = source.indexOf('\n};', start);
  if (end < 0) throw new Error('常量未闭合 ' + name);
  return source.slice(start, end + 3);
}

const sandbox = { console, Date, Math, Number, String, Boolean, Object, Array, JSON };
vm.createContext(sandbox);
const pureCode = [
  formatSource,
  extractFunction(dashboardSource, 'fmtWhen'),
  extractFunction(dashboardSource, 'fmtCountdown'),
  extractFunction(dashboardSource, 'dshView'),
  extractConstObject(dashboardSource, 'operationLabels'),
  extractConstObject(dashboardSource, 'operationPhases'),
  extractFunction(dashboardSource, 'operationTimeout'),
  extractFunction(dashboardSource, 'operationActionLabel'),
  extractFunction(dashboardSource, 'operationPhaseLabel'),
  extractFunction(dashboardSource, 'operationMatches'),
  extractFunction(dashboardSource, 'operationWaitState'),
  extractFunction(dashboardSource, 'operationView'),
  extractFunction(pollSource, 'actionLockState'),
  extractFunction(pollSource, 'isActionLocked'),
  'globalThis.__pure = { dshView, operationView, operationWaitState, operationMatches, operationTimeout, operationActionLabel, operationPhaseLabel, fmtCountdown, actionLockState, isActionLocked };'
].join('\n');
vm.runInContext(pureCode, sandbox, { filename: 'console-7799-pure.js' });
const pure = sandbox.__pure;

const actBox = vm.createContext({ console });
vm.runInContext([
  extractConstObject(pollSource, 'ACT'),
  'globalThis.__ACT = ACT;'
].join('\n'), actBox, { filename: 'console-7799-act.js' });
const ACT = actBox.__ACT;

// 1. 语法与页面装配
test('四个脚本语法可解析', () => {
  for (const [name, source] of [['format.js', formatSource], ['dashboard.js', dashboardSource], ['views.js', viewsSource], ['poll.js', pollSource]]) {
    assert.doesNotThrow(() => new vm.Script(source, { filename: name }));
  }
});
const appScript = [formatSource, dashboardSource, viewsSource, pollSource].join('\n');
const page = htmlSource
  .replace('/* styles */', () => cssSource)
  .replace('/* app */', () => appScript)
  .replace(/\{\{asset:([a-z0-9.-]+)\}\}/g, '');
test('页面包含独立 DSH 区域与全部字段', () => {
  for (const id of ['dshPanel', 'dshStatus', 'dshDetail', 'dshPid', 'dshEndpoint', 'dshPort', 'dshGuard', 'dshLastStart', 'dshLastError', 'dshRecoveries', 'dshCountdown', 'dshBusy', 'dshAttempts']) {
    assert.ok(page.includes('id="' + id + '"'), '缺少 #' + id);
  }
  for (const label of ['PID', '接口', '端口', '自动守护', '最近启动', '最近异常', '恢复次数', '倒计时', '任务占用']) {
    assert.ok(page.includes('<dt>' + label + '</dt>'), '缺少 DSH 字段 ' + label);
  }
});
test('页面包含操作进度区和等待超时重同步按钮', () => {
  for (const id of ['operationPanel', 'opTitle', 'opPill', 'opBar', 'opDetail', 'opMeta', 'opResync', 'rsResync']) {
    assert.ok(page.includes('id="' + id + '"'), '缺少 #' + id);
  }
  assert.ok(page.includes('重新同步'));
});
test('八个动作按钮齐全且绑定 data-action', () => {
  for (const action of ['start', 'stop', 'restartFull', 'restart', 'dshStart', 'dshRestart', 'dshPause', 'dshResume']) {
    assert.ok(page.includes('data-action="' + action + '"'), '缺少动作按钮 ' + action);
  }
  for (const id of ['btnDshStart', 'btnDshRestart', 'btnDshPause', 'btnDshResume']) {
    assert.ok(page.includes('id="' + id + '"'), '缺少按钮 #' + id);
  }
});
test('页面不引用外部脚本或 CDN 资源', () => {
  assert.ok(!/<script[^>]+\bsrc=/i.test(page), '不应有外部脚本');
  assert.ok(!/https?:\/\/(?:cdn|unpkg|jsdelivr|cdnjs|fonts\.googleapis)/i.test(page), '不应有 CDN 依赖');
});
test('样式包含 DSH 网格与响应式规则', () => {
  assert.ok(/\.dsh-grid\s*\{[^}]*grid-template-columns/.test(cssSource));
  assert.ok(/@media \(max-width: 610px\) \{[\s\S]*?\.dsh-grid/.test(cssSource));
  assert.ok(/\.operation\s*\{/.test(cssSource));
  assert.ok(/\.op-progress/.test(cssSource));
});

// 2. 动作表与前端接线
test('ACT 覆盖全部动作且关闭文案保留 QQ 与 DSH', () => {
  for (const action of ['start', 'stop', 'restart', 'restartFull', 'dshStart', 'dshRestart', 'dshPause', 'dshResume']) {
    assert.ok(ACT[action], 'ACT 缺少 ' + action);
  }
  assert.ok(ACT.stop.confirm.includes('QQ'), '关闭文案需保留 QQ');
  assert.ok(ACT.stop.confirm.includes('DSH'), '关闭文案需保留 DSH');
  for (const action of ['dshStart', 'dshRestart', 'dshPause', 'dshResume']) {
    assert.ok(ACT[action].confirm && ACT[action].label, action + ' 需要确认文案');
  }
});
test('DSH 按钮沿用 actionRequest 与确认流程', () => {
  for (const action of ['dshStart', 'dshRestart', 'dshPause', 'dshResume']) {
    assert.ok(pollSource.includes("act('" + action + "')"), '缺少 act 绑定 ' + action);
  }
  const actSrc = extractFunction(pollSource, 'act');
  assert.ok(actSrc.includes('await actionRequest(action)'));
  assert.ok(actSrc.includes('confirmAction(action, meta)'));
  assert.ok(actSrc.includes('rememberOperationAttempt(d.attempt'));
});
test('提交后立即锁定按钮，再发送请求', () => {
  const actSrc = extractFunction(pollSource, 'act');
  const lockAt = actSrc.indexOf('busy = true');
  const syncAt = actSrc.indexOf('syncActions();');
  const requestAt = actSrc.indexOf('await actionRequest(action)');
  assert.ok(lockAt >= 0 && syncAt > lockAt && requestAt > syncAt, '应先锁定按钮再请求');
});
test('渲染入口接入 DSH 与操作进度', () => {
  assert.ok(dashboardSource.includes('renderDsh(s);'));
  assert.ok(dashboardSource.includes('renderOperation(s.operation);'));
  assert.ok(dashboardSource.includes("setHtml('#opPill', statusTag(v.resultLabel, v.tone))"));
});
test('等待超时与重新同步逻辑存在', () => {
  assert.ok(viewsSource.includes('RESTART_REPORT_TIMEOUT_MS'));
  assert.ok(viewsSource.includes('tickRestartWait'));
  assert.ok(viewsSource.includes("setHtml('#rsRows'"));
  assert.ok(viewsSource.includes('stageLabel'));
  assert.ok(pollSource.includes('function resyncWaiting()'));
  assert.ok(pollSource.includes("$('#opResync').onclick"));
  assert.ok(pollSource.includes("$('#rsResync').onclick"));
});

// 3. DSH 视图纯函数
const NOW = 1700000000000;
test('dshView 渲染 PID、接口、端口、守护、倒计时、占用、恢复次数', () => {
  const view = pure.dshView({
    status: 'ready', detail: '运行正常', at: NOW - 500, pid: 4321, attempts: 3,
    nextRetryAt: NOW + 15000, paused: false, recoveries: 2, lastError: '',
    lastStartAt: NOW - 60000, port: 17890, busy: 2
  }, NOW);
  assert.equal(view.label, '运行中');
  assert.equal(view.tone, 'ok');
  assert.equal(view.pid, '4321');
  assert.equal(view.port, '17890');
  assert.equal(view.endpoint, 'http://127.0.0.1:17890');
  assert.equal(view.guard, '自动守护中');
  assert.equal(view.countdown, '15 秒后重试');
  assert.equal(view.busy, '2 个任务占用');
  assert.equal(view.recoveries, '2');
  assert.equal(view.attempts, '3');
  assert.equal(view.lastError, '无');
  assert.notEqual(view.lastStart, '—');
  assert.equal(view.detail, '运行正常');
});
test('dshView 处理暂停、空闲与异常', () => {
  const paused = pure.dshView({ status: 'ready', paused: true, busy: 0, nextRetryAt: NOW + 5000 }, NOW);
  assert.equal(paused.guard, '已暂停');
  assert.equal(paused.countdown, '已暂停');
  assert.equal(paused.busy, '空闲');
  assert.equal(paused.tone, 'warn');
  const bad = pure.dshView({ status: 'error', lastError: 'boom', busy: null, pid: null, port: null }, NOW);
  assert.equal(bad.label, '异常');
  assert.equal(bad.tone, 'bad');
  assert.equal(bad.lastError, 'boom');
  assert.equal(bad.lastErrorTone, 'bad');
  assert.equal(bad.busy, '—');
  assert.equal(bad.pid, '—');
  assert.equal(bad.endpoint, '—');
  const empty = pure.dshView(null, NOW);
  assert.equal(empty.label, '未知');
  assert.equal(empty.detail, '暂未收到 DSH 守护状态');
  assert.equal(empty.pid, '—');
});
test('fmtCountdown 输出可读倒计时', () => {
  assert.equal(pure.fmtCountdown(15000), '15 秒后重试');
  assert.equal(pure.fmtCountdown(90000), '1 分 30 秒后重试');
  assert.equal(pure.fmtCountdown(0), '即将重试');
  assert.equal(pure.fmtCountdown(-5), '即将重试');
});

// 4. 操作进度与旧报告隔离
const pending = (over = {}) => ({ attempt: 'a-1', action: 'start', since: NOW - 1000, ...over });
test('无操作时操作区隐藏', () => {
  const view = pure.operationView(null, null, NOW);
  assert.equal(view.visible, false);
});
test('等待本次操作时忽略上一轮旧结果', () => {
  const old = { action: 'start', attempt: 'a-old', running: false, phase: 'done', result: 'ok', startedAt: NOW - 60000, finishedAt: NOW - 50000, detail: '旧结果' };
  const view = pure.operationView(old, pending(), NOW);
  assert.equal(view.visible, true);
  assert.equal(view.matched, false);
  assert.equal(view.waiting, true);
  assert.equal(view.resultLabel, '等待报告');
  assert.equal(view.tone, 'active');
  assert.equal(view.timedOut, false);
  assert.ok(!view.detail.includes('旧结果'));
});
test('等待报告超时后给出重新同步提示', () => {
  const view = pure.operationView(null, pending({ since: NOW - 121000 }), NOW);
  assert.equal(view.timedOut, true);
  assert.equal(view.resync, true);
  assert.equal(view.resultLabel, '等待超时');
  assert.equal(view.tone, 'bad');
  assert.ok(view.detail.includes('重新同步'));
});
test('重启类操作等待超时更长', () => {
  const early = pure.operationView(null, pending({ action: 'restart', since: NOW - 121000 }), NOW);
  assert.equal(early.timedOut, false);
  const late = pure.operationView(null, pending({ action: 'restart', since: NOW - 301000 }), NOW);
  assert.equal(late.timedOut, true);
  assert.equal(pure.operationTimeout('restart'), 300000);
  assert.equal(pure.operationTimeout('dshStart'), 120000);
});
test('匹配的进行中操作展示阶段进度', () => {
  const op = { action: 'dshRestart', attempt: 'a-1', running: true, phase: 'starting', result: null, startedAt: NOW - 2000, finishedAt: null, detail: '正在重启 DSH' };
  const view = pure.operationView(op, pending({ action: 'dshRestart', since: NOW - 3000 }), NOW);
  assert.equal(view.matched, true);
  assert.equal(view.running, true);
  assert.equal(view.actionLabel, '重启 DSH');
  assert.equal(view.phaseLabel, '正在启动');
  assert.equal(view.resultLabel, '进行中');
  assert.equal(view.tone, 'active');
  assert.equal(view.resync, false);
  assert.ok(view.progress > 0 && view.progress < 100);
});
test('操作结果映射 ok/failed/degraded', () => {
  const base = { action: 'dshStart', attempt: 'a-1', running: false, phase: 'done', startedAt: NOW - 5000, finishedAt: NOW - 1000 };
  const ok = pure.operationView({ ...base, result: 'ok' }, pending({ action: 'dshStart' }), NOW);
  assert.equal(ok.resultLabel, '成功');
  assert.equal(ok.tone, 'ok');
  assert.equal(ok.progress, 100);
  const failed = pure.operationView({ ...base, result: 'failed' }, pending({ action: 'dshStart' }), NOW);
  assert.equal(failed.resultLabel, '失败');
  assert.equal(failed.tone, 'bad');
  const degraded = pure.operationView({ ...base, result: 'degraded' }, pending({ action: 'dshStart' }), NOW);
  assert.equal(degraded.resultLabel, '部分降级');
  assert.equal(degraded.tone, 'warn');
});
test('未提交动作时展示最近一次操作结果', () => {
  const op = { action: 'restart', attempt: 'a-9', running: false, phase: 'done', result: 'failed', startedAt: NOW - 5000, finishedAt: NOW - 1000, detail: '桥接启动失败' };
  const view = pure.operationView(op, null, NOW);
  assert.equal(view.visible, true);
  assert.equal(view.waiting, false);
  assert.equal(view.resultLabel, '失败');
  assert.equal(view.detail, '桥接启动失败');
  assert.equal(view.actionLabel, '安全重启');
});
test('缺少 attempt 时按动作与开始时间兜底匹配，避免旧结果', () => {
  const fresh = pure.operationView({ action: 'dshPause', attempt: '', running: false, phase: 'done', result: 'ok', startedAt: NOW - 500, finishedAt: NOW - 100 }, pending({ attempt: 'x', action: 'dshPause', since: NOW - 1000 }), NOW);
  assert.equal(fresh.matched, true);
  const stale = pure.operationView({ action: 'dshPause', attempt: '', running: false, phase: 'done', result: 'ok', startedAt: NOW - 5000, finishedAt: NOW - 4000 }, pending({ attempt: 'x', action: 'dshPause', since: NOW - 1000 }), NOW);
  assert.equal(stale.matched, false);
  assert.equal(stale.waiting, true);
});
test('运行过久的操作标记超时并可重新同步', () => {
  const op = { action: 'start', attempt: 'a-1', running: true, phase: 'starting', startedAt: NOW - 130000, finishedAt: null };
  const view = pure.operationView(op, pending({ since: NOW - 130000 }), NOW);
  assert.equal(view.timedOut, true);
  assert.equal(view.resync, true);
  assert.equal(view.resultLabel, '超时');
  assert.equal(view.tone, 'bad');
});

// 5. 按钮锁定
test('空闲时按钮全部可用', () => {
  const ctx = { busy: false, restartRunning: false, operation: null, pending: null, now: NOW };
  assert.equal(pure.isActionLocked('start', ctx), false);
  assert.equal(pure.isActionLocked('stop', ctx), false);
  assert.equal(pure.isActionLocked('dshStart', ctx), false);
});
test('提交中锁定全部按钮', () => {
  const ctx = { busy: true, restartRunning: false, operation: null, pending: null, now: NOW };
  for (const action of ['start', 'stop', 'restart', 'restartFull', 'dshStart', 'dshRestart', 'dshPause', 'dshResume']) {
    assert.equal(pure.isActionLocked(action, ctx), true, action + ' 应锁定');
  }
});
test('运行中的 start 只放行 stop 取消', () => {
  const op = { action: 'start', attempt: 'a-1', running: true };
  const ctx = { busy: false, restartRunning: false, operation: op, pending: pending({ since: NOW - 1000 }), now: NOW };
  assert.equal(pure.isActionLocked('stop', ctx), false);
  assert.equal(pure.isActionLocked('start', ctx), true);
  assert.equal(pure.isActionLocked('restart', ctx), true);
  assert.equal(pure.isActionLocked('dshStart', ctx), true);
});
test('运行中的 restart 不允许 stop', () => {
  const op = { action: 'restart', attempt: 'a-1', running: true };
  const ctx = { busy: false, restartRunning: false, operation: op, pending: pending({ action: 'restart', since: NOW - 1000 }), now: NOW };
  assert.equal(pure.isActionLocked('stop', ctx), true);
  assert.equal(pure.isActionLocked('dshRestart', ctx), true);
});
test('等待报告期间锁定，超时后解锁', () => {
  const waiting = { busy: false, restartRunning: false, operation: null, pending: pending({ since: NOW - 1000 }), now: NOW };
  assert.equal(pure.isActionLocked('start', waiting), true);
  assert.equal(pure.isActionLocked('stop', waiting), true);
  const timedOut = { busy: false, restartRunning: false, operation: null, pending: pending({ since: NOW - 121000 }), now: NOW };
  assert.equal(pure.isActionLocked('start', timedOut), false);
  assert.equal(pure.isActionLocked('stop', timedOut), false);
  const restartPending = { busy: false, restartRunning: false, operation: null, pending: pending({ action: 'restart', since: NOW - 121000 }), now: NOW };
  assert.equal(pure.isActionLocked('restart', restartPending), true);
});
test('start 运行中且无本地 pending 时也放行 stop', () => {
  const ctx = { busy: false, restartRunning: false, operation: { action: 'start', running: true, attempt: 'x' }, pending: null, now: NOW };
  assert.equal(pure.isActionLocked('stop', ctx), false);
  assert.equal(pure.isActionLocked('start', ctx), true);
});
test('服务端操作僵死超过超时上限后不再锁死按钮', () => {
  const op = { action: 'dshRestart', attempt: 'a-1', running: true, startedAt: NOW - 200000, phase: 'verifying' };
  const ctx = { busy: false, restartRunning: false, operation: op, pending: null, now: NOW };
  assert.equal(pure.actionLockState(ctx).stale, true);
  assert.equal(pure.isActionLocked('start', ctx), false);
  assert.equal(pure.isActionLocked('dshRestart', ctx), false);
  assert.equal(pure.isActionLocked('stop', ctx), false);
  const fresh = { ...ctx, operation: { ...op, startedAt: NOW - 5000 } };
  assert.equal(pure.actionLockState(fresh).stale, false);
  assert.equal(pure.isActionLocked('start', fresh), true);
});

// 汇总
let failed = 0;
for (const item of results) {
  if (item.ok) console.log('ok   - ' + item.name);
  else { failed++; console.error('FAIL - ' + item.name + '\n       ' + (item.error && item.error.message ? item.error.message : item.error)); }
}
console.log('\n' + (results.length - failed) + ' passed, ' + failed + ' failed');
if (failed) process.exitCode = 1;
