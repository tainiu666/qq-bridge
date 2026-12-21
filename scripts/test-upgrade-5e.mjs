// 离线回归：3100 控制台总览队列监控卡片（纯 node:vm、内置模块与合成数据）。
// 不读取真实配置/状态，不联网，不启动服务或子进程，不发送任何消息。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OVERVIEW_JS = path.join(ROOT, 'src', 'console-ui', 'overview.js');
const OVERVIEW_HTML = path.join(ROOT, 'src', 'console-ui', 'views', 'overview.html');
const PANELS_CSS = path.join(ROOT, 'src', 'console-ui', 'styles', 'panels.css');

const QUEUE_IDS = [
  'section-queue', 'queueCardTitle', 'queueStale', 'queueMetricsHint',
  'queuePrompt', 'queuePromptBacklog', 'queuePromptRunning', 'queuePromptFailedWrap', 'queuePromptFailed',
  'queuePromptWaitP95', 'queuePromptWaitSamples', 'queuePromptExecP95', 'queuePromptExecSamples',
  'queueSend', 'queueSendBacklog', 'queueSendRunning', 'queueSendFailedWrap', 'queueSendFailed',
  'queueSendWaitP95', 'queueSendWaitSamples', 'queueSendExecP95', 'queueSendExecSamples',
];

const baseStatus = (extra = {}) => ({
  mode: 'chat',
  role: '默认人格',
  roleMode: 'active',
  dshReady: true,
  activity: 'ok',
  ownerQQ: '10001',
  allowGroups: [],
  allowPrivate: [],
  boot: { startedAt: Date.now() - 60000, readyInMs: 1200, pid: 4321 },
  snowluma: { degraded: false, connected: true, good: true, lastPacketAgoMs: 1500 },
  ...extra,
});

const fullQueueMetrics = () => ({
  at: 1,
  windowSize: 256,
  queues: {
    'message-prompt': {
      backlog: 3, running: 2, peakBacklog: 9, succeeded: 41, failed: 4, cancelled: 1,
      waitingMs: { p95: 250, samples: 12 },
      executionMs: { p95: 1500, samples: 10 },
    },
    'message-send': {
      backlog: 0, running: 1, peakBacklog: 4, succeeded: 7, failed: 0, cancelled: 0,
      waitingMs: { p95: 40, samples: 7 },
      executionMs: { p95: 0, samples: 0 },
    },
  },
});

function makeHarness(responder) {
  const elements = new Map();
  const modeButtons = ['chat', 'closed-agent', 'reserved2'].map((mode) => {
    const btn = makeElement('', 'button');
    btn.dataset.mode = mode;
    return btn;
  });
  let textWrites = 0;
  let innerHtmlWrites = 0;

  function makeElement(id, tag = 'div') {
    const classes = new Set();
    const listeners = new Map();
    let text = '';
    let html = '';
    const el = {
      id, tagName: String(tag).toUpperCase(),
      className: '', title: '', hidden: false, disabled: false, value: '',
      style: {}, dataset: {}, children: [], textWrites: 0, innerHTMLWrites: 0,
      setAttribute(name, value) { el[name] = value; },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      appendChild(child) { el.children.push(child); return child; },
      querySelector() { return null; },
      classList: {
        add(...names) { for (const n of names) classes.add(n); },
        remove(...names) { for (const n of names) classes.delete(n); },
        toggle(name, force) {
          const on = force === undefined ? !classes.has(name) : !!force;
          if (on) classes.add(name); else classes.delete(name);
          return on;
        },
        contains(name) { return classes.has(name); },
      },
    };
    Object.defineProperties(el, {
      textContent: {
        get() { return text; },
        set(v) { el.textWrites += 1; textWrites += 1; text = String(v); },
      },
      innerHTML: {
        get() { return html; },
        set(v) { el.innerHTMLWrites += 1; innerHtmlWrites += 1; html = String(v); },
      },
    });
    return el;
  }

  function getElement(id) {
    if (!elements.has(id)) elements.set(id, makeElement(id));
    return elements.get(id);
  }

  const document = {
    activeElement: null,
    getElementById: getElement,
    createElement: (tag) => makeElement('', tag),
    querySelectorAll(selector) {
      if (selector === '#modeRow button') return modeButtons;
      return [];
    },
    querySelector(selector) {
      if (selector === '#modeRow button.active') {
        return modeButtons.find((b) => b.className.split(/\s+/).includes('active')) || modeButtons[0];
      }
      return null;
    },
  };

  const sharedCalls = [];
  let apiCalls = 0;
  const consoleRead = { status: { last: null, at: 0, error: null } };
  const consoleReadShared = async (mod, url) => {
    sharedCalls.push(url);
    const step = responder(sharedCalls.length, mod, url);
    if (!step) throw new Error('unexpected status poll');
    return step;
  };
  const api = async (url) => {
    apiCalls += 1;
    throw new Error('unexpected api call: ' + url);
  };

  const sandbox = {
    document, console,
    api, consoleRead, consoleReadShared,
    readErrorText: (error) => (error && error.message ? error.message : String(error)),
    stampClock: (ts) => 'clock(' + ts + ')',
    fmtAgoMs: (ms) => String(Math.round(ms / 1000)) + '秒',
    formatDateTime: (ts) => 'dt(' + ts + ')',
    showConsoleToast() {},
    refreshSessions: async () => ({ ok: true }),
    refreshPending: async () => ({ ok: true }),
    setInterval: () => 0,
    clearInterval: () => {},
    alert: () => {},
  };

  const raw = fs.readFileSync(OVERVIEW_JS, 'utf8').split('\n')
    .filter((line) => !line.startsWith('import ') && !line.startsWith('export '))
    .join('\n');
  const source = raw + '\n;globalThis.__overviewExports = { refresh, refreshPresets, applyStatus, markStatusStale, updateOverview, renderQueueMetrics };';
  vm.runInNewContext(source, sandbox, { filename: OVERVIEW_JS });
  assert.ok(sandbox.__overviewExports, 'overview.js 应在 VM 中导出行为入口');

  return {
    elements, sandbox, exports: sandbox.__overviewExports,
    get sharedCalls() { return sharedCalls; },
    get apiCalls() { return apiCalls; },
    get textWrites() { return textWrites; },
    get innerHtmlWrites() { return innerHtmlWrites; },
    el(id) { return elements.get(id); },
    text(id) { const el = elements.get(id); return el ? el.textContent : undefined; },
  };
}

test('队列卡片：读取 status.queueMetrics 双队列并格式化积压、运行、失败与等待/执行 P95', async () => {
  const h = makeHarness(() => ({ ok: true, data: baseStatus({ queueMetrics: fullQueueMetrics() }), startedAt: 1 }));
  const res = await h.exports.refresh();
  assert.equal(res.ok, true);
  assert.equal(h.sharedCalls.length, 1);
  assert.equal(h.sharedCalls[0], '/api/status');
  assert.equal(h.apiCalls, 0);
  assert.equal(h.text('queuePromptBacklog'), '3');
  assert.equal(h.text('queuePromptRunning'), '2');
  assert.equal(h.text('queuePromptFailed'), '4');
  assert.equal(h.text('queuePromptWaitP95'), '250 ms');
  assert.equal(h.text('queuePromptWaitSamples'), '样本 12');
  assert.equal(h.text('queuePromptExecP95'), '1.50 s');
  assert.equal(h.text('queuePromptExecSamples'), '样本 10');
  assert.equal(h.text('queueSendBacklog'), '0');
  assert.equal(h.text('queueSendRunning'), '1');
  assert.equal(h.text('queueSendFailed'), '0');
  assert.equal(h.text('queueSendWaitP95'), '40 ms');
  assert.equal(h.text('queueSendWaitSamples'), '样本 7');
  assert.equal(h.text('queueSendExecP95'), '暂无');
  assert.equal(h.text('queueSendExecSamples'), '样本 0');
  assert.equal(h.el('queuePromptFailedWrap').classList.contains('queue-err'), true);
  assert.equal(h.el('queueSendFailedWrap').classList.contains('queue-err'), false);
  assert.equal(h.el('queueStale').hidden, true);
  assert.match(h.text('queueMetricsHint'), /随状态同步更新/);
  assert.equal(h.text('statusText'), 'DSH 已连接');
  assert.equal(h.innerHtmlWrites, 0, '总览刷新不应改写 innerHTML');
});

test('空样本：P95 显示暂无，不把 0 样本当成 0 ms', async () => {
  const metrics = {
    queues: {
      'message-prompt': {
        backlog: 1, running: 0, peakBacklog: 1, succeeded: 0, failed: 0, cancelled: 0,
        waitingMs: { p95: 0, samples: 0 },
        executionMs: { p95: 0, samples: 0 },
      },
      'message-send': {
        backlog: 0, running: 0, peakBacklog: 0, succeeded: 2, failed: 1, cancelled: 0,
        waitingMs: { p95: 999, samples: 0 },
        executionMs: { p95: 0, samples: 0 },
      },
    },
  };
  const h = makeHarness(() => ({ ok: true, data: baseStatus({ queueMetrics: metrics }), startedAt: 1 }));
  const res = await h.exports.refresh();
  assert.equal(res.ok, true);
  for (const id of ['queuePromptWaitP95', 'queuePromptExecP95', 'queueSendWaitP95', 'queueSendExecP95']) {
    assert.equal(h.text(id), '暂无', id + ' 空样本应显示暂无');
  }
  assert.equal(h.text('queuePromptWaitSamples'), '样本 0');
  assert.equal(h.text('queuePromptExecSamples'), '样本 0');
  assert.equal(h.text('queueSendWaitSamples'), '样本 0');
  assert.equal(h.text('queueSendFailed'), '1');
  assert.equal(h.el('queueSendFailedWrap').classList.contains('queue-err'), true);
});

test('旧服务兼容：缺少 queueMetrics 或队列字段时不报错，显示明确占位', async () => {
  const h = makeHarness(() => ({ ok: true, data: baseStatus(), startedAt: 1 }));
  const res = await h.exports.refresh();
  assert.equal(res.ok, true);
  for (const prefix of ['queuePrompt', 'queueSend']) {
    assert.equal(h.text(prefix + 'Backlog'), '—');
    assert.equal(h.text(prefix + 'Running'), '—');
    assert.equal(h.text(prefix + 'Failed'), '—');
    assert.equal(h.text(prefix + 'WaitP95'), '暂无');
    assert.equal(h.text(prefix + 'ExecP95'), '暂无');
    assert.equal(h.text(prefix + 'WaitSamples'), '');
    assert.equal(h.text(prefix + 'ExecSamples'), '');
  }
  assert.match(h.text('queueMetricsHint'), /旧版桥接未上报队列指标/);
  assert.equal(h.text('statusText'), 'DSH 已连接');
  assert.equal(h.el('metricDsh').textContent, '已连接');
  assert.equal(h.el('queueStale').hidden, true);

  const partial = { queues: { 'message-prompt': { backlog: 5, running: 1, failed: 0, waitingMs: { p95: 12, samples: 1 }, executionMs: { p95: 34, samples: 1 } } } };
  const h2 = makeHarness(() => ({ ok: true, data: baseStatus({ queueMetrics: partial }), startedAt: 1 }));
  assert.equal((await h2.exports.refresh()).ok, true);
  assert.equal(h2.text('queuePromptBacklog'), '5');
  assert.equal(h2.text('queuePromptWaitP95'), '12 ms');
  assert.equal(h2.text('queueSendBacklog'), '—');
  assert.equal(h2.text('queueSendExecP95'), '暂无');
  assert.match(h2.text('queueMetricsHint'), /随状态同步更新/);
});

test('状态过期：保留上次队列数据并明确标示过期，恢复后清除过期标记', async () => {
  const h = makeHarness((n) => {
    if (n === 1) return { ok: true, data: baseStatus({ queueMetrics: fullQueueMetrics() }), startedAt: 1 };
    if (n === 2 || n === 3) return { ok: false, error: new Error('synthetic offline'), startedAt: n };
    const next = fullQueueMetrics();
    next.queues['message-prompt'].backlog = 7;
    next.queues['message-prompt'].waitingMs = { p95: 80, samples: 3 };
    return { ok: true, data: baseStatus({ queueMetrics: next }), startedAt: n };
  });
  assert.equal((await h.exports.refresh()).ok, true);
  assert.equal(h.el('queueStale').hidden, true);
  assert.equal(h.text('queuePromptBacklog'), '3');

  const failed = await h.exports.refresh();
  assert.equal(failed.ok, false);
  assert.equal(h.el('queueStale').hidden, false);
  assert.equal(h.text('queuePromptBacklog'), '3');
  assert.equal(h.text('queuePromptWaitP95'), '250 ms');
  assert.equal(h.text('queueSendExecP95'), '暂无');
  assert.match(h.text('queueMetricsHint'), /状态可能已过期/);
  assert.match(h.text('queueMetricsHint'), /clock\(/);
  assert.match(h.text('statusText'), /状态已过期/);
  assert.equal(h.el('connectionAlert').hidden, false);

  assert.equal((await h.exports.refresh()).ok, false);
  assert.equal(h.el('queueStale').hidden, false);
  assert.equal(h.text('queuePromptBacklog'), '3');

  assert.equal((await h.exports.refresh()).ok, true);
  assert.equal(h.el('queueStale').hidden, true);
  assert.equal(h.text('queuePromptBacklog'), '7');
  assert.equal(h.text('queuePromptWaitP95'), '80 ms');
  assert.match(h.text('queueMetricsHint'), /随状态同步更新/);
});

test('首次状态失败：队列指标显示未知占位并标示过期，不抛错', async () => {
  const h = makeHarness(() => ({ ok: false, error: new Error('synthetic offline'), startedAt: 1 }));
  const res = await h.exports.refresh();
  assert.equal(res.ok, false);
  assert.equal(h.el('queueStale').hidden, false);
  assert.equal(h.text('queuePromptBacklog'), '—');
  assert.equal(h.text('queueSendRunning'), '—');
  assert.equal(h.text('queuePromptWaitP95'), '暂无');
  assert.equal(h.text('queueSendExecP95'), '暂无');
  assert.match(h.text('queueMetricsHint'), /尚未成功读取运行状态/);
  assert.equal(h.text('statusText'), '无法连接桥接服务');
});

test('无新增请求且只用 textContent：刷新只轮询一次 /api/status，队列渲染不调用 api', async () => {
  const h = makeHarness(() => ({ ok: true, data: baseStatus({ queueMetrics: fullQueueMetrics() }), startedAt: 1 }));
  await h.exports.refresh();
  assert.equal(h.apiCalls, 0);
  assert.deepEqual(h.sharedCalls, ['/api/status']);
  assert.ok(h.textWrites > 0);
  assert.equal(h.innerHtmlWrites, 0);
  const src = fs.readFileSync(OVERVIEW_JS, 'utf8');
  const start = src.indexOf('// 队列监控：只读');
  const end = src.indexOf('function showConnectionAlert');
  assert.ok(start > 0 && end > start, '队列渲染函数应位于总览脚本中');
  const queueJs = src.slice(start, end);
  assert.equal(queueJs.includes('innerHTML'), false);
  assert.equal(queueJs.includes('fetch('), false);
  assert.equal(queueJs.includes('api('), false);
  assert.equal(queueJs.includes("'/api/"), false);
  assert.equal(queueJs.includes('\"/api/'), false);
  assert.ok(queueJs.includes('textContent'));
  assert.ok(queueJs.includes('message-prompt') && queueJs.includes('message-send'));
});

test('总览视图与样式：队列卡片结构完整、窄屏媒体查询、仅使用主题变量着色', () => {
  const html = fs.readFileSync(OVERVIEW_HTML, 'utf8');
  const css = fs.readFileSync(PANELS_CSS, 'utf8');
  for (const id of QUEUE_IDS) assert.ok(html.includes('id="' + id + '"'), 'overview.html 缺少 #' + id);
  assert.match(html, /<section id="section-queue" data-page="overview" class="card span-all"/);
  const staleTag = html.slice(html.indexOf('id="queueStale"'), html.indexOf('>', html.indexOf('id="queueStale"')));
  assert.ok(staleTag.includes('hidden'), '过期标记默认隐藏');
  for (const label of ['队列监控', '消息处理队列', '消息发送队列', '积压', '运行', '失败', '等待 P95', '执行 P95', 'message-prompt', 'message-send']) {
    assert.ok(html.includes(label), 'overview.html 缺少文案：' + label);
  }
  const start = css.indexOf('/* 队列监控卡片');
  assert.ok(start > 0, 'panels.css 应包含队列监控样式');
  const queueCss = css.slice(start);
  for (const cls of ['.queue-card-head', '.queue-stale', '.queue-grid', '.queue-item', '.queue-title', '.queue-sub', '.queue-stats', '.queue-stat', '.queue-stat.queue-err']) {
    assert.ok(queueCss.includes(cls), 'panels.css 缺少样式：' + cls);
  }
  assert.ok(queueCss.includes('@media'), '队列卡片需要窄屏媒体查询');
  assert.ok(queueCss.includes('max-width:900px') && queueCss.includes('max-width:560px'));
  assert.ok(queueCss.includes('minmax(0,1fr)'), '网格列需允许收缩，避免窄屏溢出');
  assert.ok(queueCss.includes('var(--card-border)') && queueCss.includes('var(--surface-subtle)') && queueCss.includes('var(--warn-bg)') && queueCss.includes('var(--err)'));
  assert.equal(queueCss.includes('#'), false, '队列样式不应硬编码十六进制颜色');
  assert.equal(queueCss.includes('rgb('), false, '队列样式不应硬编码 rgb 颜色');
});
