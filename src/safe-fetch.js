// 只读 HTTP(S) 安全抓取工具：供 qq-bridge / MCP 共用。
// 设计目标与 mcp-web-search-safe 一致：
// - 仅 http/https
// - 禁止 localhost / .local / 私有 IP / 环回 / 链路本地 / CGNAT 等内网地址
// - 域名先 DNS 解析并检查全部解析结果，避免 DNS rebinding
// - 手动跟随重定向，每一跳重新校验
// - 响应体限量读取，每次请求有包含响应体的总时限
import dns from 'node:dns';
import net from 'node:net';
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { StringDecoder } from 'node:string_decoder';

const dnsLookup = dns.promises.lookup;

// 系统 DNS 被代理软件接管（TUN / fake-ip 模式）时，QQ CDN 之类域名会解析成
// 198.18.0.0/15 的「假地址」：它既不是内网，也不能直接连（必须走代理隧道）。
// 这类结果一律改用 DoH 取真实地址再交给原有校验，避免把整类 QQ 图片误判成 SSRF
// 而全部拦掉（2026-10-24 实测：multimedia.nt.qq.com.cn → 198.18.0.55）。
const FAKE_IP_PREFIXES = ['198.18.', '198.19.'];

function isFakeIpAddress(address) {
  const ip = String(address ?? '');
  return FAKE_IP_PREFIXES.some((prefix) => ip.startsWith(prefix));
}

async function resolveViaDoh(hostname, deadline) {
  // 用 IP 直连 DoH 端点：避开系统 DNS，也就避开了 fake-ip 本身。
  const endpoints = [
    `https://223.5.5.5/resolve?name=${encodeURIComponent(hostname)}&type=A`,
    `https://1.1.1.1/dns-query?name=${encodeURIComponent(hostname)}&type=A`
  ];
  for (const endpoint of endpoints) {
    const timeoutMs = deadline - Date.now();
    if (timeoutMs <= 0) return [];
    try {
      const res = await fetch(endpoint, {
        headers: { accept: 'application/dns-json' },
        signal: AbortSignal.timeout(timeoutMs)
      });
      if (!res.ok) continue;
      const json = await res.json().catch(() => null);
      const ips = (json?.Answer ?? [])
        .filter((a) => a && a.type === 1 && typeof a.data === 'string')
        .map((a) => a.data.trim())
        .filter((ip) => net.isIP(ip) === 4);
      if (ips.length) return ips;
    } catch {
      // 换下一个 DoH 端点
    }
  }
  return [];
}

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`操作超时(${ms}ms)：${label}`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function ipv4FromLast32(lower) {
  const parts = String(lower || '').split(':');
  if (parts.length < 2) return null;
  const last = parts[parts.length - 1];
  const secondLast = parts[parts.length - 2];
  if (/^\d+\.\d+\.\d+\.\d+$/.test(last)) return last;
  if (/^[0-9a-f]{1,4}$/.test(secondLast) && /^[0-9a-f]{1,4}$/.test(last)) {
    const num = (parseInt(secondLast, 16) << 16) + parseInt(last, 16);
    return `${(num >>> 24) & 255}.${(num >>> 16) & 255}.${(num >>> 8) & 255}.${num & 255}`;
  }
  return null;
}

function parseEmbeddedIpv4(h) {
  const lower = String(h || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!lower.includes(':')) return null;
  const dotted = lower.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) return dotted[1];
  const m = lower.match(/^::(?:ffff:)?([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
  if (m) {
    const num = (parseInt(m[1], 16) << 16) + parseInt(m[2], 16);
    return `${(num >>> 24) & 255}.${(num >>> 16) & 255}.${(num >>> 8) & 255}.${num & 255}`;
  }
  // 兼容 ::ffff:0:7f00:1、::ffff:0:c0a8:101、::c0a8:101 等非规范 IPv4-mapped/compatible 写法。
  if (lower.startsWith('::ffff:') || lower.startsWith('::')) {
    const embedded = ipv4FromLast32(lower);
    if (embedded) return embedded;
  }
  // NAT64 前缀（64:ff9b::/96 与 64:ff9b:1::/48）内嵌 IPv4，例如 64:ff9b::c0a8:101 -> 192.168.1.1
  if (lower.startsWith('64:ff9b')) {
    const embedded = ipv4FromLast32(lower);
    if (embedded) return embedded;
  }
  const nat64 = lower.match(/^64:ff9b:(?:::)?(?:([0-9a-f]{1,4}):([0-9a-f]{1,4})|(\d+\.\d+\.\d+\.\d+))$/i);
  if (nat64) {
    if (nat64[3]) return nat64[3];
    const num = (parseInt(nat64[1], 16) << 16) + parseInt(nat64[2], 16);
    return `${(num >>> 24) & 255}.${(num >>> 16) & 255}.${(num >>> 8) & 255}.${num & 255}`;
  }
  return null;
}

export function isPrivateIp(ip) {
  let h = String(ip || '').toLowerCase().replace(/^\[|\]$/g, '');
  const family = net.isIP(h);
  // DNS 返回值也必须是有效 IP；不能把非法地址当成公网地址。
  if (!family || h.includes('%')) return true;
  if (family === 6) h = new URL(`http://[${h}]/`).hostname.slice(1, -1);

  if (net.isIP(h) === 4) {
    const parts = h.split('.').map(Number);
    // Azure WireServer 看起来是公网 IPv4，但在 Azure VM 内指向平台服务。
    // IPv4-mapped / NAT64 / 6to4 同样会递归到这里，不能只在 URL 字面量处拦截。
    if (h === '168.63.129.16') return true;
    if (parts[0] === 10) return true;
    if (parts[0] === 127) return true;
    if (parts[0] === 0) return true;
    if (parts[0] === 169 && parts[1] === 254) return true;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
    if (parts[0] === 192 && parts[1] === 168) return true;
    if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) return true;
    if (parts[0] === 198 && parts[1] >= 18 && parts[1] <= 19) return true;
    if (parts[0] === 192 && parts[1] === 0 && parts[2] === 0) return true;
    if (parts[0] >= 224) return true;
    return false;
  }

  if (net.isIP(h) === 6) {
    if (h === '::' || h === '::1') return true;
    if (h.startsWith('fc') || h.startsWith('fd')) return true;
    if (/^fe[89ab]/.test(h)) return true;
    if (h.startsWith('fec') || h.startsWith('fed') || h.startsWith('fee') || h.startsWith('fef')) return true;
    // 本地 NAT64 前缀的 IPv4 位布局不等同 /96；整个本地前缀均不可供公网抓取。
    if (h.startsWith('64:ff9b:1:')) return true;
    const embedded = parseEmbeddedIpv4(h);
    if (embedded) return isPrivateIp(embedded);
    if (h.startsWith('2001:db8')) return true;
    if (h.startsWith('2001:2:') || h.startsWith('2001:10:') || h.startsWith('2001:20:')) return true;
    const sixth4 = h.match(/^2002:([0-9a-f]{1,4}):([0-9a-f]{1,4}):/i);
    if (sixth4) {
      const num = (parseInt(sixth4[1], 16) << 16) + parseInt(sixth4[2], 16);
      const ipv4 = `${(num >>> 24) & 255}.${(num >>> 16) & 255}.${(num >>> 8) & 255}.${num & 255}`;
      if (isPrivateIp(ipv4)) return true;
    }
    if (h.startsWith('ff')) return true;
    return false;
  }

  return true;
}

/**
 * 把校验过的地址排成「尝试顺序」。
 *
 * 为什么不能只取第一个：DNS 返回顺序是**轮转/不确定**的，而本机常常只有 IPv4 出口。
 * QQ 的表情 CDN（gxh.vip.qq.com / p.qpic.cn / multimedia.nt.qq.com.cn）和
 * raw.githubusercontent.com 都同时有 AAAA/A 记录 —— 抢到第一个 AAAA 的那次请求会一路
 * 连到 20 秒超时，其余请求正常，于是表现为「**部分**表情包/图片/网页时好时坏」。
 * 这里优先 IPv4，并把两个族交替排布：v4 全部不可用时还能试 v6（v6-only 主机同理）。
 * @param {{address: string, family: number}[]} addresses
 * @returns {string[]} 地址字符串（已按尝试顺序排列）
 */
function orderAddresses(addresses) {
  const v4 = addresses.filter((item) => Number(item?.family) === 4).map((item) => item.address);
  const v6 = addresses.filter((item) => Number(item?.family) === 6).map((item) => item.address);
  const ordered = [];
  const max = Math.max(v4.length, v6.length);
  for (let i = 0; i < max; i += 1) {
    if (v4[i]) ordered.push(v4[i]);
    if (v6[i]) ordered.push(v6[i]);
  }
  return ordered;
}

/** 解析主机名并校验**全部**解析结果，返回可尝试的地址列表（IPv4 优先）。 */
export async function resolveSafeAddresses(hostname, timeoutMs = 5000, lookup = dnsLookup, opts = {}) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!h) throw new Error('主机名为空');
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local')) {
    throw new Error('禁止访问内网/本机地址');
  }
  if (net.isIP(h)) {
    if (isPrivateIp(h)) throw new Error('禁止访问内网/本机地址');
    return [h];
  }
  let addresses; let fakeAddresses = [];
  const deadline = Date.now() + Math.max(1, Math.min(600000, Number(timeoutMs) || 5000));
  try {
    addresses = await withTimeout(lookup(h, { all: true, verbatim: true }), deadline - Date.now(), `DNS 解析 ${h}`);
  } catch (error) {
    throw new Error(`域名解析失败：${error?.message ?? error}`);
  }
  if (!addresses.length) throw new Error('域名没有解析结果');
  // fake-ip（TUN 代理）：系统 DNS 给的是 198.18/15 假地址，改用 DoH 拿真实 IP。
  if (addresses.every(({ address }) => isFakeIpAddress(address))) { fakeAddresses = addresses.slice();
    const real = await resolveViaDoh(h, deadline);
    if (real.length) addresses = real.map((address) => ({ address, family: 4 }));
  }
  for (const { address } of addresses) {
    if (isPrivateIp(address)) {
      if (/^198\.(?:18|19)\./.test(address)) {
        throw new Error('域名解析到 198.18.0.0/15 保留地址，已阻止；这可能是 Clash/mihomo 的 fake-ip。'
          + '请使用返回真实公网 IP 的 DNS（如 redir-host），或按代理的 fake-ip-filter 规则让该域名返回真实地址。'
          + '私有/保留地址不会被放行');
      }
      throw new Error('域名解析到内网/本机地址，已阻止');
    }
  }
  const ordered = orderAddresses(fakeAddresses.length && opts.allowFakeIp ? fakeAddresses : addresses);
  return ordered.length ? ordered : [addresses[0].address];
}

export async function resolveSafeHost(hostname) {
  const [first] = await resolveSafeAddresses(hostname);
  return first;
}

async function validateFetchUrlAtDeadline(raw, opts, deadline) {
  let url;
  try {
    url = new URL(String(raw ?? '').trim());
  } catch {
    throw new Error('URL 无效');
  }
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('仅允许 http/https');
  if (url.username || url.password) throw new Error('URL 不能包含凭据');
  if (typeof opts.allowHost === 'function' && !opts.allowHost(url.hostname)) {
    throw new Error('目标主机不在允许列表内');
  }
  // 可选端口白名单：默认不限（保持既有调用方行为），走公网抓取的入口显式传入。
  //
  // 为什么需要：SSRF 防护只判定"地址是不是内网"，不判定"端口是不是该服务的端口"。
  // 一个**公网可达**的非常规端口（比如某内网服务通过端口映射暴露在 8081/9200）在
  // 地址判定看来是合法的，于是能被拿来探测。端口白名单把"能抓什么"收窄到
  // 常规 Web 端口，与地址判定互补。
  if (Array.isArray(opts.allowPorts) && opts.allowPorts.length) {
    const port = url.port ? Number(url.port) : (url.protocol === 'https:' ? 443 : 80);
    if (!Number.isInteger(port) || !opts.allowPorts.includes(port)) {
      throw new Error(`端口 ${port} 不在允许列表（${opts.allowPorts.join('/')}）内，已阻止`);
    }
  }
  const addresses = await resolveSafeAddresses(url.hostname, Math.max(1, deadline - Date.now()), opts.lookup || dnsLookup, { allowFakeIp: opts.allowFakeIp === true });
  return { url, ip: addresses[0], addresses };
}

export async function validateFetchUrl(raw, opts = {}) {
  const timeoutMs = Number(opts.timeoutMs);
  const budget = Number.isFinite(timeoutMs) ? Math.max(1, Math.min(600000, timeoutMs)) : 5000;
  return validateFetchUrlAtDeadline(raw, opts, Date.now() + budget);
}

const REQUEST_TIMEOUT_MS = 20000;
// 多地址时的单次尝试预算：够一次 TCP+TLS+首字节，又不至于让「第一个地址是坏的 IPv6」
// 把整个 20 秒总预算耗光。
const ATTEMPT_TIMEOUT_MS = 8000;
const MAX_ADDRESS_ATTEMPTS = 4;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function validateLimit(value, name) {
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${name} 必须为正整数`);
}

/**
 * 用**一个**已校验的地址发起一次尝试，保留原始 Host/SNI（禁止重新解析 DNS）。
 * 返回 `{ok:true,result}` 或 `{ok:false,error,retryable}`；retryable 只标记网络层失败
 * （连接失败/超时/正文中断），大小与图片签名等策略性拒绝不重试。
 */
function attemptOnce(url, address, limit, binary, budgetMs, extraHeaders = null, outputFile = '', method = 'GET', requestBody = null, idleTimeoutMs = budgetMs) {
  return new Promise((resolve) => {
    let settled = false;
    let req;
    let response;
    let outputPipelineStarted = false;
    const settle = (outcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(outcome);
    };
    const fail = (error, retryable) => settle({ ok: false, error, retryable: retryable === true });
    const done = (result) => settle({ ok: true, result });
    const timer = setTimeout(() => {
      const error = new Error(`请求超时：${url.hostname}`);
      error.code = 'ETIMEDOUT';
      if (outputPipelineStarted && response) response.destroy(error);
      else {
        fail(error, true);
        req?.destroy(error);
        response?.destroy();
      }
    }, budgetMs);
    const mod = url.protocol === 'https:' ? https : http;
    const hostname = url.hostname.replace(/^\[|\]$/g, '');
    try {
      req = mod.request({
        hostname: address,
        port: url.port || (url.protocol === 'https:' ? 443 : 80),
        path: url.pathname + url.search,
        method,
        headers: {
          host: url.host,
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0 Safari/537.36',
          accept: binary ? 'image/*,*/*;q=0.8' : 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'accept-language': 'zh-CN,zh;q=0.9',
          // 调用方追加的头受限于 headersFromOpts，供防盗链和固定 API 认证使用。
          ...(extraHeaders && typeof extraHeaders === 'object' ? extraHeaders : null),
          ...(Buffer.isBuffer(requestBody) ? { 'content-length': String(requestBody.length) } : null),
        },
        servername: url.protocol === 'https:' && !net.isIP(hostname) ? hostname : undefined,
        rejectUnauthorized: url.protocol === 'https:',
        timeout: idleTimeoutMs,
      }, (res) => {
        response = res;
        if (settled) { res.destroy(); return; }
        const statusCode = res.statusCode || 0;
        if (REDIRECT_STATUSES.has(statusCode)) {
          done({ statusCode, redirect: String(res.headers.location || '') });
          // 不下载重定向正文：攻击者可以发送无限正文消耗连接和带宽。
          res.destroy();
          return;
        }
        if (!outputFile) {
          res.on('error', (error) => fail(error, true));
          res.on('aborted', () => fail(new Error('响应体读取中断'), true));
          res.on('close', () => {
            if (!res.complete) fail(new Error('响应体读取中断'), true);
          });
        }
        const contentLength = Number(res.headers['content-length']);
        if (outputFile && Number.isFinite(contentLength) && contentLength > limit) {
          fail(new Error(`文件超过大小限制（${limit} 字节）`), false);
          res.destroy();
          return;
        }
        if (outputFile) {
          let size = 0;
          let downloadFinished = false;
          let idleTimer;
          const stopIdleTimer = () => {
            if (idleTimer) clearTimeout(idleTimer);
            idleTimer = null;
          };
          const resetIdleTimer = () => {
            stopIdleTimer();
            idleTimer = setTimeout(() => {
              const error = new Error(`响应体空闲超时：${url.hostname}`);
              error.code = 'ETIMEDOUT';
              res.destroy(error);
            }, idleTimeoutMs);
            idleTimer.unref?.();
          };
          const limiter = new Transform({
            transform(chunk, encoding, callback) {
              size += chunk.length;
              if (size > limit) {
                const error = new Error(`文件超过大小限制（${limit} 字节）`);
                error.code = 'ERR_RESPONSE_TOO_LARGE';
                callback(error);
                return;
              }
              callback(null, chunk);
            }
          });
          const output = fs.createWriteStream(outputFile, { flags: 'w' });
          const onData = () => resetIdleTimer();
          const onAbort = () => {
            if (!downloadFinished && !res.destroyed) {
              const error = new Error('响应体读取中断');
              error.code = 'ERR_RESPONSE_INTERRUPTED';
              res.destroy(error);
            }
          };
          const onClose = () => {
            if (!downloadFinished && !res.complete && !res.destroyed) {
              const error = new Error('响应体读取中断');
              error.code = 'ERR_RESPONSE_INTERRUPTED';
              res.destroy(error);
            }
          };
          resetIdleTimer();
          res.on('data', onData);
          res.on('aborted', onAbort);
          res.on('close', onClose);
          const closeOutput = () => output.destroy();
          outputPipelineStarted = true;
          const cleanupListeners = () => {
            stopIdleTimer();
            res.off('data', onData);
            res.off('aborted', onAbort);
            res.off('close', onClose);
            output.off('close', closeOutput);
          };
          pipeline(res, limiter, output).then(
            () => {
              downloadFinished = true;
              cleanupListeners();
              done({ statusCode, bytes: size, contentType: String(res.headers['content-type'] || '') });
            },
            (error) => {
              cleanupListeners();
              const retryable = new Set([
                'ECONNABORTED', 'ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH',
                'ETIMEDOUT', 'ERR_RESPONSE_INTERRUPTED', 'ERR_STREAM_PREMATURE_CLOSE'
              ]).has(error?.code);
              fail(error, retryable);
            }
          );
          output.once('close', closeOutput);
          return;
        }
        const chunks = [];
        const decoder = binary ? null : new StringDecoder('utf8');
        let size = 0;
        const appendText = (text) => {
          const points = Array.from(text);
          const remaining = limit - size;
          chunks.push(points.slice(0, remaining).join(''));
          size += Math.min(points.length, remaining);
          if (size >= limit) {
            done({ statusCode, body: chunks.join(''), truncated: true });
            res.destroy();
          }
        };
        res.on('data', (chunk) => {
          if (settled) return;
          if (!binary) { appendText(decoder.write(chunk)); return; }
          size += chunk.length;
          if (size > limit) {
            fail(new Error(`图片超过大小限制（${limit} 字节）`), false);
            res.destroy();
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          if (settled) return;
          if (binary) done({
            statusCode,
            buffer: Buffer.concat(chunks),
            contentType: String(res.headers['content-type'] || '')
          });
          else {
            appendText(decoder.end());
            done({ statusCode, body: chunks.join(''), truncated: false });
          }
        });
      });
      req.on('timeout', () => {
        const error = new Error(`请求超时：${url.hostname}`);
        error.code = 'ETIMEDOUT';
        if (outputPipelineStarted && response) response.destroy(error);
        else {
          fail(error, true);
          req.destroy(error);
          response?.destroy();
        }
      });
      req.on('error', (error) => {
        if (outputPipelineStarted && response) response.destroy(error);
        else fail(error, true);
      });
      req.end(requestBody || undefined);
    } catch (error) {
      fail(error, true);
      req?.destroy();
    }
  });
}

/**
 * 依次尝试已校验的地址（IPv4 优先，见 orderAddresses）。
 *
 * 单地址时沿用原来的「整个 20 秒总预算」，多地址时才启用单次尝试预算与失败切换：
 * 这样「只有一个地址、对方慢慢滴流」仍然会等满总时限（由总 deadline 兜底），
 * 而「第一个地址是坏的 IPv6」不会再白等 20 秒。
 * 所有地址都失败时抛最后一个错误（保留原始错误文案，便于日志排查）。
 */
async function requestOnce(url, addresses, limit, binary = false, extraHeaders = null, timeoutMs = REQUEST_TIMEOUT_MS, outputFile = '', method = 'GET', requestBody = null) {
  const list = (Array.isArray(addresses) ? addresses : [addresses]).filter(Boolean);
  if (!list.length) throw new Error(`没有可用地址：${url.hostname}`);
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  const attempts = Math.min(list.length, MAX_ADDRESS_ATTEMPTS);
  for (let i = 0; i < attempts; i += 1) {
    const remaining = deadline - Date.now();
    if (remaining <= 250) break;
    const budget = outputFile
      ? remaining
      : list.length === 1
        ? timeoutMs
        : Math.min(ATTEMPT_TIMEOUT_MS, remaining);
    const idleTimeout = outputFile ? Math.min(ATTEMPT_TIMEOUT_MS, remaining) : budget;
    if (outputFile) {
      try { fs.unlinkSync(outputFile); } catch (error) { if (error?.code !== 'ENOENT') throw error; }
    }
    const outcome = await attemptOnce(url, list[i], limit, binary, budget, extraHeaders, outputFile, method, requestBody, idleTimeout);
    if (outcome.ok) return outcome.result;
    lastError = outcome.error;
    if (!outcome.retryable) throw outcome.error;
    if (i < attempts - 1) {
      // 换地址重试：只换连接目标，Host/SNI/路径全部不变（同一个站点）。
      continue;
    }
  }
  if (lastError && attempts > 1) {
    lastError.message = `${lastError.message}（已尝试 ${attempts} 个地址）`;
  }
  throw lastError ?? new Error(`请求失败：${url.hostname}`);
}

function timeoutFromOpts(opts) {
  const configured = Number(opts?.timeoutMs);
  return Number.isFinite(configured)
    ? Math.max(1000, Math.min(600000, configured))
    : REQUEST_TIMEOUT_MS;
}

function remainingMs(deadline) {
  const left = deadline - Date.now();
  if (left <= 0) throw new Error('抓取总时限已到');
  return left;
}

async function validateBeforeDeadline(raw, opts, deadline) {
  return validateFetchUrlAtDeadline(raw, opts, deadline);
}

export async function safeFetch(urlString, maxChars = 50000, opts = {}) {
  validateLimit(maxChars, 'maxChars');
  const method = String(opts.method || 'GET').toUpperCase();
  if (!['GET', 'HEAD'].includes(method)) throw new Error('只允许 GET 或 HEAD');
  const MAX_REDIRECTS = Number.isSafeInteger(opts.maxRedirects) ? Math.max(0, Math.min(10, opts.maxRedirects)) : 5;
  const deadline = Math.min(Date.now() + timeoutFromOpts(opts),
    Number.isFinite(opts.deadlineMs) ? opts.deadlineMs : Infinity);
  remainingMs(deadline);
  let { url, addresses } = await validateBeforeDeadline(urlString, opts, deadline);
  const initialOrigin = url.origin;
  for (let i = 0; i <= MAX_REDIRECTS; i++) {
    const result = await requestOnce(url, addresses, maxChars, false, headersForRequest(opts, url, initialOrigin), remainingMs(deadline), '', method);
    if ([301, 302, 303, 307, 308].includes(result.statusCode)) {
      if (!result.redirect) throw new Error(`重定向缺少 Location: ${result.statusCode}`);
      const next = new URL(result.redirect, url).toString();
      ({ url, addresses } = await validateBeforeDeadline(next, opts, deadline));
      continue;
    }
    const body = result.body || '';
    return {
      url: url.toString(),
      statusCode: result.statusCode,
      truncated: result.truncated,
      body,
    };
  }
  throw new Error('重定向次数过多，已停止');
}

/** 安全发送一次 POST，不自动跟随重定向，并将连接固定到已校验地址。 */
export async function safePost(urlString, body, maxChars = 50000, opts = {}) {
  validateLimit(maxChars, 'maxChars');
  if (!Buffer.isBuffer(body)) throw new Error('POST 正文必须是 Buffer');
  const maxRequestBytes = Number.isSafeInteger(opts.maxRequestBytes) ? opts.maxRequestBytes : 16 * 1024 * 1024;
  if (maxRequestBytes < 1 || body.length > maxRequestBytes) {
    throw new Error(`POST 正文超过大小限制（${maxRequestBytes} 字节）`);
  }
  const deadline = Date.now() + timeoutFromOpts(opts);
  const { url, addresses } = await validateBeforeDeadline(urlString, opts, deadline);
  const result = await requestOnce(url, addresses, maxChars, false, headersFromOpts(opts), remainingMs(deadline), '', 'POST', body);
  if (REDIRECT_STATUSES.has(result.statusCode)) throw new Error(`POST 不允许重定向：HTTP ${result.statusCode}`);
  return { url: url.toString(), statusCode: result.statusCode, truncated: result.truncated, body: result.body || '' };
}

/** 仅接受 DSH 支持的四种图片格式：PNG/JPEG/GIF/WebP。 */
export function looksLikeImageBuffer(buf) {
  if (!buf || buf.length < 12) return false;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return true;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return true;
  if (buf.toString('ascii', 0, 6) === 'GIF87a' || buf.toString('ascii', 0, 6) === 'GIF89a') return true;
  if (buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) return true;
  return false;
}

/**
 * 把调用方的 opts 折成要追加的请求头。
 * 只放行 referer、user-agent 与受限 Range，避免调用方通过参数塞 Host/Cookie 等危险头。
 */
function headersFromOpts(opts) {
  const legacyHeaders = opts?.headers && typeof opts.headers === 'object' ? opts.headers : {};
  const referer = String(opts?.referer ?? legacyHeaders.referer ?? '').trim();
  const userAgent = String(opts?.userAgent ?? legacyHeaders['user-agent'] ?? '').trim();
  const range = String(opts?.range ?? legacyHeaders.range ?? '').trim();
  const cookie = String(opts?.cookie ?? legacyHeaders.cookie ?? '').trim();
  const authorization = String(opts?.authorization ?? legacyHeaders.authorization ?? '').trim();
  const headers = {};
  if (referer && referer.length <= 512 && /^https?:\/\//i.test(referer) && !/[\r\n]/.test(referer)) headers.referer = referer;
  if (userAgent && userAgent.length <= 512 && !/[\r\n]/.test(userAgent)) headers['user-agent'] = userAgent;
  if (/^bytes=(?:0-\d{1,12}|\d{1,12}-\d{1,12}|\d{1,12}-)$/.test(range)) headers.range = range;
  if (cookie && cookie.length <= 4096 && !/[\r\n]/.test(cookie)) headers.cookie = cookie;
  if (authorization && authorization.length <= 2048 && !/[\r\n]/.test(authorization)) headers.authorization = authorization;
  for (const name of ['accept', 'accept-language', 'content-type', 'x-csrf-token', 'x-twitter-active-user', 'x-twitter-auth-type', 'x-twitter-client-language']) {
    const value = String(legacyHeaders[name] ?? '').trim();
    if (value && value.length <= 1024 && !/[\r\n]/.test(value)) headers[name] = value;
  }
  for (const [name, value] of Object.entries(legacyHeaders)) {
    if (!/^x-[a-z0-9-]+$/i.test(name) || /^x-(?:csrf-token|twitter-active-user|twitter-auth-type|twitter-client-language)$/i.test(name)) continue;
    const cleanName = name.toLowerCase();
    const cleanValue = String(value ?? '').trim();
    if (cleanValue && cleanValue.length <= 1024 && !/[\r\n]/.test(cleanValue)) headers[cleanName] = cleanValue;
  }
  return Object.keys(headers).length ? headers : null;
}

function headersForRequest(opts, url, initialOrigin) {
  const headers = headersFromOpts(opts);
  if (headers && url.origin !== initialOrigin) {
    for (const name of Object.keys(headers)) {
      if (!/^(accept|accept-language|user-agent|referer|range)$/i.test(name)) delete headers[name];
    }
    if (headers.referer) {
      try { headers.referer = new URL(headers.referer).origin + '/'; } catch { delete headers.referer; }
    }
  }
  return headers;
}

/** 抓取任意字节（带 SSRF 防护，**不**校验图片格式）。视频等非图片内容使用。 */
export async function safeFetchRawBuffer(urlString, maxBytes = 8 * 1024 * 1024, opts = {}) {
  validateLimit(maxBytes, 'maxBytes');
  const method = String(opts.method || 'GET').toUpperCase();
  if (!['GET', 'HEAD'].includes(method)) throw new Error('只允许 GET 或 HEAD');
  const MAX_REDIRECTS = Number.isSafeInteger(opts.maxRedirects) ? Math.max(0, Math.min(10, opts.maxRedirects)) : 5;
  const deadline = Date.now() + timeoutFromOpts(opts);
  let { url, addresses } = await validateBeforeDeadline(urlString, opts, deadline);
  const initialOrigin = url.origin;
  for (let i = 0; i <= MAX_REDIRECTS; i++) {
    const result = await requestOnce(url, addresses, maxBytes, true, headersForRequest(opts, url, initialOrigin), remainingMs(deadline), '', method);
    if ([301, 302, 303, 307, 308].includes(result.statusCode)) {
      if (!result.redirect) throw new Error(`重定向缺少 Location: ${result.statusCode}`);
      const next = new URL(result.redirect, url).toString();
      ({ url, addresses } = await validateBeforeDeadline(next, opts, deadline));
      continue;
    }
    if (result.statusCode < 200 || result.statusCode >= 300) {
      throw new Error(`抓取失败：HTTP ${result.statusCode}`);
    }
    return { url: url.toString(), statusCode: result.statusCode, buffer: result.buffer, contentType: result.contentType };
  }
  throw new Error('重定向次数过多，已停止');
}

/** 安全抓取任意字节并流式写入文件，避免大媒体文件整体驻留内存。 */
export async function safeFetchRawToFile(urlString, outFile, maxBytes, opts = {}) {
  validateLimit(maxBytes, 'maxBytes');
  const method = String(opts.method || 'GET').toUpperCase();
  if (!['GET', 'HEAD'].includes(method)) throw new Error('只允许 GET 或 HEAD');
  const targetFile = path.resolve(String(outFile || ''));
  if (!String(outFile || '').trim()) throw new Error('缺少落盘路径');
  const tempFile = `${targetFile}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.part`;
  const maxRedirects = Number.isSafeInteger(opts.maxRedirects) ? Math.max(0, Math.min(10, opts.maxRedirects)) : 5;
  const deadline = Date.now() + timeoutFromOpts(opts);
  try {
    let { url, addresses } = await validateBeforeDeadline(urlString, opts, deadline);
    const initialOrigin = url.origin;
    await fs.promises.mkdir(path.dirname(targetFile), { recursive: true });
    for (let i = 0; i <= maxRedirects; i += 1) {
      const result = await requestOnce(url, addresses, maxBytes, true, headersForRequest(opts, url, initialOrigin), remainingMs(deadline), tempFile, method);
      if (REDIRECT_STATUSES.has(result.statusCode)) {
        if (!result.redirect) throw new Error(`重定向缺少 Location: ${result.statusCode}`);
        url = new URL(result.redirect, url);
        ({ url, addresses } = await validateBeforeDeadline(url.toString(), opts, deadline));
        continue;
      }
      if (result.statusCode < 200 || result.statusCode >= 300) throw new Error(`抓取失败：HTTP ${result.statusCode}`);
      const minBytes = Number.isSafeInteger(opts.minBytes) ? Math.max(0, opts.minBytes) : 0;
      if (result.bytes < minBytes) throw new Error(`文件小于最低体积（${result.bytes}/${minBytes} 字节）`);
      const backupFile = `${targetFile}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.bak`;
      let backedUp = false;
      try {
        await fs.promises.rename(targetFile, backupFile);
        backedUp = true;
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
      }
      try {
        await fs.promises.rename(tempFile, targetFile);
      } catch (error) {
        if (backedUp) await fs.promises.rename(backupFile, targetFile).catch(() => {});
        throw error;
      }
      if (backedUp) await fs.promises.unlink(backupFile).catch(() => {});
      return { url: url.toString(), statusCode: result.statusCode, bytes: result.bytes, contentType: result.contentType };
    }
    throw new Error('重定向次数过多，已停止');
  } catch (error) {
    try { await fs.promises.unlink(tempFile); } catch {}
    throw error;
  }
}

/** 抓取图片字节并返回 Buffer（带 SSRF 防护，且校验确实为图片）。 */
export async function safeFetchBuffer(urlString, maxBytes = 8 * 1024 * 1024, opts = {}) {
  validateLimit(maxBytes, 'maxBytes');
  const method = String(opts.method || 'GET').toUpperCase();
  if (!['GET', 'HEAD'].includes(method)) throw new Error('只允许 GET 或 HEAD');
  const MAX_REDIRECTS = Number.isSafeInteger(opts.maxRedirects) ? Math.max(0, Math.min(10, opts.maxRedirects)) : 5;
  const deadline = Date.now() + timeoutFromOpts(opts);
  let { url, addresses } = await validateBeforeDeadline(urlString, opts, deadline);
  const initialOrigin = url.origin;
  for (let i = 0; i <= MAX_REDIRECTS; i++) {
    const result = await requestOnce(url, addresses, maxBytes, true, headersForRequest(opts, url, initialOrigin), remainingMs(deadline), '', method);
    if ([301, 302, 303, 307, 308].includes(result.statusCode)) {
      if (!result.redirect) throw new Error(`重定向缺少 Location: ${result.statusCode}`);
      const next = new URL(result.redirect, url).toString();
      ({ url, addresses } = await validateBeforeDeadline(next, opts, deadline));
      continue;
    }
    if (result.statusCode < 200 || result.statusCode >= 300) {
      throw new Error(`图片抓取失败：HTTP ${result.statusCode}`);
    }
    if (!looksLikeImageBuffer(result.buffer)) {
      throw new Error(`抓取内容不是有效图片（PNG/JPEG/GIF/WebP）`);
    }
    return { url: url.toString(), statusCode: result.statusCode, buffer: result.buffer, contentType: result.contentType };
  }
  throw new Error('重定向次数过多，已停止');
}
