// 本地 Chrome/CDP 探测小工具：HTTP JSON 请求与 DevTools 目标轮询。
// 仅基于 node:http，请求失败或响应不是 JSON 时返回 null。

import http from 'node:http';

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function httpJson(url, timeoutMs = 3000) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    let req;
    try {
      req = http.get(url, { timeout: timeoutMs }, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { body += chunk; });
        res.on('end', () => {
          try { finish(JSON.parse(body)); } catch { finish(null); }
        });
        res.on('error', () => finish(null));
        res.on('aborted', () => finish(null));
      });
    } catch {
      finish(null);
      return;
    }
    req.on('timeout', () => {
      try { req.destroy(); } catch {}
      finish(null);
    });
    req.on('error', () => finish(null));
  });
}

export async function waitDevtoolsTarget(port, deadline, { probeTimeoutMs = 1500, intervalMs = 250, emptyValue = null } = {}) {
  let target = emptyValue;
  while (Date.now() < deadline) {
    const list = await httpJson(`http://127.0.0.1:${port}/json/list`, probeTimeoutMs);
    if (Array.isArray(list)) {
      target = list.find((item) => item && item.type === 'page' && item.webSocketDebuggerUrl) ?? emptyValue;
      if (target !== emptyValue) break;
    }
    await sleep(Math.max(10, Math.min(intervalMs, deadline - Date.now())));
  }
  return target;
}

// 页面探测返回整个目标对象，WebSocket 构造器只接收其中的地址。
export async function waitDevtoolsUrl(port, deadline, opts) {
  const target = await waitDevtoolsTarget(port, deadline, opts);
  return typeof target?.webSocketDebuggerUrl === 'string' ? target.webSocketDebuggerUrl : '';
}
