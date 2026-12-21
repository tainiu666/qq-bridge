(function () {
  // 登录页通过请求头验证后交接令牌。兼容旧版带令牌的直达链接。
  const qs = new URLSearchParams(location.search);
  const token = qs.get('token');
  let initialToken = window.__qqConsoleToken || '';
  if (token) {
    history.replaceState({}, '', location.pathname + location.hash);
    try { localStorage.setItem('consoleToken', token); initialToken = ''; }
    catch { initialToken = token; }
  }
  window.__qqConsoleToken = initialToken;
})();

function readConsoleToken() {
  try { return localStorage.getItem('consoleToken') || window.__qqConsoleToken || ''; }
  catch { return window.__qqConsoleToken || ''; }
}
function writeConsoleToken(value) {
  window.__qqConsoleToken = String(value || '');
  try {
    if (value) localStorage.setItem('consoleToken', String(value));
    else localStorage.removeItem('consoleToken');
  } catch {}
}

async function api(path, method, body, _retried = 0) {
  const headers = body ? {'content-type':'application/json'} : {};
  const token = readConsoleToken();
  if (token) headers['x-console-token'] = token;
  const res = await fetch(path, { method: method || 'GET', headers, body: body ? JSON.stringify(body) : undefined, cache: 'no-store', credentials: 'same-origin' });
  if (res.status === 401) {
    if (_retried >= 2) {
      writeConsoleToken('');
      throw new Error('未授权');
    }
    const t = prompt('请输入控制台访问令牌：');
    if (t) {
      writeConsoleToken(t.trim());
      return api(path, method, body, _retried + 1);
    }
    writeConsoleToken('');
    throw new Error('未授权');
  }
  // 【2026-12-08】原来直接 res.json()：桥接抛错时可能返回非 JSON（HTML/纯文本），
  // 界面上只剩一行 "Unexpected token '<'"。现在统一成 { ok:false, error }，
  // 调用方原有的 data.ok 判断继续有效，错误里带上 HTTP 状态和服务端原话。
  let text = '';
  try { text = await res.text(); } catch { text = ''; }
  let data = null;
  if (text) { try { data = JSON.parse(text); } catch { data = null; } }
  if (!res.ok) {
    const serverMsg = (data && (data.error || data.message)) || (text ? text.slice(0, 120).replace(/\s+/g, ' ') : '');
    const fields = data && typeof data === 'object' && !Array.isArray(data) ? data : {};
    return { ...fields, ok: false, error: 'HTTP ' + res.status + (serverMsg ? '：' + serverMsg : ''), status: res.status };
  }
  if (data === null) return { ok: false, error: 'HTTP ' + res.status + '：响应不是合法 JSON', status: res.status };
  return data;
}

// ── 共享严格读取：超时 / 非 2xx 当失败 / 防重叠与防反序（2026-12-06）──────
// api() 的历史契约（直接 res.json()）保持原样，既有表单继续用它；
// 仪表盘这类「失败不能当成空数据」的读取统一走 apiRead()。
const CONSOLE_READ_TIMEOUT_MS = 8000;
const consoleRead = {
  status: { last: null, at: 0, error: null, inflight: null, appliedFrom: 0 },
  sessions: { last: null, at: 0, error: null, inflight: null, appliedFrom: 0, rendered: '' },
  pending: { last: null, at: 0, error: null, inflight: null, appliedFrom: 0, rendered: '' },
};

// 同一路只保留一个在途请求。旧实现用「每次调用就 ++seq」判反序，遇上比轮询还慢的响应
// （例如 3 秒轮询 + 4 秒响应）会把每一个成功结果都判成过期，于是永远不更新。
// 现在改成合并：轮询复用同一在途请求，谁等谁就一起拿到那次真实结果。
function consoleReadShared(mod, path, options) {
  if (mod.inflight) return mod.inflight;
  const startedAt = Date.now();
  const task = apiRead(path, options).then(
    (data) => ({ ok: true, data, startedAt }),
    (error) => ({ ok: false, error, startedAt }),
  );
  mod.inflight = task;
  const release = () => { if (mod.inflight === task) mod.inflight = null; };
  task.then(release, release);
  return task;
}

function readErrorText(error) {
  if (!error) return '未知错误';
  if (error.name === 'AbortError' || error.name === 'TimeoutError' || /超时|timeout/i.test(String(error.message || ''))) return '请求无响应（超时）';
  if (error.status === 401) return '未授权（控制台令牌无效或未提供）';
  if (error.status) return 'HTTP ' + error.status + (error.serverMessage ? '：' + error.serverMessage : '');
  return String(error.message || error);
}

function stampClock(ts) {
  const date = new Date(Number(ts) || 0);
  if (!Number.isFinite(date.getTime()) || !ts) return '—';
  return date.toLocaleTimeString('zh-CN', { hour12: false });
}

async function apiRead(path, { timeoutMs = CONSOLE_READ_TIMEOUT_MS, method = 'GET', body, retried = 0 } = {}) {
  const headers = body ? { 'content-type': 'application/json' } : {};
  const token = readConsoleToken();
  if (token) headers['x-console-token'] = token;
  const wait = Math.max(1000, Number(timeoutMs) || CONSOLE_READ_TIMEOUT_MS);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), wait);
  let res;
  try {
    res = await fetch(path, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
      cache: 'no-store',
      credentials: 'same-origin',
    });
  } catch (error) {
    clearTimeout(timer);
    if (error && error.name === 'AbortError') {
      const timeout = new Error('请求超时（' + Math.round(wait / 1000) + ' 秒无响应）');
      timeout.name = 'TimeoutError';
      throw timeout;
    }
    throw error;
  }
  let text = '';
  try { text = await res.text(); } catch { text = ''; }
  clearTimeout(timer);
  let data = null;
  if (text) { try { data = JSON.parse(text); } catch { data = null; } }
  if (res.status === 401 && retried < 2) {
    const input = prompt('请输入控制台访问令牌：');
    if (input) {
      writeConsoleToken(input.trim());
      return apiRead(path, { timeoutMs: wait, method, body, retried: retried + 1 });
    }
    writeConsoleToken('');
  }
  if (!res.ok) {
    const error = new Error('HTTP ' + res.status);
    error.status = res.status;
    error.serverMessage = (data && (data.error || data.message)) || '';
    throw error;
  }
  if (data === null || typeof data !== 'object') {
    const error = new Error('响应不是合法 JSON 对象');
    error.status = res.status;
    throw error;
  }
  return data;
}

// 模块内状态条：区分「首次就失败」和「过期但还有最后成功数据」，并给就地重试。
function setModuleState(id, kind, error, at, retry) {
  const el = document.getElementById(id);
  if (!el) return;
  if (!kind) {
    el.hidden = true;
    el.textContent = '';
    el.className = 'module-state';
    return;
  }
  el.className = 'module-state ' + (kind === 'first' ? 'err' : 'warn');
  const text = (kind === 'first' ? '首次读取失败' : '更新失败')
    + '（' + readErrorText(error) + '）：'
    + (kind === 'first' ? '尚未成功读取过数据，这不等于「没有内容」' : '当前显示 ' + stampClock(at) + ' 的最后成功数据');
  // 轮询失败会每 3 秒进来一次：复用节点、只改文案，别把用户正在点的「重试」按钮重建掉。
  let line = el.querySelector('.module-text');
  if (!line) {
    line = document.createElement('span');
    line.className = 'module-text';
    el.appendChild(line);
  }
  if (line.textContent !== text) line.textContent = text;
  const existing = el.querySelector('button.retry');
  if (typeof retry === 'function') {
    const button = existing || document.createElement('button');
    if (!existing) {
      button.type = 'button';
      button.className = 'small retry';
      button.textContent = '重试';
      el.appendChild(button);
    }
    button.onclick = () => {
      button.disabled = true;
      Promise.resolve().then(retry).finally(() => { button.disabled = false; });
    };
  } else if (existing) {
    existing.remove();
  }
  el.hidden = false;
}

export { api, consoleRead, consoleReadShared, readErrorText, stampClock, writeConsoleToken, setModuleState, apiRead, readConsoleToken };
