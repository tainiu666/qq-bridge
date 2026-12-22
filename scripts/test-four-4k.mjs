#!/usr/bin/env node
// 离线行为回归：7799 控制台的「完整控制台」点击 → 桌面登录页用登录码兑换 → 加载完整控制台。
// 只使用 Node 内置库；读取冻结的 scripts/console-7799/poll.js 与 public/console-login.html，
// 在 vm 中配合模拟 DOM/存储/定时器/Abort 与合成 fetch 执行，不访问任何真实服务。

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const POLL_PATH = path.join(ROOT, 'scripts/console-7799/poll.js');
const LOGIN_PATH = path.join(ROOT, 'public/console-login.html');
const POLL_SOURCE = readFileSync(POLL_PATH, 'utf8');
const LOGIN_HTML = readFileSync(LOGIN_PATH, 'utf8');
const LOGIN_SCRIPT = (() => {
  const match = LOGIN_HTML.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(match, 'console-login.html 中应有可执行的内联脚本');
  return match[1];
})();

const PROOF = '0123456789abcdef'.repeat(4);
const REDEEM_CODE = 'fedcba9876543210'.repeat(4);
const LAUNCH_SESSION = 'synthetic-launch-session-0123456789';
const TOKEN = 'synthetic_console_token_0123456789';
const DEFAULT_PORT = 7801;
const LINK_HREF = 'http://127.0.0.1:7799/desktop-console';
const FULL_HTML = '<!doctype html><html><body><h1>完整控制台（合成）</h1></body></html>';

let passed = 0;
const failures = [];

async function test(name, fn) {
  try {
    await fn();
    passed++;
    process.stdout.write('ok - ' + name + '\n');
  } catch (error) {
    failures.push({ name, error });
    process.stdout.write('not ok - ' + name + '\n');
    process.stderr.write(String(error && error.stack ? error.stack : error) + '\n');
  }
}

async function settle(turns = 6) {
  for (let i = 0; i < turns; i++) {
    await new Promise(resolve => setImmediate(resolve));
  }
}

async function waitFor(predicate, label, timeoutMs = 2000) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('等待超时：' + label);
    await new Promise(resolve => setImmediate(resolve));
  }
}

function headerOf(call, name) {
  const headers = call.options && call.options.headers ? call.options.headers : {};
  const target = String(name).toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === target) return headers[key];
  }
  return undefined;
}

function makeResponse(status, body, headers = {}) {
  const normalized = new Map();
  for (const [key, value] of Object.entries(headers)) normalized.set(key.toLowerCase(), String(value));
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get(name) {
        const key = String(name).toLowerCase();
        return normalized.has(key) ? normalized.get(key) : null;
      },
    },
    async text() { return text; },
    async json() { return JSON.parse(text); },
  };
}

function jsonResponse(status, value, headers = {}) {
  return makeResponse(status, value, { 'content-type': 'application/json', ...headers });
}

function htmlResponse(status, html, headers = {}) {
  return makeResponse(status, html, { 'content-type': 'text/html; charset=utf-8', ...headers });
}

function createBackend(routes = {}) {
  const calls = [];
  const defaults = {
    '/api/state': () => jsonResponse(200, { at: 1700000000000, operation: null, restart: null, dsh: null }),
    '/api/logs': () => jsonResponse(200, { logs: [] }),
    '/api/launch': (call) => {
      if (call.method !== 'POST' || headerOf(call, 'content-type') !== 'application/json' ||
          call.options.body !== '{}' || headerOf(call, 'x-launch-proof') !== PROOF) {
        return jsonResponse(401, { error: '启动凭据无效' });
      }
      return jsonResponse(200, { session: LAUNCH_SESSION });
    },
    '/api/full-console': (call) => {
      if (call.method !== 'POST' || headerOf(call, 'content-type') !== 'application/json' || call.options.body !== '{}') {
        return jsonResponse(400, { error: '请求格式错误' });
      }
      const session = headerOf(call, 'x-launch-session');
      const token = headerOf(call, 'x-console-token');
      if (session !== LAUNCH_SESSION && token !== TOKEN) {
        return jsonResponse(401, { error: '缺少有效凭据' });
      }
      return jsonResponse(200, { port: DEFAULT_PORT, code: REDEEM_CODE });
    },
    '/api/console/desktop-login/redeem': (call) => {
      if (call.method !== 'POST' || headerOf(call, 'content-type') !== 'application/json' ||
          call.options.body !== '{}' || headerOf(call, 'x-console-login') !== REDEEM_CODE) {
        return jsonResponse(401, { error: '登录码无效或已过期' });
      }
      return jsonResponse(200, { token: TOKEN });
    },
    '/': (call) => {
      if ((call.options.method || 'GET') !== 'GET') return jsonResponse(405, { error: '仅支持 GET' });
      if (headerOf(call, 'x-console-token') !== TOKEN) return jsonResponse(401, { error: 'unauthorized' });
      return htmlResponse(200, FULL_HTML);
    },
  };
  const handlers = { ...defaults, ...routes };
  async function fetch(url, options = {}) {
    const route = new URL(String(url), 'http://127.0.0.1:7799').pathname;
    const call = { url: String(url), route, options, method: options.method || 'GET' };
    calls.push(call);
    const handler = handlers[route];
    if (!handler) return jsonResponse(404, { error: '未模拟的请求：' + route });
    return handler(call, defaults[route]);
  }
  return {
    calls,
    fetch,
    to(route) { return calls.filter(call => call.route === route); },
  };
}

function createStorage(initial = {}) {
  const data = new Map(Object.entries(initial));
  const operations = [];
  return {
    operations,
    getItem(key) {
      operations.push({ op: 'get', key });
      return data.has(key) ? data.get(key) : null;
    },
    setItem(key, value) {
      operations.push({ op: 'set', key, value: String(value) });
      data.set(key, String(value));
    },
    removeItem(key) {
      operations.push({ op: 'remove', key });
      data.delete(key);
    },
    clear() {
      operations.push({ op: 'clear' });
      data.clear();
    },
    snapshot() {
      return Object.fromEntries(data);
    },
  };
}

function createElement(tagName, options = {}) {
  const listeners = new Map();
  const attributes = new Map();
  const classList = {
    _set: new Set(),
    add(...names) { for (const name of names) this._set.add(name); },
    remove(...names) { for (const name of names) this._set.delete(name); },
    contains(name) { return this._set.has(name); },
    toggle(name, force) {
      const enable = force === undefined ? !this._set.has(name) : Boolean(force);
      if (enable) this._set.add(name); else this._set.delete(name);
      return enable;
    },
  };
  const element = {
    tagName: String(tagName).toUpperCase(),
    id: options.id || '',
    hidden: Boolean(options.hidden),
    disabled: false,
    checked: Boolean(options.checked),
    value: options.value || '',
    textContent: options.textContent || '',
    className: '',
    classList,
    dataset: {},
    style: {},
    title: '',
    open: false,
    returnValue: '',
    href: options.href || '',
    onclick: null,
    addEventListener(type, listener, opts) {
      const list = listeners.get(type) || [];
      list.push({ listener, once: Boolean(opts && opts.once) });
      listeners.set(type, list);
    },
    removeEventListener(type, listener) {
      const list = listeners.get(type) || [];
      listeners.set(type, list.filter(entry => entry.listener !== listener));
    },
    dispatchEvent(event) {
      const list = [...(listeners.get(event.type) || [])];
      for (const entry of list) {
        if (entry.once) this.removeEventListener(event.type, entry.listener);
        entry.listener.call(this, event);
      }
      return true;
    },
    setAttribute(name, value) { attributes.set(String(name), String(value)); },
    getAttribute(name) { return attributes.has(String(name)) ? attributes.get(String(name)) : null; },
    hasAttribute(name) { return attributes.has(String(name)); },
    focus() {},
    blur() {},
    select() {},
    showModal() { this.open = true; },
    close(result) {
      this.open = false;
      if (result !== undefined) this.returnValue = String(result);
      this.dispatchEvent({ type: 'close', target: this, currentTarget: this });
    },
    click() {
      if (this.disabled) return undefined;
      const event = {
        type: 'click',
        target: this,
        currentTarget: this,
        preventDefault() {},
        stopPropagation() {},
      };
      if (typeof this.onclick === 'function') return this.onclick(event);
      return this.dispatchEvent(event);
    },
    getBoundingClientRect() {
      return { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 };
    },
    appendChild(child) { return child; },
    removeChild(child) { return child; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
  };
  if (options.className) {
    for (const name of options.className.split(/\s+/).filter(Boolean)) classList.add(name);
  }
  return element;
}

function createDocument(options = {}) {
  const elements = options.elements || new Map();
  const actionButtons = options.actionButtons || [];
  const listeners = new Map();
  const written = [];
  const writeOrder = [];
  const document = {
    hidden: false,
    writeCalls: written,
    writeOrder,
    openCalls: 0,
    closeCalls: 0,
    addEventListener(type, listener) {
      const list = listeners.get(type) || [];
      list.push(listener);
      listeners.set(type, list);
    },
    removeEventListener(type, listener) {
      const list = listeners.get(type) || [];
      listeners.set(type, list.filter(fn => fn !== listener));
    },
    dispatchEvent(event) {
      const list = [...(listeners.get(event.type) || [])];
      for (const listener of list) listener.call(document, event);
      return true;
    },
    querySelector(selector) {
      if (elements.has(selector)) return elements.get(selector);
      if (selector === '.actions button') return actionButtons;
      if (selector === '.actions') return createElement('div');
      if (options.autoCreateIds && /^#[A-Za-z0-9_-]+$/.test(selector)) {
        const element = createElement('div', { id: selector.slice(1) });
        elements.set(selector, element);
        return element;
      }
      return null;
    },
    querySelectorAll(selector) {
      if (selector === '.actions button') return actionButtons;
      return [];
    },
    getElementById(id) { return document.querySelector('#' + id); },
    open() {
      document.openCalls++;
      writeOrder.push('open');
    },
    write(html) {
      written.push(String(html));
      writeOrder.push('write');
    },
    close() {
      document.closeCalls++;
      writeOrder.push('close');
    },
  };
  return document;
}

function makeLocation(href) {
  const parsed = new URL(href);
  const location = {
    href: parsed.href,
    origin: parsed.origin,
    protocol: parsed.protocol,
    host: parsed.host,
    hostname: parsed.hostname,
    port: parsed.port,
    pathname: parsed.pathname,
    search: parsed.search,
    hash: parsed.hash,
    assignedTargets: [],
    replacedTargets: [],
    assign(target) { location.assignedTargets.push(String(target)); },
    replace(target) { location.replacedTargets.push(String(target)); },
    reload() {},
  };
  return location;
}

function createHistory(location) {
  const calls = [];
  function apply(rawUrl) {
    if (rawUrl === undefined || rawUrl === null) return;
    const parsed = new URL(String(rawUrl), location.href);
    location.href = parsed.href;
    location.origin = parsed.origin;
    location.protocol = parsed.protocol;
    location.host = parsed.host;
    location.hostname = parsed.hostname;
    location.port = parsed.port;
    location.pathname = parsed.pathname;
    location.search = parsed.search;
    location.hash = parsed.hash;
  }
  return {
    calls,
    replaceState(state, title, url) {
      calls.push({ method: 'replaceState', state, title, url });
      apply(url);
    },
    pushState(state, title, url) {
      calls.push({ method: 'pushState', state, title, url });
      apply(url);
    },
  };
}

function createTimers() {
  let nextId = 0;
  const timeouts = new Map();
  const intervals = new Map();
  return {
    timeouts,
    intervals,
    setTimeout(fn, ms, ...args) {
      const id = ++nextId;
      timeouts.set(id, { fn, ms, args });
      return id;
    },
    clearTimeout(id) { timeouts.delete(id); },
    setInterval(fn, ms, ...args) {
      const id = ++nextId;
      intervals.set(id, { fn, ms, args });
      return id;
    },
    clearInterval(id) { intervals.delete(id); },
  };
}

function createAbortImpl() {
  class AbortController {
    constructor() {
      this.signal = { aborted: false, reason: undefined, timeoutMs: null };
    }
    abort(reason) {
      if (this.signal.aborted) return;
      this.signal.aborted = true;
      this.signal.reason = reason;
    }
  }
  const AbortSignal = {
    timeout(ms) {
      return { aborted: false, reason: undefined, timeoutMs: ms };
    },
  };
  return { AbortController, AbortSignal };
}

function createPollPage(options = {}) {
  const url = options.url || 'http://127.0.0.1:7799/';
  const localStorage = createStorage(options.local || {});
  const sessionStorage = createStorage(options.session || {});
  const location = makeLocation(url);
  const history = createHistory(location);
  const timers = createTimers();
  const abort = createAbortImpl();
  const fullLink = createElement('a', { id: 'fullConsole', href: options.linkHref || LINK_HREF });
  const elements = new Map([['#fullConsole', fullLink]]);
  const actionButtons = ['start', 'stop', 'restartFull', 'restart', 'dshStart', 'dshRestart', 'dshPause', 'dshResume']
    .map(action => {
      const button = createElement('button');
      button.dataset.action = action;
      return button;
    });
  const document = createDocument({ elements, actionButtons, autoCreateIds: true });
  const opened = [];
  const window = {
    open(target, features) {
      const record = { args: [target, features], tab: null };
      opened.push(record);
      if (options.blockWindowOpen) return null;
      const tab = {
        opener: 'sentinel',
        closed: false,
        location: makeLocation('about:blank'),
        close() { tab.closed = true; },
      };
      record.tab = tab;
      return tab;
    },
  };
  const toasts = [];
  const renderCalls = [];
  const fetch = options.fetch || (async () => jsonResponse(200, {}));
  const sandbox = {
    document,
    window,
    location,
    history,
    localStorage,
    sessionStorage,
    fetch,
    AbortController: abort.AbortController,
    AbortSignal: abort.AbortSignal,
    URL,
    URLSearchParams,
    console,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    setInterval: timers.setInterval,
    clearInterval: timers.clearInterval,
    $: selector => document.querySelector(selector),
    lastRenderedState: null,
    pendingOperation: null,
    restartRunning: false,
    pendingRestartAttempt: null,
    pendingRestartSince: 0,
    render(data) { renderCalls.push(data); sandbox.lastRenderedState = data; },
    updateLogs() {},
    showLogError() {},
    showSummary() {},
    toast(message, ms) { toasts.push({ message, ms }); },
    fmtClock(value) { return String(value); },
    operationWaitState() { return { waiting: false, timedOut: false }; },
    operationMatches() { return true; },
    renderDsh() {},
    renderOperation() {},
    renderRestart() {},
    tickRestartWait() {},
  };
  const context = vm.createContext(sandbox);
  function run() {
    new vm.Script(POLL_SOURCE, { filename: 'scripts/console-7799/poll.js' }).runInContext(context);
  }
  return {
    sandbox, context, document, location, history, localStorage, sessionStorage, fetch, timers,
    opened, fullLink, toasts, renderCalls, run,
  };
}

function createLoginPage(options = {}) {
  const url = options.url || ('http://127.0.0.1:' + DEFAULT_PORT + '/');
  const localStorage = createStorage(options.local || {});
  const sessionStorage = createStorage(options.session || {});
  const location = makeLocation(url);
  const history = createHistory(location);
  const timers = createTimers();
  const abort = createAbortImpl();
  const form = createElement('form');
  form.hidden = true;
  const input = createElement('input', { id: 'token' });
  const remember = createElement('input', { id: 'remember', checked: options.remember !== false });
  const message = createElement('p', { id: 'message', textContent: '正在验证登录状态…' });
  const button = createElement('button');
  const elements = new Map([
    ['form', form],
    ['#token', input],
    ['#remember', remember],
    ['#message', message],
    ['button', button],
  ]);
  const document = createDocument({ elements });
  const window = {};
  const fetch = options.fetch || (async () => jsonResponse(200, {}));
  const sandbox = {
    document,
    window,
    location,
    history,
    localStorage,
    sessionStorage,
    fetch,
    AbortController: abort.AbortController,
    AbortSignal: abort.AbortSignal,
    URL,
    URLSearchParams,
    console,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    setInterval: timers.setInterval,
    clearInterval: timers.clearInterval,
  };
  const context = vm.createContext(sandbox);
  function run() {
    new vm.Script(LOGIN_SCRIPT, { filename: 'public/console-login.html' }).runInContext(context);
  }
  async function runAndSettle(label = '登录页脚本完成') {
    run();
    await waitFor(() => document.writeCalls.length > 0 || form.hidden === false, label);
    await settle();
  }
  return {
    sandbox, context, document, location, history, localStorage, sessionStorage, fetch, timers,
    window, form, input, remember, message, button, run, runAndSettle,
  };
}

const targetUrl = 'http://127.0.0.1:' + DEFAULT_PORT + '/#desktop=' + REDEEM_CODE;
await test('hidden idle console skips polling and resumes on visibility', async () => {
  const backend = createBackend();
  const poll = createPollPage({ fetch: backend.fetch });
  poll.document.hidden = true;
  poll.run();
  assert.equal(backend.to('/api/state').length, 0);
  assert.equal(backend.to('/api/logs').length, 0);
  assert.equal(vm.runInContext('pollDelay()', poll.context), 60000);
  poll.sandbox.pendingOperation = { action: 'start' };
  assert.equal(vm.runInContext('pollDelay()', poll.context), 5000);
  poll.sandbox.pendingOperation = null;
  poll.document.hidden = false;
  poll.document.dispatchEvent({ type: 'visibilitychange' });
  await waitFor(() => poll.renderCalls.length === 1, 'resume console');
  assert.equal(vm.runInContext('pollDelay()', poll.context), 5000);
  assert.equal(vm.runInContext('lastActivity -= 61000; pollDelay()', poll.context), 15000);
  assert.equal(backend.to('/api/state').length, 1);
  assert.equal(backend.to('/api/logs').length, 1);
});

const redeemedFailureText = '登录码失效，请回到小肥鱼控制台重新点击「完整控制台」。';

await test('端到端：7799 点击完整控制台 → 桌面登录页兑换 → 写入完整控制台 HTML', async () => {
  const backend = createBackend();
  const poll = createPollPage({
    url: 'http://127.0.0.1:7799/#launch=' + PROOF,
    fetch: backend.fetch,
  });
  poll.run();
  await waitFor(() => backend.to('/api/launch').length === 1, '7799 兑换 launch 凭据');
  await waitFor(() => poll.sessionStorage.getItem('fullConsoleSession') === LAUNCH_SESSION, '保存 launch 会话');
  assert.equal(poll.location.hash, '', 'launch 凭据处理后会清掉地址栏 hash');
  assert.deepEqual(poll.history.calls.map(call => call.url), ['/']);
  const launchCall = backend.to('/api/launch')[0];
  assert.equal(launchCall.method, 'POST');
  assert.equal(headerOf(launchCall, 'content-type'), 'application/json');
  assert.equal(headerOf(launchCall, 'x-launch-proof'), PROOF);
  assert.equal(launchCall.options.body, '{}');

  assert.equal(typeof poll.fullLink.onclick, 'function', 'poll.js 应注册 #fullConsole 点击处理器');
  await poll.fullLink.click();

  assert.equal(poll.opened.length, 1, '应只打开一个新标签');
  assert.deepEqual(poll.opened[0].args, ['about:blank', '_blank']);
  const tab = poll.opened[0].tab;
  assert.ok(tab);
  assert.equal(tab.opener, null, '新标签必须断开 opener');
  assert.equal(tab.closed, false);
  assert.equal(tab.location.replacedTargets.length, 1);
  const target = tab.location.replacedTargets[0];
  assert.equal(target, targetUrl);

  const fullConsoleCalls = backend.to('/api/full-console');
  assert.equal(fullConsoleCalls.length, 1);
  const fullCall = fullConsoleCalls[0];
  assert.equal(fullCall.method, 'POST');
  assert.equal(headerOf(fullCall, 'content-type'), 'application/json');
  assert.equal(headerOf(fullCall, 'x-launch-session'), LAUNCH_SESSION);
  assert.equal(headerOf(fullCall, 'x-console-token'), undefined);
  assert.equal(fullCall.options.cache, 'no-store');
  assert.equal(fullCall.options.body, '{}');

  // 把点击得到的 target 原样作为桌面登录页地址载入，验证兑换与加载完整控制台。
  const login = createLoginPage({ url: target, fetch: backend.fetch });
  await login.runAndSettle('桌面登录页兑换完成');

  assert.equal(login.document.openCalls, 1);
  assert.equal(login.document.closeCalls, 1);
  assert.deepEqual(login.document.writeOrder, ['open', 'write', 'close']);
  assert.deepEqual(login.document.writeCalls, [FULL_HTML]);
  assert.equal(login.history.calls[0].url, '/', '桌面登录页先清掉 #desktop= 登录码');
  assert.equal(login.location.hash, '');
  assert.equal(login.form.hidden, true, '兑换成功时不再展示登录表单');
  assert.equal(login.window.__qqConsoleToken, '', '记住令牌时页面脚本清空仅窗口令牌');
  assert.deepEqual(login.localStorage.snapshot(), { consoleToken: TOKEN });

  const redeemCalls = backend.to('/api/console/desktop-login/redeem');
  assert.equal(redeemCalls.length, 1);
  const redeemCall = redeemCalls[0];
  assert.equal(redeemCall.method, 'POST');
  assert.equal(headerOf(redeemCall, 'content-type'), 'application/json');
  assert.equal(headerOf(redeemCall, 'x-console-login'), REDEEM_CODE);
  assert.equal(redeemCall.options.body, '{}');
  assert.equal(redeemCall.options.cache, 'no-store');
  assert.equal(redeemCall.options.redirect, 'error');
  assert.equal(redeemCall.options.signal.timeoutMs, 5000);

  const consoleCalls = backend.to('/');
  assert.equal(consoleCalls.length, 1);
  const consoleCall = consoleCalls[0];
  assert.equal(consoleCall.method, 'GET');
  assert.equal(headerOf(consoleCall, 'x-console-token'), TOKEN);
  assert.equal(consoleCall.options.cache, 'no-store');
  assert.equal(consoleCall.options.redirect, 'error');
  assert.equal(consoleCall.options.signal.timeoutMs, 10000);

  const flowOrder = backend.calls
    .map(call => call.route)
    .filter(route => ['/api/launch', '/api/full-console', '/api/console/desktop-login/redeem', '/'].includes(route));
  assert.deepEqual(flowOrder, ['/api/launch', '/api/full-console', '/api/console/desktop-login/redeem', '/']);
});

await test('7799：已有 fullConsoleSession 时直接使用会话，不再请求 /api/launch', async () => {
  const backend = createBackend();
  const poll = createPollPage({
    session: { fullConsoleSession: LAUNCH_SESSION },
    fetch: backend.fetch,
  });
  poll.run();
  await settle();
  await poll.fullLink.click();
  assert.equal(backend.to('/api/launch').length, 0);
  assert.equal(backend.to('/api/full-console').length, 1);
  const call = backend.to('/api/full-console')[0];
  assert.equal(headerOf(call, 'x-launch-session'), LAUNCH_SESSION);
  assert.equal(headerOf(call, 'x-console-token'), undefined);
  assert.equal(poll.opened[0].tab.location.replacedTargets[0], targetUrl);
});

await test('7799：同时存在会话与本地令牌时两个请求头都发送', async () => {
  const backend = createBackend();
  const poll = createPollPage({
    session: { fullConsoleSession: LAUNCH_SESSION },
    local: { consoleToken: TOKEN },
    fetch: backend.fetch,
  });
  poll.run();
  await settle();
  await poll.fullLink.click();
  const call = backend.to('/api/full-console')[0];
  assert.ok(call);
  assert.equal(headerOf(call, 'x-launch-session'), LAUNCH_SESSION);
  assert.equal(headerOf(call, 'x-console-token'), TOKEN);
  assert.equal(poll.opened[0].tab.location.replacedTargets[0], targetUrl);
});

await test('7799：只有本地 consoleToken 时也能换取完整控制台登录码', async () => {
  const backend = createBackend();
  const poll = createPollPage({
    local: { consoleToken: TOKEN },
    fetch: backend.fetch,
  });
  poll.run();
  await settle();
  await poll.fullLink.click();
  const calls = backend.to('/api/full-console');
  assert.equal(calls.length, 1);
  assert.equal(headerOf(calls[0], 'x-console-token'), TOKEN);
  assert.equal(headerOf(calls[0], 'x-launch-session'), undefined);
  assert.equal(poll.opened[0].tab.location.replacedTargets[0], targetUrl);
});

await test('7799：launch 凭据兑换失败时不写会话，但本地令牌仍可打开完整控制台', async () => {
  const backend = createBackend({
    '/api/launch': () => jsonResponse(401, { error: '启动凭据已失效' }),
  });
  const poll = createPollPage({
    url: 'http://127.0.0.1:7799/#launch=' + PROOF,
    local: { consoleToken: TOKEN },
    fetch: backend.fetch,
  });
  poll.run();
  await settle();
  await poll.fullLink.click();
  assert.equal(backend.to('/api/launch').length, 1);
  assert.equal(poll.sessionStorage.snapshot().fullConsoleSession, undefined);
  const full = backend.to('/api/full-console');
  assert.equal(full.length, 1);
  assert.equal(headerOf(full[0], 'x-console-token'), TOKEN);
  assert.equal(headerOf(full[0], 'x-launch-session'), undefined);
  assert.equal(poll.opened[0].tab.location.replacedTargets[0], targetUrl);
});

await test('7799：/api/full-console 返回 401 时回退原始链接且不提示', async () => {
  const backend = createBackend({
    '/api/full-console': () => jsonResponse(401, { error: '登录态失效' }),
  });
  const poll = createPollPage({
    session: { fullConsoleSession: LAUNCH_SESSION },
    fetch: backend.fetch,
  });
  poll.run();
  await settle();
  await poll.fullLink.click();
  const tab = poll.opened[0].tab;
  assert.equal(tab.closed, false);
  assert.deepEqual(tab.location.replacedTargets, [LINK_HREF]);
  assert.deepEqual(poll.toasts, []);
});

await test('7799：/api/full-console 非 401 失败时关闭新标签并提示', async () => {
  const backend = createBackend({
    '/api/full-console': () => jsonResponse(500, { error: '模拟控制台故障' }),
  });
  const poll = createPollPage({
    session: { fullConsoleSession: LAUNCH_SESSION },
    fetch: backend.fetch,
  });
  poll.run();
  await settle();
  await poll.fullLink.click();
  const tab = poll.opened[0].tab;
  assert.equal(tab.closed, true);
  assert.deepEqual(tab.location.replacedTargets, []);
  assert.deepEqual(poll.toasts, [{ message: '模拟控制台故障', ms: 6000 }]);
});

await test('7799：完整控制台返回非法端口或登录码时保留原始链接', async () => {
  const cases = [
    { port: '7801', code: REDEEM_CODE },
    { port: DEFAULT_PORT, code: REDEEM_CODE.toUpperCase() },
    { port: 7801.5, code: REDEEM_CODE },
    { port: DEFAULT_PORT, code: REDEEM_CODE.slice(0, 63) },
  ];
  for (const payload of cases) {
    const backend = createBackend({
      '/api/full-console': () => jsonResponse(200, payload),
    });
    const poll = createPollPage({
      session: { fullConsoleSession: LAUNCH_SESSION },
      fetch: backend.fetch,
    });
    poll.run();
    await settle();
    await poll.fullLink.click();
    const tab = poll.opened[0].tab;
    assert.deepEqual(tab.location.replacedTargets, [LINK_HREF], '非法返回：' + JSON.stringify(payload));
    assert.equal(tab.closed, false);
    assert.deepEqual(poll.toasts, []);
  }
});

await test('7799：无会话无令牌时不请求 /api/full-console，直接打开原始链接', async () => {
  const backend = createBackend();
  const poll = createPollPage({ fetch: backend.fetch });
  poll.run();
  await settle();
  await poll.fullLink.click();
  assert.equal(backend.to('/api/full-console').length, 0);
  assert.deepEqual(poll.opened[0].tab.location.replacedTargets, [LINK_HREF]);
});

await test('7799：#launch 凭据格式非法时不请求兑换且不写会话', async () => {
  const backend = createBackend();
  const poll = createPollPage({
    url: 'http://127.0.0.1:7799/#launch=not-a-proof',
    fetch: backend.fetch,
  });
  poll.run();
  await settle();
  assert.equal(backend.to('/api/launch').length, 0);
  assert.deepEqual(poll.history.calls.map(call => call.url), ['/']);
  assert.equal(poll.location.hash, '');
  assert.deepEqual(poll.sessionStorage.snapshot(), {});
  await poll.fullLink.click();
  assert.equal(backend.to('/api/full-console').length, 0);
  assert.deepEqual(poll.opened[0].tab.location.replacedTargets, [LINK_HREF]);
});

await test('7799：window.open 被拦截时在当前页跳转完整控制台', async () => {
  const backend = createBackend();
  const poll = createPollPage({
    session: { fullConsoleSession: LAUNCH_SESSION },
    fetch: backend.fetch,
    blockWindowOpen: true,
  });
  poll.run();
  await settle();
  await poll.fullLink.click();
  assert.equal(poll.opened.length, 1);
  assert.equal(poll.opened[0].tab, null);
  assert.deepEqual(poll.location.assignedTargets, [targetUrl]);
});

await test('7799：请求未返回前重复点击被忽略，只开一个标签并发一次请求', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const backend = createBackend();
  const poll = createPollPage({
    session: { fullConsoleSession: LAUNCH_SESSION },
    fetch: async (url, options) => {
      const route = new URL(String(url), 'http://127.0.0.1:7799').pathname;
      const pending = backend.fetch(url, options);
      if (route === '/api/full-console') await gate;
      return pending;
    },
  });
  poll.run();
  await settle();
  const first = poll.fullLink.click();
  await waitFor(() => poll.opened.length === 1, '打开新标签');
  await waitFor(() => backend.to('/api/full-console').length === 1, '首个 full-console 请求已发出');
  const second = poll.fullLink.click();
  await second;
  assert.equal(poll.opened.length, 1);
  assert.equal(backend.to('/api/full-console').length, 1);
  release();
  await first;
  assert.equal(poll.opened.length, 1);
  assert.equal(backend.to('/api/full-console').length, 1);
  assert.equal(poll.opened[0].tab.location.replacedTargets[0], targetUrl);
});

await test('桌面登录页：兑换成功后校验令牌并写入完整控制台 HTML（不记住时令牌只放窗口）', async () => {
  const backend = createBackend();
  const login = createLoginPage({
    url: 'http://127.0.0.1:' + DEFAULT_PORT + '/#desktop=' + REDEEM_CODE,
    remember: false,
    fetch: backend.fetch,
  });
  await login.runAndSettle('兑换并加载完整控制台');
  assert.equal(login.document.openCalls, 1);
  assert.equal(login.document.closeCalls, 1);
  assert.deepEqual(login.document.writeOrder, ['open', 'write', 'close']);
  assert.deepEqual(login.document.writeCalls, [FULL_HTML]);
  assert.equal(login.location.hash, '');
  assert.equal(login.window.__qqConsoleToken, TOKEN);
  assert.equal(login.localStorage.snapshot().consoleToken, undefined);
  assert.equal(login.form.hidden, true);

  const redeem = backend.to('/api/console/desktop-login/redeem');
  assert.equal(redeem.length, 1);
  assert.equal(redeem[0].method, 'POST');
  assert.equal(headerOf(redeem[0], 'content-type'), 'application/json');
  assert.equal(headerOf(redeem[0], 'x-console-login'), REDEEM_CODE);
  assert.equal(redeem[0].options.body, '{}');
  assert.equal(redeem[0].options.cache, 'no-store');
  assert.equal(redeem[0].options.redirect, 'error');
  assert.equal(redeem[0].options.signal.timeoutMs, 5000);

  const root = backend.to('/');
  assert.equal(root.length, 1);
  assert.equal(headerOf(root[0], 'x-console-token'), TOKEN);
  assert.equal(root[0].options.cache, 'no-store');
  assert.equal(root[0].options.redirect, 'error');
  assert.equal(root[0].options.signal.timeoutMs, 10000);
});

await test('桌面登录页：登录码格式非法时不请求兑换接口，直接提示失效', async () => {
  for (const code of ['not-a-code', REDEEM_CODE.toUpperCase(), REDEEM_CODE.slice(0, 63)]) {
    const backend = createBackend();
    const login = createLoginPage({
      url: 'http://127.0.0.1:' + DEFAULT_PORT + '/#desktop=' + code,
      fetch: backend.fetch,
    });
    await login.runAndSettle('非法登录码提示');
    assert.equal(backend.calls.length, 0, '不应发起任何请求：' + code);
    assert.equal(login.form.hidden, false);
    assert.equal(login.message.textContent, redeemedFailureText);
    assert.equal(login.message.classList.contains('error'), true);
    assert.equal(login.button.disabled, false);
    assert.equal(login.input.disabled, false);
    assert.equal(login.document.writeCalls.length, 0);
    assert.deepEqual(login.localStorage.snapshot(), {});
    assert.equal(login.history.calls[0].url, '/');
  }
});

await test('桌面登录页：兑换失败且无已存令牌时显示失效提示', async () => {
  const backend = createBackend({
    '/api/console/desktop-login/redeem': () => jsonResponse(401, { error: '登录码已过期' }),
  });
  const login = createLoginPage({
    url: 'http://127.0.0.1:' + DEFAULT_PORT + '/#desktop=' + REDEEM_CODE,
    fetch: backend.fetch,
  });
  await login.runAndSettle('兑换失败提示');
  assert.equal(backend.to('/api/console/desktop-login/redeem').length, 1);
  assert.equal(backend.to('/').length, 0);
  assert.equal(login.form.hidden, false);
  assert.equal(login.message.textContent, redeemedFailureText);
  assert.equal(login.button.disabled, false);
  assert.equal(login.input.disabled, false);
  assert.equal(login.document.writeCalls.length, 0);
  assert.equal(login.localStorage.snapshot().consoleToken, undefined);
});

await test('桌面登录页：兑换请求抛异常且无已存令牌时仍显示失效提示', async () => {
  const backend = createBackend({
    '/api/console/desktop-login/redeem': () => { throw new Error('模拟断网'); },
  });
  const login = createLoginPage({
    url: 'http://127.0.0.1:' + DEFAULT_PORT + '/#desktop=' + REDEEM_CODE,
    fetch: backend.fetch,
  });
  await login.runAndSettle('兑换网络异常');
  assert.equal(backend.to('/api/console/desktop-login/redeem').length, 1);
  assert.equal(backend.to('/').length, 0);
  assert.equal(login.form.hidden, false);
  assert.equal(login.message.textContent, redeemedFailureText);
  assert.equal(login.document.writeCalls.length, 0);
});

await test('桌面登录页：兑换失败但本地有已存令牌时用已存令牌登录', async () => {
  const backend = createBackend({
    '/api/console/desktop-login/redeem': () => jsonResponse(410, { error: '登录码已被使用' }),
  });
  const login = createLoginPage({
    url: 'http://127.0.0.1:' + DEFAULT_PORT + '/#desktop=' + REDEEM_CODE,
    local: { consoleToken: TOKEN },
    fetch: backend.fetch,
  });
  await login.runAndSettle('已存令牌回退登录');
  assert.equal(backend.to('/api/console/desktop-login/redeem').length, 1);
  const root = backend.to('/');
  assert.equal(root.length, 1);
  assert.equal(headerOf(root[0], 'x-console-token'), TOKEN);
  assert.deepEqual(login.document.writeCalls, [FULL_HTML]);
  assert.equal(login.form.hidden, true);
  assert.deepEqual(login.localStorage.snapshot(), { consoleToken: TOKEN });
});

await test('桌面登录页：兑换返回格式非法的令牌时不请求完整控制台', async () => {
  const badTokens = ['', 'short', 'a'.repeat(15), 'a'.repeat(129), 'valid-but-bad!'];
  for (const bad of badTokens) {
    const backend = createBackend({
      '/api/console/desktop-login/redeem': () => jsonResponse(200, { token: bad }),
    });
    const login = createLoginPage({
      url: 'http://127.0.0.1:' + DEFAULT_PORT + '/#desktop=' + REDEEM_CODE,
      fetch: backend.fetch,
    });
    await login.runAndSettle('非法令牌检查');
    assert.equal(backend.to('/').length, 0, '非法令牌不应请求完整控制台：' + bad);
    assert.equal(login.document.writeCalls.length, 0);
    assert.equal(login.form.hidden, false);
    assert.equal(login.message.textContent, '请检查令牌是否完整。');
    assert.equal(login.localStorage.snapshot().consoleToken, undefined);
    assert.equal(login.window.__qqConsoleToken, undefined);
  }
});

await test('桌面登录页：完整控制台返回 401 时提示令牌无效', async () => {
  const backend = createBackend({
    '/': () => jsonResponse(401, { error: 'unauthorized' }),
  });
  const login = createLoginPage({
    url: 'http://127.0.0.1:' + DEFAULT_PORT + '/#desktop=' + REDEEM_CODE,
    fetch: backend.fetch,
  });
  await login.runAndSettle('完整控制台 401');
  assert.equal(backend.to('/api/console/desktop-login/redeem').length, 1);
  assert.equal(backend.to('/').length, 1);
  assert.equal(login.form.hidden, false);
  assert.equal(login.message.textContent, '令牌无效或已更换，请重新输入。');
  assert.equal(login.button.disabled, false);
  assert.equal(login.input.disabled, false);
  assert.equal(login.document.writeCalls.length, 0);
  assert.equal(login.localStorage.snapshot().consoleToken, undefined);
  assert.equal(login.window.__qqConsoleToken, undefined);
});

await test('桌面登录页：完整控制台非 2xx 或非 HTML 时提示服务不可用', async () => {
  const cases = [
    { name: 'HTTP 500', response: () => htmlResponse(500, FULL_HTML) },
    { name: 'JSON 200', response: () => jsonResponse(200, { ok: true }) },
  ];
  for (const item of cases) {
    const backend = createBackend({ '/': item.response });
    const login = createLoginPage({
      url: 'http://127.0.0.1:' + DEFAULT_PORT + '/',
      local: { consoleToken: TOKEN },
      fetch: backend.fetch,
    });
    await login.runAndSettle(item.name);
    assert.equal(backend.to('/').length, 1);
    assert.equal(login.document.writeCalls.length, 0);
    assert.equal(login.form.hidden, false);
    assert.equal(login.message.textContent, '控制台暂时不可用，请稍后重试。');
  }
});

await test('桌面登录页：完整控制台请求异常时提示连接失败', async () => {
  const backend = createBackend({
    '/': () => { throw new Error('模拟连接失败'); },
  });
  const login = createLoginPage({
    url: 'http://127.0.0.1:' + DEFAULT_PORT + '/',
    local: { consoleToken: TOKEN },
    fetch: backend.fetch,
  });
  await login.runAndSettle('完整控制台网络异常');
  assert.equal(login.form.hidden, false);
  assert.equal(login.message.textContent, '连接失败，请确认桥接正在运行后重试。');
  assert.equal(login.button.disabled, false);
  assert.equal(login.input.disabled, false);
  assert.equal(login.document.writeCalls.length, 0);
});

await test('桌面登录页：无桌面登录码时自动用已存令牌登录，并遵循记住选项', async () => {
  for (const remember of [true, false]) {
    const backend = createBackend();
    const login = createLoginPage({
      url: 'http://127.0.0.1:' + DEFAULT_PORT + '/',
      local: { consoleToken: TOKEN },
      remember,
      fetch: backend.fetch,
    });
    await login.runAndSettle('已存令牌自动登录 remember=' + remember);
    assert.equal(backend.to('/api/console/desktop-login/redeem').length, 0);
    assert.equal(backend.to('/').length, 1);
    assert.equal(headerOf(backend.to('/')[0], 'x-console-token'), TOKEN);
    assert.deepEqual(login.document.writeCalls, [FULL_HTML]);
    assert.equal(login.form.hidden, true);
    if (remember) {
      assert.equal(login.window.__qqConsoleToken, '');
      assert.deepEqual(login.localStorage.snapshot(), { consoleToken: TOKEN });
    } else {
      assert.equal(login.window.__qqConsoleToken, TOKEN);
      assert.equal(login.localStorage.snapshot().consoleToken, undefined);
    }
  }
});

await test('桌面登录页：?token= 旧链接不发起请求并提示重新输入', async () => {
  const backend = createBackend();
  const login = createLoginPage({
    url: 'http://127.0.0.1:' + DEFAULT_PORT + '/?token=old-token',
    fetch: backend.fetch,
  });
  await login.runAndSettle('旧令牌链接提示');
  assert.equal(backend.calls.length, 0);
  assert.equal(login.history.calls[0].url, '/');
  assert.equal(login.location.search, '');
  assert.equal(login.form.hidden, false);
  assert.equal(login.message.textContent, '链接中的令牌无效，请重新输入。');
  assert.equal(login.document.writeCalls.length, 0);
});

if (failures.length) {
  process.stderr.write('\n' + failures.length + ' 个用例失败，' + passed + ' 个通过\n');
  process.exitCode = 1;
} else {
  process.stdout.write('\n全部 ' + passed + ' 个离线用例通过\n');
}
