// Rayburst（aria2 JSON-RPC）直链下载桥接。
// 目标：拿到 http(s) 直链且文件较大时，用 Rayburst 多连接加速；失败由调用方回落原链路。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const RAYBURST_MIN_BYTES = 4 * 1024 * 1024;
export const RAYBURST_RPC_URL = 'http://127.0.0.1:29100/jsonrpc';
const DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36';

export function rayburstConfigPath() {
  if (process.env.QQB_RAYBURST_CONFIG) return process.env.QQB_RAYBURST_CONFIG;
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  return path.join(appData, 'dev.aninsomniacy.rayburst', 'system.json');
}

export function readRayburstSecret(configPath = rayburstConfigPath()) {
  const raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const secret = raw?.['rpc-secret'] ?? raw?.rpcSecret ?? raw?.secret;
  if (!secret) throw new Error('Rayburst 配置缺少 rpc-secret');
  return String(secret);
}

export function shouldUseRayburst(totalBytes, opts = {}) {
  if (opts.enabled === false || process.env.QQB_RAYBURST === '0') return false;
  const min = Number(opts.minBytes ?? process.env.QQB_RAYBURST_MIN_BYTES ?? RAYBURST_MIN_BYTES);
  const threshold = Number.isFinite(min) && min > 0 ? min : RAYBURST_MIN_BYTES;
  return Number(totalBytes || 0) >= threshold;
}

function delay(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

export async function rayburstCall(method, params, opts = {}) {
  if (typeof opts.rpc === 'function') return opts.rpc(method, params);
  const endpoint = opts.endpoint || process.env.QQB_RAYBURST_RPC || RAYBURST_RPC_URL;
  const secret = opts.secret ?? readRayburstSecret(opts.configPath);
  const payload = { jsonrpc: '2.0', id: String(Date.now()), method, params: ['token:' + secret, ...params] };
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(Math.max(1000, Number(opts.rpcTimeoutMs) || 15000)),
  });
  if (!response.ok) throw new Error('Rayburst RPC HTTP ' + response.status);
  const data = await response.json();
  if (data?.error) {
    const error = new Error('Rayburst RPC ' + method + ': ' + String(data.error.message || JSON.stringify(data.error)));
    error.rayburstRpc = true;
    throw error;
  }
  return data?.result;
}

export async function downloadRayburstFile(url, outFile, opts = {}) {
  const source = String(url || '').trim();
  const target = String(outFile || '').trim();
  if (!/^https?:\/\//i.test(source)) throw new Error('Rayburst 只接受 http(s) 直链');
  if (!target) throw new Error('Rayburst 缺少落盘路径');
  const total = Math.floor(Number(opts.totalBytes) || 0);
  const dir = path.dirname(target);
  fs.mkdirSync(dir, { recursive: true });
  for (const stale of [target, target + '.aria2']) { try { fs.unlinkSync(stale); } catch {} }
  const splitDefault = total >= 16 * 1024 * 1024 ? 16 : 8;
  const split = Math.max(1, Math.min(16, Math.floor(Number(opts.split) || splitDefault)));
  const maxConnections = Math.max(1, Math.min(16, Math.floor(Number(opts.maxConnections) || 16)));
  const options = {
    dir,
    out: path.basename(target),
    continue: 'true',
    'allow-overwrite': 'true',
    'auto-file-renaming': 'false',
    split: String(split),
    'max-connection-per-server': String(maxConnections),
    'min-split-size': '1M',
    'max-tries': '10',
    'retry-wait': '5',
    timeout: '30',
    'connect-timeout': '20',
    'user-agent': opts.userAgent || DEFAULT_UA,
    'check-certificate': 'true',
  };
  if (opts.referer) options.referer = String(opts.referer);
  if (Array.isArray(opts.header) && opts.header.length) options.header = opts.header.map(String);
  const gid = await rayburstCall('aria2.addUri', [[source], options], opts);
  if (!gid || typeof gid !== 'string') throw new Error('Rayburst 未返回任务 ID');
  const timeoutMs = Math.max(1000, Number(opts.timeoutMs) || 90000);
  const deadline = Date.now() + timeoutMs;
  let goneCount = 0;
  try {
    while (Date.now() < deadline) {
      await delay(250);
      let status = null;
      let gone = false;
      try {
        status = await rayburstCall('aria2.tellStatus', [gid], opts);
      } catch (error) {
        if (/not found/i.test(String(error?.message || ''))) gone = true;
        else throw error;
      }
      let size = 0;
      try { size = fs.statSync(target).size; } catch {}
      if (status?.status === 'complete') {
        if (!size) throw new Error('Rayburst 回报完成但文件为空');
        if (total > 0 && size !== total) throw new Error(`Rayburst 长度不符：${size}/${total}`);
        return { ok: true, file: target, bytes: size, gid, mode: 'rayburst' };
      }
      if (status?.status === 'error' || status?.status === 'removed') {
        throw new Error('Rayburst 下载失败：' + String(status.errorMessage || status.status));
      }
      if (gone) {
        if (size > 0 && (total > 0 ? size === total : !fs.existsSync(target + '.aria2'))) {
          return { ok: true, file: target, bytes: size, gid, mode: 'rayburst' };
        }
        if (++goneCount >= 4) throw new Error('Rayburst 任务消失且文件不完整');
      } else {
        goneCount = 0;
      }
    }
    throw new Error(`Rayburst 下载超时（${Math.round(timeoutMs / 1000)}s）`);
  } catch (error) {
    try { await rayburstCall('aria2.forceRemove', [gid], opts); } catch {}
    try { await rayburstCall('aria2.removeDownloadResult', [gid], opts); } catch {}
    for (const file of [target, target + '.aria2']) { try { fs.unlinkSync(file); } catch {} }
    throw error;
  }
}

export async function fetchRayburstBuffer(url, totalBytes, opts = {}) {
  const dir = opts.dir || path.join(os.tmpdir(), 'qq-bridge-rayburst');
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `rb-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}${opts.ext || '.mp4'}`);
  try {
    const result = await downloadRayburstFile(url, tmp, { ...opts, totalBytes });
    const buffer = await fs.promises.readFile(tmp);
    if (Number(totalBytes) > 0 && buffer.length !== Number(totalBytes)) throw new Error(`Rayburst 内存长度不符：${buffer.length}/${totalBytes}`);
    return { buffer, bytes: buffer.length, chunks: Math.max(1, Math.min(16, Number(opts.split) || 16)), source: 'rayburst' };
  } finally {
    for (const file of [tmp, tmp + '.aria2']) { try { fs.unlinkSync(file); } catch {} }
  }
}
