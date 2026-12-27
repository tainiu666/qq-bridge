// 安全版 QQ MCP server（stdio）。由 DSH 的 MCP 客户端 spawn。
//
// 安全设计：
// - 只暴露聊天所需的**安全动作子集**（查状态/查群/查消息/发消息），
//   不暴露任何管理类动作（禁言、踢人、改群设置、文件上传下载等）。
// - 发送类工具强制校验白名单：目标群/私聊必须命中 config.json 的
//   allow.groups / allow.private，否则拒绝 —— agent 只能往被允许的地方发消息。
// - 所有调用走 OneBot HTTP API（httpUrl + accessToken）。
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
// 出站文本的敏感信息拦截**统一由桥接负责**（bridge.js 的 auditAndSend / 各发送端点的
// SENSITIVE_RE 校验）：所有 QQ 发送都经由桥接 HTTP API，因此 MCP 侧不再重复实现一遍。
// 这里 import 只用于「出站审计口径一致」的说明，不在 MCP 内做拦截——
// 在 MCP 里拦会连「安全拒绝理由」都拿不到，反而让模型无法把话说清楚。
import { SENSITIVE_RE } from './sensitive.js';
import { serializeModelData } from './qq-model-view.js';
import { isSocialToolEnabled, isVoiceOutputEnabled, normalizeSocialToolFlags, VOICE_INPUT_TOOLS, VOICE_OUTPUT_TOOLS } from './social-tool-flags.js';
import { VIDEO_CLIP_LIMITS } from './video-clip.js';
// 梗百科（本地 SQLite 词库）：不联网、不跨会话，直接读写本仓库 state/memewiki/memes.db。
// 2026-12-07 起不再依赖第三方插件 dsh-memewiki —— 那个插件换机后没装过，
// 而提示词还在教她调 search_meme_wiki，等于每次查梗都撞一次 unknown tool。
import { addMemeWiki, countMemeWiki, ensureMemeWikiDb, logMemeMiss, searchMemeWiki } from './meme-wiki.js';
import { ArgumentNormalizationError, canonicalKey, normalizeToolArguments, normalizeWakeArguments, prepareToolInputSchema, TOOL_ARGUMENT_ALIASES } from './mcp-qq-arguments.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

// ── 会话绑定（SELF_KEY）──────────────────────────────────────────────────────
//
// 桥接为每个 QQ 会话派生一个 MCP 进程，spawn 时注入 `QQ_BRIDGE_SELF_KEY=<该会话 key>`。
// 这个值**不由模型决定**（模型既看不到也改不了），因此可以当作可信身份。
//
// 为什么必须有这道门：MCP 协议里没有「这次调用来自哪个会话」的字段，所有带 `key`
// 参数的工具本来只能按**模型给的 key** 去解析会话令牌 —— 模型（或被注入的群友文本）
// 只要把 key 换成别的群号，就能读到那个群的会话状态。有了 SELF_KEY，凡带 key 的调用
// 都先与它比对，不一致一律拒绝。
//
// 未注入 SELF_KEY 时（例如手动直跑本文件调试）**保持既有行为**，不因为缺少这个
// 环境变量而把整个 MCP 变成不可用 —— 那样会让部署升级变成一次硬故障。
const SELF_KEY = canonicalKey(process.env.QQ_BRIDGE_SELF_KEY) || '';
/** 这些工具声明了 key 只为兼容旧调用，桥接端点并不按会话过滤，不做 selfKeyGuard。 */
const NO_SELF_KEY_TOOLS = new Set(['qq_asmr_search', 'qq_asmr_tracks', 'qq_asmr_learn', 'qq_asmr_styles']);
/** 所有「非当前会话」的拒绝共用同一句文案：不可区分，避免群号枚举 oracle。 */
const SELF_KEY_DENIAL = '该会话不可用';


/**
 * 校验一次带 key 的调用是否指向当前会话。
 * @returns {string} 拒绝理由；空串表示放行。
 */
function selfKeyGuard(key) {
  if (!SELF_KEY) return '';
  const canonical = canonicalKey(key);
  if (!canonical || canonical !== SELF_KEY) return SELF_KEY_DENIAL;
  return '';
}

// ── 会话令牌请求级绑定与结构化恢复 ──────────────────────────────────────────
//
// 一个 MCP 进程只服务一个 QQ 会话（SELF_KEY 由桥接 spawn 时注入，模型既看不到也改不了）。
// 桥接轮换令牌后，模型上下文里可能仍带着旧 token —— 继续按模型给的 token 调就 403。
// 规则：
//   1. 进程内第一次被桥接接受的 token 绑定为「本会话可信令牌」；
//   2. 工具调用期间（AsyncLocalStorage）所有内部请求统一使用这份令牌；
//   3. 若可信令牌已失效而模型带来的新 token 被接受，则改绑该 token（回退只试一次）；
//   4. 绝不跨会话绑定：SELF_KEY 存在时绑定键恒为 SELF_KEY。
// 运行期使用 Node 的 AsyncLocalStorage 隔离并发工具调用。部分离线静态夹具会剥离
// ESM import，此时退回到无状态实现，保持纯 schema 和错误路径可测试。
const AsyncLocalStorageImpl = process?.getBuiltinModule?.('node:async_hooks')?.AsyncLocalStorage
  ?? class {
    run(_store, callback) { return callback(); }
    getStore() { return undefined; }
  };
const TOOL_REQUEST_SCOPE = new AsyncLocalStorageImpl();
const trustedSessionTokens = new Map();
function newRequestId() {
  if (typeof randomUUID === 'function') return randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

function sessionBindingKey(key) {
  return SELF_KEY && canonicalKey(key) === SELF_KEY ? SELF_KEY : '';
}
function trustedTokenFor(key) {
  const k = sessionBindingKey(key);
  return k ? (trustedSessionTokens.get(k) || '') : '';
}
function bindTrustedToken(key, token) {
  const k = sessionBindingKey(key);
  const value = typeof token === 'string' ? token.trim() : '';
  if (!k || !value) return;
  trustedSessionTokens.set(k, value);
}

class StructuredToolError extends Error {
  constructor(payload, fallback = '桥接调用失败') {
    super(String(payload?.error ?? payload?.message ?? fallback));
    this.name = 'StructuredToolError';
    this.structuredPayload = payload && typeof payload === 'object'
      ? payload
      : { ok: false, error: String(payload ?? fallback), retryable: false };
  }
}
const STRUCTURED_CODES = new Set(['qq_context_changed', 'qq_target_recalled', 'qq_reply_closed', 'session/not-found', 'needWait']);
// 这些码是「下一步做什么」的流程控制回执（等一轮再收尾 / 整批未发先补读 / 目标已撤回停止），
// 不是工具故障。DSH 把 isError:true 的工具结果渲染成红框，群聊会看着一直报红，
// 所以保留 ok:false JSON 与 nextAction，但不再标 isError（2026-12-24）。
const FLOW_CONTROL_CODES = new Set(['needWait', 'qq_context_changed', 'qq_target_recalled', 'qq_reply_closed']);

function isAuthFailure(status, body) {
  if (status !== 401 && status !== 403) return false;
  const text = [body?.error, body?.message, body?.code].filter(Boolean).join(' ');
  return /agent_token_invalid|(?:agent token|会话令牌).{0,12}(?:无效|失效|过期|invalid|expired)/i.test(text);
}
function forgetRejectedToken(ctx, token) {
  if (ctx?.key && token && trustedSessionTokens.get(ctx.key) === token) trustedSessionTokens.delete(ctx.key);
}
function isStructuredBridgeBody(body) {
  const code = typeof body?.code === 'string' ? body.code : '';
  if (STRUCTURED_CODES.has(code)) return true;
  if (body?.needWait === true) return true;
  return /session\/not-found/.test(String(body?.error ?? body?.message ?? body?.code ?? ''));
}
function waitSuggestion(body) {
  const ms = Number(body?.suggested?.timeoutMs ?? body?.suggestedTimeoutMs ?? body?.waitMs ?? body?.hint?.timeoutMs);
  return Number.isFinite(ms) && ms > 0 ? Math.round(ms) : null;
}
function structuredBridgeError(body, status) {
  const src = body && typeof body === 'object' ? body : {};
  const rawCode = typeof src.code === 'string' ? src.code.trim() : '';
  const code = rawCode
    || (/session\/not-found/.test(String(src.error ?? src.message ?? '')) ? 'session/not-found'
      : (src.needWait === true ? 'needWait' : 'bridge_error'));
  const payload = { ok: false, ...src, code, retryable: false, retryPolicy: 'no-blind-retry' };
  if (status && status >= 400) payload.httpStatus = status;
  const baseError = typeof src.error === 'string' && src.error.trim() ? src.error.trim() : '';
  if (code === 'qq_context_changed') {
    const recent = src.reread?.tool === 'qq_get_recent_messages';
    const tool = recent ? 'qq_get_recent_messages' : 'qq_get_unread_messages';
    const allowed = recent || src.reread?.tool === 'qq_get_unread_messages';
    const { afterSeq = src.readThroughSeq, limit } = allowed ? (src.reread.args ?? {}) : {};
    const args = {};
    if (!recent && Number.isSafeInteger(afterSeq) && afterSeq >= 0) args.afterSeq = afterSeq;
    if (Number.isSafeInteger(limit) && limit > 0 && limit <= 100) args.limit = limit;
    payload.nextAction = { type: 'reread_then_decide', tool, args, autoReplay: false, doNotResendBlindly: true };
    payload.error = src.obsolete || src.coalesced
      ? '旧回复批次已过期，最新消息已合并。先用 ' + tool + ' 补读上下文，再决定是否重写和发送，不要原样重试。'
      : (baseError.includes(tool) ? baseError
        : '整批未发送。先用 ' + tool + ' 补读上下文，再决定是否重写和发送，不要原样重试。');
    payload.hint = src.obsolete || src.coalesced
      ? '过期批次已静默合并，补读后只处理最新上下文。'
      : '整批未发送，重发前必须先补读。';
  } else if (code === 'qq_target_recalled') {
    payload.nextAction = { type: 'stop', reason: 'target_recalled', verifyWith: 'qq_get_recent_messages' };
    payload.error = /不要重发/.test(baseError) ? baseError
      : `${baseError || '目标消息已撤回。'} 不要重发针对该消息的回复；先核对最新上下文。`;
    payload.hint = '原消息已撤回，放弃这条回复，不要重试发送。';
  } else if (code === 'qq_reply_closed') {
    payload.nextAction = { type: 'stop', reason: 'reply_window_closed' };
    payload.error = /不要重发/.test(baseError) ? baseError
      : `${baseError || '回复窗口已关闭。'} 不要重发；等待下一次唤醒或新消息。`;
    payload.hint = '回复窗口已关闭，停止本轮回复。';
  } else if (code === 'needWait' || src.needWait === true) {
    const waitMs = waitSuggestion(src);
    payload.code = 'needWait';
    payload.needWait = true;
    payload.retryable = false;
    payload.nextAction = {
      type: 'wait',
      tool: 'qq_wait_for_messages',
      args: { purpose: 'messages', ...(waitMs ? { timeoutMs: waitMs } : {}) },
      ...(waitMs ? { waitMs } : {})
    };
    const waitText = waitMs ? `先调用 qq_wait_for_messages(purpose="messages", timeoutMs=${waitMs})` : '先调用 qq_wait_for_messages 等一轮新消息';
    payload.error = /qq_wait_for_messages/.test(baseError) ? baseError
      : `${baseError || '当前还不能收尾。'} ${waitText}，等到新消息或等满一轮后再决定；不要原样重复本次调用。`;
    payload.hint = '需要先等待观察，不要立即重试原调用。';
  } else if (code === 'session/not-found' || /session\/not-found/.test(String(src.error ?? src.message ?? ''))) {
    payload.code = 'session/not-found';
    payload.nextAction = { type: 'stop', reason: 'session_not_found' };
    payload.error = /不要重试/.test(baseError) ? baseError
      : `${baseError || '会话不存在或已结束（session/not-found）。'} 不要重试同一会话调用；等待桥接重新唤醒或新会话。`;
    payload.hint = '会话已失效，停止调用该会话工具。';
  } else if (code === 'qq_delivery_incomplete') {
    payload.retryable = false;
    payload.nextAction = { type: 'verify_then_resend_failed_only', verifyInQq: true };
    if (!payload.hint) payload.hint = '先核对 QQ 实际送达情况，只补明确失败的条目，不要整批重发。';
  } else {
    payload.nextAction = { type: 'stop', reason: code };
  }
  return payload;
}
function authFailurePayload(status, body) {
  return {
    ok: false,
    code: 'agent_token_invalid',
    httpStatus: status,
    retryable: false,
    retryPolicy: 'no-blind-retry',
    error: withAuthHint(errorText(body?.error ?? body?.message, `桥接 API HTTP ${status}`)),
    nextAction: { type: 'refresh_token_from_wake_hint', source: '本次唤醒提示的【会话令牌】' },
    hint: '不要用旧令牌盲目重试；令牌变化时按唤醒提示里的新令牌调用，或等待桥接重新唤醒。'
  };
}
// 工具 handler 大多在 catch 里给 errorText 加了「xx失败：」前缀。结构化错误必须
// 原样作为 JSON 交给模型，否则模型只看到前缀+字符串，无法可靠读取 nextAction。
function unwrapStructuredErrorResult(result) {
  if (!result || result.isError !== true || !Array.isArray(result.content)) return result;
  const first = result.content[0];
  if (!first || first.type !== 'text' || typeof first.text !== 'string') return result;
  // idx === 0 也要认：qq_send_message 等直接回 serializeModelData(ok:false) 的 JSON。
  const idx = first.text.indexOf('{');
  if (idx < 0) return result;
  try {
    const parsed = JSON.parse(first.text.slice(idx));
    if (parsed && parsed.retryable === false && parsed.retryPolicy === 'no-blind-retry') {
      const content = [{ ...first, text: JSON.stringify(parsed) }, ...result.content.slice(1)];
      if (typeof parsed.code === 'string' && FLOW_CONTROL_CODES.has(parsed.code)) {
        const normal = { ...result, content };
        delete normal.isError;
        return normal;
      }
      return { ...result, content };
    }
  } catch {}
  return result;
}
function scopedRequestInit(init, token) {
  if (!token) return init;
  let headers = init.headers;
  if (headers && Object.prototype.hasOwnProperty.call(headers, 'x-agent-token')) {
    headers = { ...headers, 'x-agent-token': token };
  }
  let body = init.body;
  if (typeof body === 'string') {
    try {
      const parsed = JSON.parse(body);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)
          && Object.prototype.hasOwnProperty.call(parsed, 'token')) {
        parsed.token = token;
        body = JSON.stringify(parsed);
      }
    } catch {}
  }
  return { ...init, headers, body };
}
const TRANSIENT_HTTP = new Set([429, 502, 503, 504]);
function transientNetworkError(error) {
  const code = String(error?.code ?? '');
  return ['ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'EAI_AGAIN', 'ECONNABORTED'].includes(code)
    || /socket hang up|桥接响应中断/i.test(String(error?.message ?? ''));
}
function backoffDelay(attempt, body) {
  const hinted = Number(body?.retryAfterMs ?? body?.retryAfter);
  if (Number.isFinite(hinted) && hinted >= 0) return Math.min(3000, Math.max(0, Math.round(hinted)));
  const base = Math.min(1500, 200 * (2 ** attempt));
  return base + Math.floor(Math.random() * Math.max(1, base / 2));
}
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function loadConfig() {
  try {
    let text = fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8');
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    return JSON.parse(text);
  } catch {
    return {};
  }
}

const cfg = loadConfig();
const socialTools = normalizeSocialToolFlags(cfg.socialV2?.tools);
const voiceOutputEnabled = isVoiceOutputEnabled(cfg.socialV2?.voice);

function getConfig() {
  return loadConfig();
}

function getAccess() {
  const c = getConfig();
  return {
    allowGroups: (c.allow?.groups ?? []).map(String),
    allowPrivate: (c.allow?.private ?? []).map(String),
    denyGroups: (c.deny?.groups ?? []).map(String),
    denyPrivate: (c.deny?.private ?? []).map(String),
    allowAllWhenEmpty: c.allowAllWhenEmpty === true
  };
}

function getOneBotConfig() {
  const c = getConfig();
  return {
    httpUrl: (c.snowluma?.httpUrl ?? 'http://127.0.0.1:3000').replace(/\/+$/, ''),
    token: c.snowluma?.accessToken ?? ''
  };
}

// 与 bridge.allowed 保持一致：allow 列表为空时按 allowAllWhenEmpty 放行
function isAllowed(allowList, denyList, id, allowAllWhenEmpty) {
  const s = String(id);
  if (denyList.includes(s)) return false;
  if (allowList.length > 0) return allowList.includes(s);
  return allowAllWhenEmpty;
}

// 兼容模型把单条消息序列化成 JSON 字符串的情况，例如 "\"你好\"" → "你好"。
function unquoteJsonString(value) {
  if (typeof value !== 'string') return value;
  const t = value.trim();
  if (t.startsWith('"')) {
    try {
      const parsed = JSON.parse(t);
      if (typeof parsed === 'string') return parsed;
    } catch {}
  }
  return value;
}

// 说明：本文件曾经有一对 escapeCqText() / messageSegments()，用于在 MCP 侧构造消息段。
// 它们从来没有被任何工具调用（发送一律走桥接的 /api/send/*，由桥接统一构造文本段并做
// CQ 转义，见 bridge.js 的 onebotSend），属于"看起来在防护、实际是死代码"的假安全。
// 这里直接删除，避免以后有人以为 MCP 侧还有一道 CQ 转义而放松桥接那一层。

async function onebot(action, params = {}) {
  const { httpUrl, token } = getOneBotConfig();
  const res = await fetch(`${httpUrl}/${action}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(params),
    signal: AbortSignal.timeout(15000)
  });
  if (!res.ok) {
    const hint = res.status === 426 ? '；HTTP 426 通常表示 httpUrl 指向了 WebSocket 端口，请检查 config.json 的 snowluma.httpUrl 是否为 OneBot HTTP API 地址' : '';
    throw new Error(`HTTP ${res.status}${hint}`);
  }
  const body = await res.json();
  if (body.status !== 'ok' || body.retcode !== 0) {
    throw new Error(`OneBot ${action} 失败: retcode=${body.retcode} ${body.wording ?? ''}`);
  }
  return body.data;
}

// 桥接控制台/内部 Agent API 访问：二代仿真模式的状态工具都通过这里读写桥接内存态。
function agentApiBase() {
  const port = Number(getConfig().consolePort) || 3100;
  return `http://127.0.0.1:${port}`;
}
function readConsoleToken() {
  // 每次请求都重新读取，优先 config.json 里的 consoleToken，其次 state/console-token，
  // 避免 token 变化后 MCP 仍使用启动时缓存的旧值导致一直 401。
  //
  // 必须与桥接的校验口径**完全一致**（bridge.js 的 startConsoleServer：长度 16~128、
  // 只允许 [A-Za-z0-9_-]，不合法就忽略并回退 state/console-token）。否则用户手填一个
  // 短令牌时桥接会正常运行，而 MCP 拿着这个桥接根本不认的值去请求 —— 每个工具都 401，
  // 且错误信息里看不出原因是"config.json 里的令牌格式不合法"。
  try {
    const c = getConfig();
    const configured = String(c.consoleToken ?? '').trim();
    if (/^[A-Za-z0-9_-]{16,128}$/.test(configured)) return configured;
  } catch {}
  try {
    const tokenFile = path.join(ROOT, 'state', 'console-token');
    return fs.readFileSync(tokenFile, 'utf8').trim();
  } catch {
    return '';
  }
}

/**
 * 把桥接返回的 `error` 变成可读文本。
 *
 * 为什么必须有：桥接个别分支会回一个**对象**（例如 `{code, message}`），直接
 * `new Error(obj)` 会把它 String 成 "[object Object]" —— 模型和运维都读不到任何信息。
 * r3 的已知未修项里就记着 `qq_wait_for_messages` 出现过 `error: "\"Error: [object Object]\""`。
 */
function errorText(value, fallback) {
  if (value && typeof value === 'object' && value.structuredPayload) {
    try { return JSON.stringify(value.structuredPayload); } catch {}
  }
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (value && typeof value === 'object') {
    try {
      const text = JSON.stringify(value);
      if (text && text !== '{}') return text.slice(0, 500);
    } catch {}
    const message = value.message ?? value.msg ?? value.error;
    if (typeof message === 'string' && message.trim()) return message.trim().slice(0, 500);
  }
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return fallback;
}

/**
 * 桥接内部 API 的 HTTP 传输（`node:http` / `node:https`，不经过 undici）。
 *
 * 为什么不能用全局 fetch：Node 的全局 fetch 是 undici，自带 **300 秒 headersTimeout**
 * （以及同量级的 bodyTimeout）。而桥接有几个长任务端点的预算比它长得多：
 * qq_browse 360s（冷启动 + 热身 + 滚动好几屏）、qq_voice_learn / qq_asmr_learn 600s
 * （人声分离 + 转写 + 声学画像）。客户端会在第 301 秒先断，桥接侧却还在跑满自己的预算
 * —— 模型只看到一句超时、以为失败就重试，于是重复学音色、重复刷站，还把桥接的并发槽
 * 占着。`node:http` 没有默认响应超时，等待时长完全由下面这个计时器按调用方预算控制，
 * 从而与桥接预算对齐。
 *
 * 语义与原来的 fetch 版本逐条对齐：请求头仍由 agentHeaders() 生成（含 x-console-token、
 * x-agent-call），响应仍按 JSON 解析（解析失败 → null），非 2xx / ok:false 的判定与
 * 抛错文案不变（调用方按错误字符串匹配的逻辑不受影响）。
 */
function agentHttpJson(path, init = {}) {
  const timeoutMs = Math.max(1, Number(init.timeoutMs) || 15000);
  const url = new URL(`${agentApiBase()}${path}`);
  const transport = url.protocol === 'https:' ? https : http;
  const body = init.body == null ? '' : String(init.body);
  const headers = { ...agentHeaders(init.headers) };
  if (body) headers['content-length'] = Buffer.byteLength(body);
  return new Promise((resolve, reject) => {
    let settled = false;
    let req;
    let res;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(value);
    };
    const timer = setTimeout(() => {
      const error = new Error(`请求超时（${Math.round(timeoutMs / 1000)}s，桥接未在预算内返回）`);
      finish(error);
      req?.destroy(error);
      res?.destroy();
    }, timeoutMs);
    timer.unref?.();
    try {
      req = transport.request({
        hostname: url.hostname,
        port: url.port || (url.protocol === 'https:' ? 443 : 80),
        path: url.pathname + url.search,
        method: init.method || 'GET',
        headers,
        timeout: 0
      }, (response) => {
        res = response;
        const chunks = [];
        response.on('data', (chunk) => { if (!settled) chunks.push(chunk); });
        response.on('error', (error) => finish(error));
        response.on('aborted', () => finish(new Error('桥接响应中断')));
        response.on('close', () => { if (!response.complete) finish(new Error('桥接响应中断')); });
        response.on('end', () => {
          if (settled) return;
          const text = Buffer.concat(chunks).toString('utf8');
          let parsed = null;
          try { parsed = text ? JSON.parse(text) : null; } catch { parsed = null; }
          finish(null, { status: response.statusCode || 0, body: parsed });
        });
      });
      req.on('error', (error) => finish(error));
      req.end(body);
    } catch (error) {
      finish(error);
      req?.destroy();
    }
  });
}

async function agentApi(path, init = {}) {
  const { timeoutMs = 15000, keepBusinessStatus = false, keepDeliveryStatus = false, delivery = false, retry, idempotencyKey, ...rest } = init;
  // 预算再夹一次到宿主上限之内（HOST_TOOL_CAP_MS / WAIT_HOST_MARGIN_MS 在文件后段声明，
  // 这里只在**运行时**读，所有调用都发生在模块初始化之后，不存在 TDZ 问题）。
  // 越过宿主的失败面不是「请求超时」，而是整次工具调用被掐掉、连错误文本都拿不到 ——
  // qq_sing_song 曾经就写 1500000。
  const budgetMs = Math.max(1000, Math.min(Number(timeoutMs) || 15000, HOST_TOOL_CAP_MS - WAIT_HOST_MARGIN_MS));
  const ctx = TOOL_REQUEST_SCOPE.getStore();
  const method = String(rest.method || 'GET').toUpperCase();
  // 有限退避：只有只读 GET 请求才允许自动重试；
  // 发送类请求（delivery:true）绝不自动重发，结果未知时返回「先核对再补发」的结构化错误。
  const safeToRetry = !delivery && method === 'GET';
  const maxAttempts = retry === false ? 1 : (safeToRetry ? 3 : 1);
  const requestKey = idempotencyKey || newRequestId();
  const deadline = Date.now() + budgetMs;
  let response = null;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (attempt && Date.now() >= deadline) {
      if (response) break;
      throw new Error('桥接读取超时');
    }
    const token = (method === 'GET' ? ctx?.activeToken : ctx?.providedToken) || '';
    const baseHeaders = { ...(rest.headers || {}) };
    if (!baseHeaders['x-idempotency-key']) baseHeaders['x-idempotency-key'] = requestKey;
    const attemptInit = scopedRequestInit({ ...rest, headers: baseHeaders }, token);
    try {
      response = await agentHttpJson(path, { ...attemptInit, timeoutMs: Math.max(1, deadline - Date.now()) });
    } catch (error) {
      if (attempt + 1 < maxAttempts && transientNetworkError(error)) {
        const delay = backoffDelay(attempt, null);
        if (Date.now() + delay >= deadline) throw error;
        await sleep(delay);
        continue;
      }
      if (delivery) {
        throw new StructuredToolError({
          ok: false,
          code: 'qq_delivery_unknown',
          retryable: false,
          retryPolicy: 'no-blind-retry',
          error: `发送结果未知：${errorText(error, '传输失败')}。不要直接重发，先用 qq_get_recent_messages 核对 QQ 是否已送达，再只补未送达的内容。`,
          nextAction: { type: 'verify_before_retry', tool: 'qq_get_recent_messages', doNotResendBlindly: true }
        });
      }
      throw error;
    }
    const authFailed = isAuthFailure(response.status, response.body);
    if (authFailed) forgetRejectedToken(ctx, token);
    if (authFailed && attempt + 1 < maxAttempts && Date.now() < deadline && ctx && ctx.providedToken && ctx.providedToken !== token && !ctx.fallbackUsed) {
      // 绑定的可信令牌可能已被轮换：用模型本次带来的 token 回退一次，成功则改绑。
      ctx.fallbackUsed = true;
      ctx.activeToken = ctx.providedToken;
      continue;
    }
    if (TRANSIENT_HTTP.has(response.status) && attempt + 1 < maxAttempts) {
      const delay = backoffDelay(attempt, response.body);
      if (Date.now() + delay >= deadline) break;
      await sleep(delay);
      continue;
    }
    break;
  }
  const { status, body } = response;
  if (isAuthFailure(status, body)) {
    throw new StructuredToolError(authFailurePayload(status, body));
  }
  // 请求确实被桥接成功处理后才刷新绑定，避免把无效/被拒的令牌记成可信。
  if (status >= 200 && status < 300 && body && body.ok !== false && ctx) bindTrustedToken(ctx.key, method === 'GET' ? ctx.activeToken : ctx.providedToken);
  if (keepDeliveryStatus && status === 409 && ['qq_context_changed', 'qq_target_recalled', 'qq_reply_closed'].includes(body?.code) && body.sent === 0) {
    return structuredBridgeError(body, status);
  }
  if (keepDeliveryStatus && body?.code === 'qq_delivery_incomplete' && Array.isArray(body.results)) {
    return structuredBridgeError(body, status);
  }
  if (delivery && (TRANSIENT_HTTP.has(status) || status >= 500)) {
    throw new StructuredToolError({
      ok: false,
      code: 'qq_delivery_unknown',
      httpStatus: status,
      retryable: false,
      retryPolicy: 'no-blind-retry',
      error: `发送结果未知（桥接 API HTTP ${status}）。不要直接重发，先用 qq_get_recent_messages 核对 QQ 是否已送达，再只补未送达的内容。`,
      nextAction: { type: 'verify_before_retry', tool: 'qq_get_recent_messages', doNotResendBlindly: true }
    });
  }
  // 2026-10-29 修复：桥接把机器可读的 readThroughSeq / nextAction 放在 details 里，
  // 但 HTTP 错误到模型手里只剩 error 字符串，details 全被吞掉 —— 于是「throughSeq 越界」
  // 只能靠模型自己猜水位，实测 qq_mark_read 连错 15 次、qq_set_wake_config 连错 6 次。
  if (status < 200 || status >= 300) {
    if (isStructuredBridgeBody(body)) throw new StructuredToolError(structuredBridgeError(body, status));
    throw new Error(withAuthHint(errorText(body?.error ?? body?.message, `桥接 API HTTP ${status}`) + retryHint(body)));
  }
  // 桥接的部分端点会用 200 + {ok:false,error} 表达业务失败（例如发送被审计拦截）。
  // 不检查 body.ok 会把「被拦截」当成「发送成功」上报给模型 —— 模型据此认为消息已发出，
  // 于是不再重试也不告诉用户，是典型的静默错误。
  if (isStructuredBridgeBody(body)) {
    if (keepBusinessStatus && body?.ok !== false && !body?.code) return body;
    throw new StructuredToolError(structuredBridgeError(body, status));
  }
  if (!keepBusinessStatus && body && typeof body === 'object' && body.ok === false) {
    throw new Error(withAuthHint(errorText(body.error, '桥接 API 返回 ok:false（未说明原因）')));
  }
  return body;
}

/**
 * 鉴权类错误的可操作提示。
 * 2026-10-28 审计：reserved2 下桥接强制要求会话令牌，而 qq_get_group_members /
 * qq_get_message_images / qq_send_group_message 等几个工具的 schema 里 token 还是
 * optional（closed-agent 模式确实不需要它，所以不能硬改成 required），于是模型漏传时
 * 只拿到一句「agent token 无效」或「缺少会话令牌」，不知道下一步该干什么。
 * 这里只**追加**提示，原文案保留，不影响按字符串匹配的既有逻辑。
 */
function retryHint(body) {
  if (!body || typeof body !== 'object') return '';
  // 桥接新版已经把水位写进 error 文案，这里再拼一遍就是重复噪音。
  if (/readThroughSeq=/.test(String(body.error ?? ''))) return '';
  const parts = [];
  if (Number.isSafeInteger(body.readThroughSeq)) parts.push(`当前安全水位 readThroughSeq=${body.readThroughSeq}`);
  const next = body.nextAction;
  if (next && typeof next === 'object' && typeof next.tool === 'string') {
    let args = '';
    try { args = JSON.stringify(next.args ?? {}); } catch { args = ''; }
    parts.push(`立刻重试 ${next.tool}(${args})`);
  } else if (body.needWait === true && next === 'qq_wait_for_messages'
      && Number.isSafeInteger(body.suggested?.timeoutMs)
      && !String(body.message ?? '').includes('qq_wait_for_messages(')) {
    parts.push(`先调用 qq_wait_for_messages(purpose="messages", timeoutMs=${body.suggested.timeoutMs})`);
  }
  return parts.length ? `（${parts.join('，')}）` : '';
}

function withAuthHint(text) {
  const raw = String(text ?? '');
  if (!/token 无(效|法)|缺少会话令牌|会话令牌无效|未提供会话令牌/i.test(raw)) return raw;
  if (/唤醒提示里的【会话令牌】/.test(raw)) return raw;
  return `${raw} —— 需要该会话的令牌：从本次唤醒提示里的【会话令牌】取值，作为 token 参数传入（closed-agent 管理员私聊模式下不用传）`;
}

/**
 * 桥接 API 请求头（含控制台令牌、x-agent-call 与调用方附加头）。
 * 拆出来是为了长轮询通道复用同一套鉴权，避免两条通路口径漂移。
 */
function agentHeaders(extra = {}) {
  const consoleToken = readConsoleToken();
  const headers = {
    'content-type': 'application/json',
    ...(consoleToken ? { 'x-console-token': consoleToken } : {}),
    ...(extra ?? {})
  };
  // 声明「这是一次智能体调用」。桥接据此把「没带会话令牌」判定为**拒绝**，而不是
  // 退化成「管理端全权」——所以这个头绝不能随 token 一起被省略。历史上 331/355/379/877
  // 行用 `...(token ? {headers:{...}} : {})` 把整个头省掉了，于是「模型漏传 token」
  // 不是被拒绝，反而提权成控制台权限（confused deputy）。
  // 令牌本身仍然只在真有时才发：/api/status 的模式探测（legacyReadToolAllowed）本来就是
  // 无令牌调用，桥接对它单独放行并按最小对象返回。
  headers['x-agent-call'] = '1';
  return headers;
}

/**
 * 长轮询专用 POST（`node:http`，不经过 undici）。
 *
 * 为什么必须单独一条：Node 的全局 `fetch` 是 undici，自带 300 秒 `headersTimeout`。
 * 而 `qq_wait_for_messages` 的常规用法就是 `timeoutMs=300000` 的沉睡前观察 ——
 * 客户端会在第 301 秒以 `fetch failed / Headers Timeout Error` 断掉，桥接侧的
 * 长轮询却还在跑满自己的预算：AI 拿不到结果只能重试，而 `activeWaits` 仍占着会话
 * （重新等待被 429），于是空转烧 token（见 issue #24）。`node:http` 没有默认响应超时，
 * 超时完全由这里的计时器按调用方预算控制。
 */
async function agentApiLongPoll(path, init = {}) {
  const timeoutMs = Math.max(1000, Number(init.timeoutMs) || 15000);
  const ctx = TOOL_REQUEST_SCOPE.getStore();
  const rawBody = init.body == null ? '' : String(init.body);
  for (let attempt = 0; attempt < 2; attempt++) {
    const token = ctx?.activeToken || '';
    const scoped = scopedRequestInit({ headers: init.headers, body: rawBody }, token);
    const url = new URL(`${agentApiBase()}${path}`);
    const body = scoped.body == null ? '' : String(scoped.body);
    const headers = agentHeaders(scoped.headers);
    headers['content-length'] = Buffer.byteLength(body);
    const result = await new Promise((resolve, reject) => {
      let settled = false;
      let req;
      let res;
      const finish = (error, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) reject(error);
        else resolve(value);
      };
      const timer = setTimeout(() => {
        const error = new Error(`等待超时（${Math.round(timeoutMs / 1000)}s）`);
        finish(error);
        req?.destroy(error);
        res?.destroy();
      }, timeoutMs);
      timer.unref?.();
      try {
        req = http.request({
          hostname: url.hostname,
          port: url.port || 80,
          path: url.pathname + url.search,
          method: init.method || 'GET',
          headers,
          timeout: 0
        }, (response) => {
          res = response;
          const chunks = [];
          let size = 0;
          response.on('data', (chunk) => {
            if (settled) return;
            size += chunk.length;
            // 桥接的 wait 响应本来就是小 JSON；超过 4MB 说明对端异常，别把内存吃光。
            if (size > 4 * 1024 * 1024) {
              finish(new Error('等待响应体过大，已中止'));
              response.destroy();
              return;
            }
            chunks.push(chunk);
          });
          response.on('error', (error) => finish(error));
          response.on('aborted', () => finish(new Error('等待响应中断')));
          response.on('close', () => { if (!response.complete) finish(new Error('等待响应中断')); });
          response.on('end', () => {
            if (settled) return;
            let parsed = null;
            try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { parsed = null; }
            finish(null, { status: response.statusCode || 0, parsed });
          });
        });
        req.on('error', (error) => finish(error));
        req.end(body);
      } catch (error) {
        finish(error);
        req?.destroy();
      }
    });
    if (isAuthFailure(result.status, result.parsed)) {
      forgetRejectedToken(ctx, token);
      if (ctx && ctx.providedToken && ctx.providedToken !== token && !ctx.fallbackUsed) {
        ctx.fallbackUsed = true;
        ctx.activeToken = ctx.providedToken;
        continue;
      }
      throw new StructuredToolError(authFailurePayload(result.status, result.parsed));
    }
    if (result.status >= 200 && result.status < 300 && ctx && ctx.activeToken) bindTrustedToken(ctx.key, ctx.activeToken);
    if (result.status < 200 || result.status >= 300) {
      if (isStructuredBridgeBody(result.parsed)) throw new StructuredToolError(structuredBridgeError(result.parsed, result.status));
      throw new Error(errorText(result.parsed?.error, `桥接 API HTTP ${result.status}`));
    }
    if (result.parsed && typeof result.parsed === 'object' && result.parsed.ok === false) {
      if (isStructuredBridgeBody(result.parsed)) throw new StructuredToolError(structuredBridgeError(result.parsed, result.status));
      throw new Error(errorText(result.parsed.error, '桥接 API 返回 ok:false（未说明原因）'));
    }
    return result.parsed;
  }
  throw new Error('等待失败：令牌重试后仍未通过鉴权');
}

async function authorizeRead(key) {
  // 会话令牌必须显式携带：桥接已把空令牌的请求一律拒绝（避免把该端点变成免鉴权入口）。
  // 旧只读工具没有令牌，因此它们改由 legacyReadToolAllowed() 做模式判定，不再调用本函数。
  throw new Error('旧只读工具没有会话令牌；请使用带会话令牌的 v2 读工具');
}

// 旧只读工具（qq_status 之外的 qq_list_groups / qq_get_group_members / qq_get_group_history）
// 没有会话令牌，因此**只能在封闭 agent（管理员私聊）里使用**。
//
// 这里用「确认是 closed-agent 才放行」的白名单写法，而不是「看到 reserved2 就拒绝」的黑名单写法：
// 桥接的 /api/status 在「带 agent 令牌」时返回的是最小状态对象（不含 mode 字段），
// 用 `status?.mode === 'reserved2'` 判断会得到 undefined ⇒ 黑名单判定为假 ⇒ 旧工具被放行，
// 等于在二代仿真模式下把白名单群名、群成员名单注入模型上下文。
async function legacyReadToolAllowed() {
  const status = await agentApi('/api/status');
  return String(status?.mode ?? '') === 'closed-agent';
}

const server = new McpServer({ name: 'snowluma-safe', version: '0.2.1-r1' });

// ── 工具开关必须在**注册期**生效，而不是只在校验期 ──────────────────────────
//
// 为什么：每个工具的描述 + 参数 schema 都会随 system prompt 在**每一次**请求里重发
// （实测 41 个工具约 8.8k token）。只在校验时 403 的话，被关掉的工具依然占着上下文、
// 依然会让模型看见并调用它（然后拿到一个错误），等于「关了个寂寞」。
//
// 这里用一个注册过滤器统一处理：开关关闭 ⇒ 该工具根本不注册 ⇒ 既省 token 又不给模型误调的机会。
// DSH 在启动时读取工具清单，所以关掉/打开后需要重启 DSH 才会刷新（控制台面板已注明）。
//
// 共用工具 qq_reply 仍由桥接按当前模式做调用校验。
const TOOL_CONFIG_FLAGS = {
  qq_get_prompt: 'getPrompt',
  qq_get_unread_messages: 'getUnread',
  qq_get_recent_messages: 'getRecent',
  qq_social_state: 'socialState',
  qq_mark_read: 'markRead',
  qq_set_wake_config: 'setWakeConfig',
  qq_send_burst: 'sendBurst',
  qq_send_message: 'sendMessage',
  qq_wait_for_messages: 'waitMessages',
  qq_report_feedback: 'feedback',
  qq_get_my_recent_messages: 'getMyRecent',
  qq_get_message_detail: 'getMessageDetail',
  qq_get_active_members: 'getActiveMembers',
  qq_get_group_members: 'getGroupMembers',
  qq_memory_append: 'memory',
  qq_memory_query: 'memory',
  qq_memory_remove: 'memory',
  qq_memory_clear: 'memory',
  qq_slang_query: 'slangQuery',
  qq_slang_submit: 'slangSubmit',
  qq_alias_remember: 'aliasRemember',
  ...Object.fromEntries([...VOICE_OUTPUT_TOOLS, ...VOICE_INPUT_TOOLS].map(name => [name, 'sendVoice'])),
  // 下面这些曾经漏登记。漏一个不是"多注册一个工具"那么轻：桥接那边按 `v2ToolEnabled(flag)`
  // 在**调用期**一律 403，而这里不登记就等于"控制台显示已关闭、模型每次请求仍收到它的完整
  // 描述与参数 schema，然后调用它、再拿到 403"——既白烧 token（本文件开头 176 行起就是为省这份
  // token 才改注册期过滤的），又诱导模型误调。`qq_set_sticker_remark` 默认就是 `false`
  // （见 bridge.js 的 socialV2.tools 默认表），所以此前它一直是"默认关闭却仍然可见"。
  qq_send_poke: 'sendPoke',
  qq_get_message_images: 'getImages',
  qq_get_forward_msg: 'getForwardMsg',
  qq_list_stickers: 'listStickers',
  qq_get_sticker_image: 'getStickerImage',
  qq_send_sticker: 'sendSticker',
  qq_collect_sticker: 'collectSticker',
  qq_get_self_image: 'getSelfImage',
  qq_sticker_note: 'stickerNote',
  qq_set_sticker_remark: 'setStickerRemark',
  qq_send_local_image: 'generateImage',
  qq_video_clip: 'videoClip',
  // 2026-10-28 审计补漏：qq_recall_message 之前没登记，桥接侧只有调用期的
  // v2ToolEnabled('recallMessage')（bridge.js 的 socialV2/tools 里叫 recallMessage），
  // 于是"控制台关掉撤回、模型仍然看得见它、调用再吃 403"。
  qq_recall_message: 'recallMessage',
};
const disabledTools = [];
// 参数别名归并、唤醒配置标准化与注册期 schema 扩写已抽到 mcp-qq-arguments.js（独立可离线测试）；
// 这里只保留注册接入，别名表与归并逻辑不在本文件重复实现。

{
  const registerTool = server.registerTool.bind(server);
  server.tool = (name, ...rest) => {
    const flag = TOOL_CONFIG_FLAGS[name];
    if (!isSocialToolEnabled(name, flag, socialTools, voiceOutputEnabled)) {
      disabledTools.push(`${name}(${flag})`);
      return undefined;
    }
    // ── 会话绑定闸门（SELF_KEY）──────────────────────────────────────────────
    //
    // 在**统一注册点**包一层，而不是逐个改 31 个带 key 的工具 —— 逐改容易漏
    // （新增工具时忘了加），而这里是所有工具必经之路。
    //
    // 判据是「参数表里**声明**了 key」，不是「运行时 arguments 里有没有 key」：
    // 声明才是工具的身份，运行时 arguments 是模型可控的 —— 用它来判断
    // 「该不该校验」等于让攻击者自己选考卷。
    const schema = rest.length >= 2 ? rest[rest.length - 2] : undefined;
    const handler = rest[rest.length - 1];
    const aliases = TOOL_ARGUMENT_ALIASES[name] || {};
    const { shape, required } = prepareToolInputSchema(schema ?? {}, aliases, name);
    const hasTokenParam = Object.prototype.hasOwnProperty.call(shape, 'token');
    const guarded = async (args, ...tail) => {
      let canonicalArgs;
      try { canonicalArgs = normalizeToolArguments(name, args, { aliases, required }); }
      catch (error) {
        const message = '参数错误：' + (error instanceof ArgumentNormalizationError ? error.message : errorText(error, '无法解析工具参数'));
        return { content: [{ type: 'text', text: message }], isError: true };
      }
      // 2026-12-07 验收修复：ASMR 四件套的 key 是「可选、桥接根本不读」的装饰参数，
      // 但旧判据按「schema 声明了 key」强制 selfKeyGuard，不传就报「该会话不可用」。
      // 豁免表是静态声明，不是用运行时 arguments 自证清白，安全边界不放松。
      if (Object.prototype.hasOwnProperty.call(schema, 'key') && !NO_SELF_KEY_TOOLS.has(name)) {
        const denial = selfKeyGuard(canonicalArgs?.key);
        if (denial) {
          return { content: [{ type: 'text', text: denial }], isError: true };
        }
      }
      if (!hasTokenParam) return Promise.resolve(handler(canonicalArgs, ...tail)).then(unwrapStructuredErrorResult);
      // 令牌绑定在**工具调用的请求生命周期**内生效：同一会话已绑定可信令牌时，
      // 模型从旧上下文带来的过期 token 会被可信令牌替换（不改变鉴权口径，桥接仍会校验）。
      const providedToken = typeof canonicalArgs.token === 'string' ? canonicalArgs.token.trim() : '';
      const bindingKey = sessionBindingKey(canonicalArgs.key);
      const boundToken = providedToken && trustedTokenFor(bindingKey);
      const activeToken = boundToken || providedToken;
      if (providedToken) canonicalArgs.token = providedToken;
      const ctx = {
        callId: newRequestId(),
        name,
        key: bindingKey,
        providedToken,
        activeToken,
        fallbackUsed: false
      };
      return TOOL_REQUEST_SCOPE.run(ctx, async () => unwrapStructuredErrorResult(await handler(canonicalArgs, ...tail)));
    };
    // 旧 tool(rawShape) 的默认策略是 strip；改用公开注册接口保留 strict，未知键明确失败。
    return registerTool(name, { description: rest[0], inputSchema: z.object(shape).strict() }, guarded);
  };
}

server.tool(
  'qq_status',
  '查询 QQ 机器人登录状态与账号信息（只读）。',
  {},
  async () => {
    try {
      const login = await onebot('get_login_info');
      let status = {};
      try { status = await onebot('get_status'); } catch {}
      return { content: [{ type: 'text', text: serializeModelData({ ...login, online: status.online, good: status.good }) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `查询失败：${errorText(error, '未知错误')}` }], isError: true };
    }
  }
);

// ── 旧只读工具：**按启动时的桥接模式决定是否注册** ─────────────────────────
//
// 为什么必须在注册期就砍掉（而不是只在调用期 403）：
//   每个工具的描述 + 参数 schema 都随 system prompt 在**每一次**请求里重发。
//   实测一份 reserved2 会话的请求头是「58 个工具 / 45.5 KB schema（≈14k token/次）」，
//   其中 3 个旧只读工具在 reserved2 下**必然**返回 403，却照样占着 2500+ 字节；
//   更要命的是它们会诱导模型误调（实测 turn10 有一次 qq_get_group_members → 403，白烧一步）。
//   本文件开头（TOOL_CONFIG_FLAGS 那段）已经为「关掉的工具」立过同样的规矩，这里补齐模式维度。
//
// 语义：旧只读工具没有会话令牌，`legacyReadToolAllowed()` 只放行 closed-agent。
//   所以只有在 closed-agent 下注册它们才有意义。探测失败（读不到状态文件）时按「注册」处理：
//   那种情况下所有 QQ 工具都不可用，少注册只会让模型看到更少的失败路径，不必激进。
//
// ⚠️ 为什么读 `state/mode.json` 而**不**去问 `/api/status`：
//   注册发生在模块加载期，走网络就得用 top-level await；而本文件会被若干离线回归
//   （test-audit-security-mcp.mjs）用 `vm`/`new Function` 求值，那里没有 TLA —— 会直接
//   `ReferenceError: await is not defined`，把整批断言打红。模式文件是桥接每次切换模式时
//   原子写出的（bridge.js 的 writeMode），与 `/api/status` 同源，读盘既准确又是同步的。
const bootBridgeMode = (() => {
  try {
    const raw = fs.readFileSync(path.join(ROOT, 'state', 'mode.json'), 'utf8');
    const parsed = JSON.parse(raw);
    return String(parsed?.mode ?? '').trim();
  } catch { return ''; }
})();
const registerLegacyReadTools = bootBridgeMode === '' || bootBridgeMode === 'closed-agent';
if (!registerLegacyReadTools) {
  console.error(`[snowluma-safe] 当前桥接模式 ${bootBridgeMode}：不注册旧只读工具（qq_list_groups / qq_get_group_history），改用带令牌的 v2 读工具`);
}

if (registerLegacyReadTools) {
server.tool(
  'qq_list_groups',
  '列出机器人所在的全部 QQ 群（只读）：群号、群名。',
  {},
  async () => {
    // 旧只读工具没有 agent token：只允许在封闭 agent（管理员私聊）里使用。
    // 判定失败一律拒绝（fail-closed），不依赖「看到某个模式才拒绝」的黑名单写法。
    try {
      if (!(await legacyReadToolAllowed())) {
        return { content: [{ type: 'text', text: '旧只读工具仅在封闭 agent（管理员私聊）模式可用；其它模式请使用带会话令牌的 v2 读工具' }], isError: true };
      }
    } catch (error) {
      return { content: [{ type: 'text', text: `无法确认当前模式，拒绝执行：${errorText(error, '未知错误')}` }], isError: true };
    }
    try {
      const a = getAccess();
      const data = await onebot('get_group_list');
      const list = (Array.isArray(data) ? data : (data?.data ?? []))
          .filter((g) => isAllowed(a.allowGroups, a.denyGroups, g.group_id, a.allowAllWhenEmpty))
          .map((g) => ({ group_id: g.group_id, group_name: g.group_name }));
      return { content: [{ type: 'text', text: serializeModelData(list) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `查询失败：${errorText(error, '未知错误')}` }], isError: true };
    }
  }
);
}

// 二代群聊绑定本群。封闭模式绑定管理员私聊，查询目标通过 groupId 单独传入。
server.tool(
  'qq_get_group_members',
  '列出允许访问的群成员及 QQ 号、昵称和群名片。二代群聊只能查本群。封闭模式管理员私聊使用自己的 key 和 token，再用 groupId 指定群。QQ 号取返回里的 userId。',
  {
    key: z.string().describe('当前会话 key。群聊填 group:本群群号，封闭模式填 private:管理员QQ号'),
    token: z.string().describe('当前会话的令牌（见唤醒提示中的【会话令牌】）'),
    groupId: z.union([z.number(), z.string()]).optional().describe('只在封闭模式管理员私聊查询时填写目标群号'),
    limit: z.number().optional().describe('最多返回多少成员，默认 50，最大 100')
  },
  async ({ key, token, groupId, limit }) => {
    try {
      const q = new URLSearchParams({ key });
      if (groupId != null) q.set('groupId', String(groupId));
      if (limit != null) q.set('limit', String(limit));
      const data = await agentApi(`/api/socialV2/group-members?${q.toString()}`, { headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `获取群成员失败：${errorText(error, '未知错误')}` }], isError: true };
    }
  }
);

server.tool(
  'qq_selfcheck',
  '检查桥接、QQ 网关及本地画图、语音、唱歌等依赖的健康状态。相关工具报错或对方要求诊断时使用。返回各项状态，standby 表示服务按需启动。',
  {
    key: z.string().describe('当前会话 key，格式 group:群号 或 private:QQ号'),
    token: z.string().describe('当前会话的令牌（见唤醒提示中的【会话令牌】）')
  },
  async ({ key, token }) => {
    try {
      const q = new URLSearchParams({ key });
      const data = await agentApi(`/api/selfcheck?${q}`, { headers: { 'x-agent-token': token }, timeoutMs: 90000 });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `自检失败：${errorText(error, '未知错误')}` }], isError: true };
    }
  }
);

if (registerLegacyReadTools) {
server.tool(
  'qq_get_group_history',
  '获取指定群的最近消息历史（只读）。messageSeq 可选：从该消息序号往前取。注意：是否可用取决于 SnowLuma 是否实现 get_group_msg_history。',
  { groupId: z.union([z.number(), z.string()]).describe('群号'), messageSeq: z.number().optional().describe('起始消息序号（可选）') },
  async ({ groupId, messageSeq }) => {
    const g = String(groupId);
    try {
      if (!(await legacyReadToolAllowed())) {
        return { content: [{ type: 'text', text: '旧只读工具仅在封闭 agent（管理员私聊）模式可用；其它模式请使用带会话令牌的 v2 读工具' }], isError: true };
      }
    } catch (error) {
      return { content: [{ type: 'text', text: `无法确认当前模式，拒绝读取：${errorText(error, '未知错误')}` }], isError: true };
    }
    const a = getAccess();
    if (!isAllowed(a.allowGroups, a.denyGroups, g, a.allowAllWhenEmpty)) {
      return { content: [{ type: 'text', text: `拒绝：群 ${g} 不在只读白名单中` }], isError: true };
    }
    try {
      const params = { group_id: Number(g) };
      if (messageSeq !== undefined) params.message_seq = messageSeq;
      const data = await onebot('get_group_msg_history', params);
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `查询失败：${errorText(error, '未知错误')}` }], isError: true };
    }
  }
);
}

server.tool(
  'qq_reply',
  '在指定 QQ 群里引用/回复某条消息，并发送一条文本。适合群消息很多、需要明确“我回的是哪条”时使用；replyToMessageId 是被引用消息的 id（非零整数，QQ 消息 id 可能为负数），可先用 qq_get_recent_messages / qq_get_unread_messages / qq_get_message_detail 查到具体消息内容和 id。发送前桥接会校验该 id 存在且属于当前会话。二代模式下这是你正常可用的引用工具，但不要每条都引用。只有以下情况才需要引用：① 你这条消息指向的人或消息并非最新一条别人的消息（也就是你在回更早的某条）；② 你连续几句话里不同消息指代的是不同的消息或不同的人。其他情况（上下文唯一、刚在接同一条最新消息）不要引用，别让对方猜，也别为了用工具而用。reserved2 下调用时必须携带会话令牌 token。目标群必须命中系统白名单（config.json 的 allow.groups），否则拒绝。',
  {
    groupId: z.union([z.number(), z.string()]).describe('群号（必须在白名单内）'),
    replyToMessageId: z.union([z.number(), z.string()]).describe('被引用/回复的消息 id（非零整数，可为负数）'),
    message: z.string().describe('要发送的文本，纯文本，不要用 Markdown 或 CQ 码'),
    token: z.string().optional().describe('二代会话令牌（reserved2 模式下必填；closed-agent 模式不需要）')
  },
  async ({ groupId, replyToMessageId, message, token }) => {
    try {
      const cleanMessage = unquoteJsonString(message);
      const data = await agentApi('/api/send/reply', {
        method: 'POST',
        ...(token ? { headers: { 'x-agent-token': token } } : {}),
        body: JSON.stringify({ groupId: String(groupId), replyToMessageId, message: cleanMessage, token: token || undefined }),
        keepDeliveryStatus: true,
        delivery: true
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }], ...(data?.ok === false ? { isError: true } : {}) };
    } catch (error) {
      return { content: [{ type: 'text', text: `发送失败：${errorText(error, '未知错误')}` }], isError: true };
    }
  }
);

server.tool(
  'qq_get_prompt',
  '查看当前二代仿真模式的提示词/角色/推荐值/可用工具/当前唤醒配置（只读）。',
  { key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'), token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）') },
  async ({ key, token }) => {
    try {
      const data = await agentApi(`/api/socialV2/prompt?key=${encodeURIComponent(key)}`, { headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `获取提示词失败：${errorText(error, '未知错误')}` }], isError: true };
    }
  }
);

server.tool(
  'qq_get_unread_messages',
  '查看未读消息，不自动标记已读。大量积压或快照 partial=true 时，用 afterSeq=readThroughSeq 从水位后按时间顺序补读；从最早未读开始传 0。',
  {
    key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    limit: z.number().optional().describe('最多返回条数，默认 30，最大 100'),
    afterSeq: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional().describe('读取本地 seq 大于此水位的最早一页；省略则沿用返回最新一页的旧行为')
  },
  async ({ key, token, limit, afterSeq }) => {
    try {
      const data = await agentApi(`/api/socialV2/unread?key=${encodeURIComponent(key)}&limit=${limit ?? 30}${afterSeq === undefined ? '' : `&afterSeq=${afterSeq}`}`, { headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `获取未读消息失败：${errorText(error, '未知错误')}` }], isError: true };
    }
  }
);

server.tool(
  'qq_get_recent_messages',
  '查看指定会话的最近消息（只读），支持 offset 扩大范围。',
  {
    key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    limit: z.number().optional().describe('最多返回条数，默认 20，最大 100'),
    offset: z.number().optional().describe('跳过最近 N 条，用于向前翻看更早消息，默认 0')
  },
  async ({ key, token, limit, offset }) => {
    try {
      const data = await agentApi(`/api/socialV2/recent?key=${encodeURIComponent(key)}&limit=${limit ?? 20}&offset=${offset ?? 0}`, { headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `获取最近消息失败：${errorText(error, '未知错误')}` }], isError: true };
    }
  }
);

server.tool(
  'qq_social_state',
  '查看指定会话的二代仿真状态：WakeConfig、未读数、上次唤醒原因、上次发言时间等（只读）。',
  { key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'), token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）') },
  async ({ key, token }) => {
    try {
      const data = await agentApi(`/api/socialV2/state?key=${encodeURIComponent(key)}`, { headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `获取状态失败：${errorText(error, '未知错误')}` }], isError: true };
    }
  }
);

server.tool(
  'qq_mark_read',
  '确认指定会话已查看的消息；throughSeq 用读取结果给的 readThroughSeq。若工具返回 needWait，按返回的观察建议先调用 qq_wait_for_messages。',
  {
    key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    throughSeq: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional().describe('本次确认已读的消息水位，使用已查看结果中的 readThroughSeq；不会清除更晚到达的消息')
  },
  async ({ key, token, throughSeq }) => {
    try {
      const data = await agentApi('/api/socialV2/mark-read', { method: 'POST', body: JSON.stringify({ key, throughSeq }), headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `标记已读失败：${errorText(error, '未知错误')}` }], isError: true };
    }
  }
);

server.tool(
  'qq_set_wake_config',
  '设置下一次唤醒的触发条件（点名、关键词、指定成员等）。缺省字段保留原值；可传 readThroughSeq 同时确认已读。若工具返回 needWait，按返回的观察时长先等待，再收尾。',
  {
    key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    throughSeq: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional().describe('可同时确认已读：使用已查看结果中的 readThroughSeq，省去额外 qq_mark_read；不传则只设置唤醒配置。若 markRead 工具被关闭，该水位会被忽略，本工具只设置唤醒配置'),
    config: z.object({
      mode: z.string().optional().describe('diving=潜水，active=活跃；兼容 silent/quiet/sleep/normal/潜水/安静/正常 表示 diving'),
      infinite: z.boolean().optional().describe('true=无限期，只有条件命中才唤醒；false=有限时间'),
      sleepMs: z.number().optional().describe('有限潜水毫秒数（从当前时间起算）'),
      sleepUntil: z.string().optional().describe('有限潜水截止时间 ISO 字符串，优先级高于 sleepMs'),
      triggers: z.object({
        atMention: z.boolean().optional().describe('被 @ 或引用自己时唤醒'),
        nameMention: z.boolean().optional().describe('被叫名字/昵称时唤醒'),
        speakerIds: z.array(z.union([z.number(), z.string()])).max(20).optional().describe('指定群友 QQ 号数组：这些群友中任意一位发言时唤醒（可选，最多 20 个，不设置则不启用；私聊不适用，设置会被桥接清除；可从 qq_get_active_members / qq_get_group_members / qq_get_message_detail 的 userId/user_id 获取）'),
        keywords: z.union([z.array(z.union([z.string(), z.number()])), z.string()]).optional().describe('出现任意关键词时唤醒；可传数组或逗号/顿号/空白分隔的字符串'),
        question: z.boolean().optional().describe('被直接提问/点名挑战时唤醒'),
        poke: z.boolean().optional().describe('有人拍一拍时唤醒（群聊包括拍你和拍别人，私聊为对方拍你）'),
        anyMessage: z.boolean().optional().describe('任意新消息都唤醒（活跃模式）'),
        probability: z.number().optional().describe('普通消息按该概率随机唤醒（0~1）'),
        at: z.boolean().optional().describe('atMention 的别名'),
        name: z.boolean().optional().describe('nameMention 的别名'),
        keyword: z.union([z.array(z.union([z.string(), z.number()])), z.string(), z.boolean()]).optional().describe('keywords 的别名，需要具体关键词；布尔值会明确拒绝'),
        prob: z.number().optional().describe('probability 的别名')
      }).strict().optional(),
      batchWindowMs: z.number().optional().describe('多条消息合并唤醒窗口（毫秒，>=1000）')
    }).strict().describe('要设置的唤醒配置，缺省字段保留原值；未知字段会明确报错')
  },
  async ({ key, token, config, throughSeq }) => {
    try {
      const canonicalConfig = normalizeWakeArguments(config);
      const data = await agentApi('/api/socialV2/wake-config', { method: 'POST', body: JSON.stringify({ key, config: canonicalConfig, throughSeq }), headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `设置唤醒配置失败：${errorText(error, '未知错误')}` }], isError: true };
    }
  }
);

server.tool(
  'qq_send_burst',
  '在指定 QQ 群分多条发送消息（二代仿真模式专用），桥接会按真人化随机间隔发送。暂不支持引用，需要引用请用 qq_reply。注意：数组里的每个字符串就是一条 QQ 消息，字符串内部不要用空格分隔中文短句，需要多条请用数组元素；每条消息要读起来完整，不要把同一句话拆到两条里。 回执 results 按传入顺序从 1 编号，只补明确失败的条目，未确认先在 QQ 核对。',
  {
    groupId: z.union([z.number(), z.string()]).describe('群号（必须在白名单内）'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    messages: z.union([z.array(z.string()).min(1), z.string()]).describe('要发送的消息数组，每条为纯文本；也兼容传入 JSON 数组字符串'),
    force: z.boolean().optional().describe('旧版兼容字段。外发由当前 QQ 回合决定；DSH 手打内容请由操作者在桥接控制台发送。')
  },
  async ({ groupId, token, messages, force }) => {
    try {
      const key = `group:${groupId}`;
      let finalMessages = messages;
      if (typeof finalMessages === 'string') {
        const trimmed = finalMessages.trim();
        // 兼容模型把数组序列化成 JSON 字符串传入的情况，例如 "[...]"。
        if (trimmed.startsWith('[')) {
          try {
            const parsed = JSON.parse(trimmed);
            if (Array.isArray(parsed)) finalMessages = parsed.map(String);
          } catch {}
        } else if (trimmed.startsWith('"')) {
          // 兼容模型把单条消息序列化成 JSON 字符串的情况，例如 "\"你好\"" → "你好"。
          try {
            const parsed = JSON.parse(trimmed);
            if (typeof parsed === 'string') finalMessages = parsed;
            else if (Array.isArray(parsed)) finalMessages = parsed.map(String);
          } catch {}
        }
      }
      const data = await agentApi('/api/socialV2/send-burst', {
        method: 'POST',
        body: JSON.stringify({ key, messages: finalMessages, force: force === true }),
        headers: { 'x-agent-token': token },
        timeoutMs: 300000,
        keepDeliveryStatus: true,
        delivery: true
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }], ...(data?.ok === false ? { isError: true } : {}) };
    } catch (error) {
      return { content: [{ type: 'text', text: `分条发送失败：${errorText(error, '未知错误')}` }], isError: true };
    }
  }
);

server.tool(
  'qq_send_message',
  '统一发送工具：可发一条或多条，可引用某条消息，可自定义/按字数计算条间时间差。二代仿真模式专用。注意：字符串=一条消息，数组=多条消息；每个字符串内部不要用空格分隔中文短句，需要多条请用数组元素；每条消息要读起来完整，不要把同一句话拆到两条里。只有以下情况才需要传 replyToMessageId 引用：① 你这条消息指向的人或消息并非最新一条别人的消息（也就是你在回更早的某条）；② 你连续几句话里不同消息指代的是不同的消息或不同的人。其他情况（上下文唯一、刚在接同一条最新消息）不要引用，别让对方猜，也别为了用工具而用。 qq_context_changed 整批未发，先补读再决定是否重写。qq_target_recalled 表示原消息已撤回，放弃回复。回执 results 按传入顺序从 1 编号，只补明确失败的条目，未确认先在 QQ 核对。',
  {
    key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    messages: z.union([z.string(), z.array(z.string()).min(1)]).describe('要发送的内容：字符串=一条；数组=分多条'),
    targetSeq: z.number().int().positive().optional().describe('群聊填你正在回复的原话 seq，用于判断对象和检查新补充，QQ 上不会显示引用。需要可见引用时同时传对应的 replyToMessageId。'),
    replyToMessageId: z.union([z.number(), z.string()]).optional().describe('要引用/回复的消息 id（非零整数，可为负数，可选）'),
    atUserId: z.union([z.number(), z.string()]).optional().describe('要 @ 的群成员 QQ 号（群聊中用于点名某个人；与引用二选一即可，不要滥用）'),
    gapMode: z.enum(['auto', 'fixed', 'byLength']).optional().describe('auto=桥接随机；fixed=固定间隔；byLength=按字数计算'),
    gapMs: z.number().optional().describe('fixed 模式下的统一间隔（毫秒）'),
    gaps: z.array(z.number()).optional().describe('fixed 模式下逐条间隔（长度=条数-1）'),
    force: z.boolean().optional().describe('旧版兼容字段。外发由当前 QQ 回合决定；DSH 手打内容请由操作者在桥接控制台发送。')
  },
  async ({ key, token, messages, targetSeq, replyToMessageId, atUserId, gapMode, gapMs, gaps, force }) => {
    try {
      let finalMessages = messages;
      if (typeof finalMessages === 'string') {
        const trimmed = finalMessages.trim();
        // 兼容模型把数组序列化成 JSON 字符串传入的情况，例如 "[...]"。
        if (trimmed.startsWith('[')) {
          try {
            const parsed = JSON.parse(trimmed);
            if (Array.isArray(parsed)) finalMessages = parsed.map(String);
          } catch {}
        } else if (trimmed.startsWith('"')) {
          // 兼容模型把单条消息序列化成 JSON 字符串的情况，例如 "\"你好\"" → "你好"。
          try {
            const parsed = JSON.parse(trimmed);
            if (typeof parsed === 'string') finalMessages = parsed;
            else if (Array.isArray(parsed)) finalMessages = parsed.map(String);
          } catch {}
        }
      }
      const data = await agentApi('/api/socialV2/send-message', {
        method: 'POST',
        body: JSON.stringify({ key, messages: finalMessages, targetSeq, replyToMessageId, atUserId: atUserId ?? null, gapMode, gapMs, gaps, force: force === true }),
        headers: { 'x-agent-token': token },
        timeoutMs: 300000,
        keepDeliveryStatus: true,
        delivery: true
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }], ...(data?.ok === false ? { isError: true } : {}) };
    } catch (error) {
      return { content: [{ type: 'text', text: `发送失败：${errorText(error, '未知错误')}` }], isError: true };
    }
  }
);

server.tool(
  'qq_recall_message',
  '撤回消息（QQ 只允许撤回自己近 2 分钟内发的消息；群管理可以撤群友的）。不传 messageId 就撤回自己刚发的最后一条，count 可以一次收掉连发的多条（1~10）；传 messageId（真实 id 或 qq_get_recent_messages 里的本地 seq）就撤那一条。发错话、发重复、手滑多按了一下，都用它收回来——比在群里道歉自然。撤回后本地记录会标记 recalled，不要再假装那条消息还在。',
  {
    key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    messageId: z.union([z.number(), z.string()]).optional().describe('要撤回的消息 id（可为负数）或本地 seq；省略则撤回自己最近发的'),
    count: z.number().optional().describe('不传 messageId 时撤回自己最近几条，默认 1，最大 10'),
    dryRun: z.boolean().optional().describe('true=只列出将被撤回的目标、不真撤（不确定撤哪条时先用它看一眼）')
  },
  async ({ key, token, messageId, count, dryRun }) => {
    try {
      const data = await agentApi('/api/socialV2/recall-message', {
        method: 'POST',
        body: JSON.stringify({ key, messageId, count, dryRun: dryRun === true }),
        headers: { 'x-agent-token': token },
        timeoutMs: 60000
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `撤回失败：${errorText(error, '未知错误')}` }], isError: true };
    }
  }
);

if (cfg.socialV2?.tools?.sendPoke !== false) {
  server.tool(
    'qq_send_poke',
    '发送 QQ 拍一拍（群聊/私聊）。适合用“戳一下”代替一句废话、提醒对方、自然回应别人的拍一拍，或偶尔主动戳一下正在聊的人/熟人——这样更拟真；但别频繁，真人不会一直戳人。群聊必须传 targetUserId（要拍的群友 QQ 号，可从 qq_get_active_members / qq_get_message_detail 的 userId 获取）；私聊可不传 targetUserId（默认拍当前私聊对象）。reserved2 下必须携带会话令牌 token，发送会受桥接白名单与发送频率限制。',
    {
      key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
      targetUserId: z.union([z.number(), z.string()]).optional().describe('要拍的群友 QQ 号（群聊必填；私聊可选）'),
      force: z.boolean().optional().describe('旧版兼容字段。外发由当前 QQ 回合决定；DSH 手打内容请由操作者在桥接控制台发送。')
    },
    async ({ key, token, targetUserId, force }) => {
      try {
        const data = await agentApi('/api/socialV2/send-poke', {
          method: 'POST',
          body: JSON.stringify({ key, targetUserId: targetUserId != null ? String(targetUserId) : '', force: force === true }),
          headers: { 'x-agent-token': token },
          timeoutMs: 60000
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `拍一拍失败：${errorText(error, '未知错误')}` }], isError: true };
      }
    }
  );
}

/**
 * 桥接侧比 timeoutMs 可能多跑的那一段。
 *
 * 为什么需要：/api/socialV2/wait 在 messages 用途下先等新消息，等到之后还要再跑一个
 * quietMs 静默窗口，其上界是 `timeoutMs + maxQuietMs + 5000`，而 maxQuietMs 被夹在
 * [minQuietAfterNewMs, min(120000, maxMs)] —— 也就是最多 t+125000ms。
 * 客户端看门狗如果只算 `timeoutMs + quietMs + 20000`，在 timeoutMs=600000 时就是 630s、
 * 而服务端要跑 725s：主轴先断、对端还在跑，模型只能重试，会话还被 activeWaits 占着。
 */
const SERVER_WAIT_GRACE_MS = 125000;

/**
 * DSH 单次工具调用的硬上限（`profiles/desktop/cordis.patch.yml` 的 toolCallTimeoutMs = 725000）。
 * 越过它就不是「等待超时」这么体面的失败，而是整次工具调用被宿主掐掉、连错误文本都拿不到。
 */
const HOST_TOOL_CAP_MS = 725000;

/** 留给序列化/回包的余量，避免看门狗和宿主上限撞在同一毫秒上。 */
const WAIT_HOST_MARGIN_MS = 25000;

/**
 * 真正下发给桥接的 timeoutMs 上限。
 * 推导：桥接最坏耗时 = timeoutMs + SERVER_WAIT_GRACE_MS，必须 < HOST_TOOL_CAP_MS - 余量。
 * 725000 - 125000 - 25000 = 575000；再留 15000 的传输余量得 560000。
 * 收尾现在由桥接自动完成，常规等待远在它之下，日常用不满这个上限。
 */
const MAX_WAIT_TIMEOUT_MS = 560000;


server.tool(
  'qq_wait_for_messages',
  'purpose="reply" 只在回复前确认短静默：已安静足够立即返回，不算沉睡前观察。purpose="messages" 等后续消息，也用于沉睡前观察。看 newMessages 和 readThroughSeq；canSleepNow=true 可直接收尾，否则按 hint 或 needWait 建议的时长再观察，不用反复试收尾。',
  {
    key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    purpose: z.enum(['messages', 'reply']).optional().describe('默认 messages：等新消息/回复/睡前观察；reply：回复前短静默，计入最后来信后已过去的时间，绝不授予睡前观察资格'),
    timeoutMs: z.number().optional().describe('等待预算毫秒数，默认 30000、最大 560000（超过会被夹到 560000：宿主单次工具调用上限 725000ms，桥接侧最多再延 125000ms）；reply 达到静默即返回，不必等满；收尾必须靠你自己等满一轮（桥接不再自动收尾、不再代你计时），传够后台 preSleepWaitMs（默认 180000）'),
    minNewMessages: z.number().optional().describe('仅 messages 用途，默认 1。群聊中此值是合批目标，已有消息会在短窗口内返回。'),
    quietMs: z.number().optional().describe('静默窗口毫秒数。reply 从最后来信开始计时，群聊静默窗口最多 4000ms，reply 总预算最多 6000ms。')
  },
  async ({ key, token, purpose, timeoutMs, minNewMessages, quietMs }) => {
    try {
      // 必须走长轮询通道：全局 fetch（undici）有 300s headersTimeout，而沉睡前观察
      // （本机 180s、默认 300s）和任何长等待都会超过它（见 agentApiLongPoll 的说明）。
      // 没传 timeoutMs 就**不下发**这个字段：桥接侧的默认值（wait.defaultMs，30000）
      // 才是唯一权威，这里再造一个默认值只会让两边的默认值各说各话。
      const hasTimeout = timeoutMs !== undefined && timeoutMs !== null && Number.isFinite(Number(timeoutMs));
      const requestedTimeoutMs = hasTimeout ? Number(timeoutMs) : 30000;
      // 夹住下发的预算：桥接在「等到新消息」后还会再跑一个静默窗口（上界 +125000ms），
      // 而宿主对单次工具调用只有 725000ms（toolCallTimeoutMs）；两者相加越界时失败面是整次调用被掐，
      // 连「等待超时」都读不到。所以先夹预算，再给看门狗留余量。
      const effectiveTimeoutMs = Math.max(0, Math.min(Math.round(requestedTimeoutMs), MAX_WAIT_TIMEOUT_MS));
      const clamped = hasTimeout && effectiveTimeoutMs !== Math.round(requestedTimeoutMs);
      const data = await agentApiLongPoll('/api/socialV2/wait', {
        method: 'POST',
        body: JSON.stringify({
          key,
          purpose,
          ...(hasTimeout ? { timeoutMs: effectiveTimeoutMs } : {}),
          minNewMessages,
          quietMs
        }),
        headers: { 'x-agent-token': token },
        timeoutMs: Math.min(
          HOST_TOOL_CAP_MS - WAIT_HOST_MARGIN_MS,
          effectiveTimeoutMs + Math.max(Number(quietMs) || 0, 10000) + 20000 + SERVER_WAIT_GRACE_MS
        )
      });
      const note = clamped
        ? `\n（已把 timeoutMs 从 ${Math.round(requestedTimeoutMs)}ms 夹到 ${effectiveTimeoutMs}ms：宿主单次工具调用上限 ${HOST_TOOL_CAP_MS}ms，桥接侧最多再延 ${SERVER_WAIT_GRACE_MS}ms）`
        : '';
      return { content: [{ type: 'text', text: serializeModelData(data) + note }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `等待失败：${errorText(error, '未知错误')}` }], isError: true };
    }
  }
);

server.tool(
  'qq_report_feedback',
  '向控制台/管理端反馈 AI 遇到的问题、困惑或需要管理员介入的情况。',
  {
    key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    level: z.enum(['info', 'warning', 'error']).optional().describe('反馈级别，默认 info'),
    message: z.string().describe('反馈内容')
  },
  async ({ key, token, level, message }) => {
    try {
      const data = await agentApi('/api/socialV2/feedback', {
        method: 'POST',
        body: JSON.stringify({ key, level, message }),
        headers: { 'x-agent-token': token }
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `反馈失败：${errorText(error, '未知错误')}` }], isError: true };
    }
  }
);

server.tool(
  'qq_get_my_recent_messages',
  '查看自己最近发过的消息（只读），避免重复/保持人设。',
  {
    key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    limit: z.number().optional().describe('最多返回条数，默认 10，最大 50')
  },
  async ({ key, token, limit }) => {
    try {
      const data = await agentApi(`/api/socialV2/my-recent?key=${encodeURIComponent(key)}&limit=${limit ?? 10}`, { headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `获取自己消息失败：${errorText(error, '未知错误')}` }], isError: true };
    }
  }
);

server.tool(
  'qq_get_message_detail',
  '按 message_id / 本地 seq 查看单条消息的发送者、引用信息与正文（只读）。注意：正文最多返回 200 字符，textTruncated=true 表示被截断，这里不是读取长消息全文的入口。',
  {
    key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    messageId: z.union([z.number(), z.string()]).describe('要查看的消息 id（QQ 消息 id 可能为负数）')
  },
  async ({ key, token, messageId }) => {
    try {
      const data = await agentApi(`/api/socialV2/message-detail?key=${encodeURIComponent(key)}&messageId=${encodeURIComponent(String(messageId))}`, { headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `获取消息详情失败：${errorText(error, '未知错误')}` }], isError: true };
    }
  }
);

server.tool(
  'qq_get_active_members',
  '查看最近活跃成员列表（只读），帮助判断话题参与者。',
  {
    key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    limit: z.number().optional().describe('最多返回人数，默认 10，最大 20')
  },
  async ({ key, token, limit }) => {
    try {
      const data = await agentApi(`/api/socialV2/active-members?key=${encodeURIComponent(key)}&limit=${limit ?? 10}`, { headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `获取活跃成员失败：${errorText(error, '未知错误')}` }], isError: true };
    }
  }
);

server.tool(
  'qq_memory_append',
  '记录一条轻量记忆：activeTopic=进行中的话题；pendingThought=你想说但还没说的话；memberImpression=对某位群友的印象。记忆会持久化，并在后续唤醒/qq_get_prompt 中自动出现。',
  {
    key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    category: z.enum(['activeTopic', 'pendingThought', 'memberImpression']).describe('记忆类别'),
    content: z.string().describe('记忆内容，例如话题、想说的话、对某人的印象标签'),
    extra: z.object({
      target: z.string().optional().describe('memberImpression 时的群友名字/昵称'),
      participants: z.array(z.string()).optional().describe('activeTopic 的参与者列表'),
      pendingQuestion: z.string().optional().describe('activeTopic 里还没问出口的问题'),
      motivation: z.string().optional().describe('pendingThought 的动机，如 curiosity/sociability'),
      expiresAtMs: z.number().optional().describe('pendingThought 过期毫秒数，默认 2 小时')
    }).optional().describe('附加信息')
  },
  async ({ key, token, category, content, extra }) => {
    try {
      const data = await agentApi('/api/socialV2/memory-append', {
        method: 'POST',
        body: JSON.stringify({ key, category, content, extra: extra || {} }),
        headers: { 'x-agent-token': token }
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `记忆写入失败：${errorText(error, '未知错误')}` }], isError: true };
    }
  }
);

server.tool(
  'qq_alias_remember',
  '把一条确认过的外号记进长期外号表。群聊写本群，主人的私聊写全局。同名同作用域的未锁定条目会更新，锁定条目由控制台管理。回执只带本次写入的条目。',
  {
    key: z.string().describe('当前会话 key，使用 group:群号 或主人的 private:QQ号'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    name: z.string().describe('对方在群里显示的名字（群名片优先，没有就昵称），最多 40 字'),
    alias: z.string().describe('外号/叫法，多个用 / 分隔，最多 40 字'),
    note: z.string().optional().describe('备注：谁在什么时候说的、什么场合这么叫，最多 80 字')
  },
  async ({ key, token, name, alias, note }) => {
    try {
      const data = await agentApi('/api/socialV2/alias', {
        method: 'POST',
        body: JSON.stringify({ key, name, alias, note: note || '' }),
        headers: { 'x-agent-token': token }
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `记外号失败：${errorText(error, '未知错误')}` }], isError: true };
    }
  }
);
server.tool(
  'qq_memory_query',
  '查看当前会话的轻量记忆：进行中的话题、你想说但还没说的话、对群友的印象（只读）。',
  {
    key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    category: z.enum(['activeTopic', 'pendingThought', 'memberImpression']).optional().describe('可选：只看某一类记忆')
  },
  async ({ key, token, category }) => {
    try {
      const q = new URLSearchParams({ key });
      if (category) q.set('category', category);
      const data = await agentApi(`/api/socialV2/memory?${q.toString()}`, { headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `记忆读取失败：${errorText(error, '未知错误')}` }], isError: true };
    }
  }
);

server.tool(
  'qq_memory_remove',
  '删除一条轻量记忆：activeTopic/pendingThought 用 content 匹配原文删除；memberImpression 用 target 参数指定群友名字删除。',
  {
    key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    category: z.enum(['activeTopic', 'pendingThought', 'memberImpression']).describe('记忆类别'),
    content: z.string().optional().describe('要删除的话题/想法原文（memberImpression 不需要）'),
    target: z.string().optional().describe('memberImpression 时要删除的群友名字')
  },
  async ({ key, token, category, content, target }) => {
    try {
      const data = await agentApi('/api/socialV2/memory-remove', {
        method: 'POST',
        body: JSON.stringify({ key, category, content: content || '', target: target || '' }),
        headers: { 'x-agent-token': token }
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `记忆删除失败：${errorText(error, '未知错误')}` }], isError: true };
    }
  }
);

server.tool(
  'qq_memory_clear',
  '清空轻量记忆：不传 category 清空全部；传 activeTopic/pendingThought/memberImpression 只清空对应类别。',
  {
    key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    category: z.enum(['activeTopic', 'pendingThought', 'memberImpression']).optional().describe('要清空的类别，缺省清空全部')
  },
  async ({ key, token, category }) => {
    try {
      const data = await agentApi('/api/socialV2/memory-clear', {
        method: 'POST',
        body: JSON.stringify({ key, category: category || '' }),
        headers: { 'x-agent-token': token }
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `记忆清空失败：${errorText(error, '未知错误')}` }], isError: true };
    }
  }
);

server.tool(
  'qq_slang_query',
  '查看当前已确认的群聊黑话/梗/网络表达（只读）。返回已确认词条列表和格式化黑话表；遇到不熟悉的词可先查这里，再决定是否搜索/使用。',
  {
    key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
    token: z.string().min(1).describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    q: z.string().optional().describe('可选搜索词，按词条/含义/用法/示例过滤')
  },
  async ({ key, token, q }) => {
    try {
      const query = q ? `&q=${encodeURIComponent(String(q))}` : '';
      const data = await agentApi(`/api/socialV2/slang/query?key=${encodeURIComponent(key)}${query}`, { headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `查询黑话失败：${errorText(error, '未知错误')}` }], isError: true };
    }
  }
);

server.tool(
  'qq_slang_submit',
  '把你在群里经常看到但不确定含义/用法的陌生词、黑话、梗或网络表达提交给管理员筛选。提交后进入候选库，管理员确认后会被写入黑话提示词，成为你后续可查询和使用的记忆。',
  {
    key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    content: z.string().describe('要提交的陌生词/黑话/梗（最多 50 字）'),
    context: z.string().optional().describe('可选：你是在什么语境/哪条消息里看到的，帮助管理员判断')
  },
  async ({ key, token, content, context }) => {
    try {
      const data = await agentApi('/api/socialV2/slang/submit', {
        method: 'POST',
        body: JSON.stringify({ key, content, context: context || '' }),
        headers: { 'x-agent-token': token }
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `提交黑话失败：${errorText(error, '未知错误')}` }], isError: true };
    }
  }
);

// ── 图片/表情查看工具（一代/二代仿真共用） ─────────────────────────────────
if (cfg.socialV2?.tools?.getImages !== false) {
  server.tool(
    'qq_get_message_images',
    '获取指定 QQ 消息中的图片/表情/**视频**，并直接以图像内容返回给模型（视觉模型可“看懂”）。当消息文本里出现 [图片]、[表情]、[视频] 或 hasMedia=true 时调用。视频会被桥接下载后用 ffmpeg 抽帧拼成一张网格图（默认 9 帧 3×3，行优先 左上→右下），说明里会写「视频 Xs，抽 N 帧拼成 A×B 网格」——按格子顺序讲画面和时间顺序，不要当成一张九宫格照片；视频太长时只抽前若干秒。支持一条消息里的多张图片/表情/视频；二代模式下必须携带会话令牌。**动图（GIF/动态表情）同样会被抽帧拼图**，说明写法一样。体积过大的图会被自动缩放/重编码，说明里会给出原始尺寸与体积；如果真的压不到可用体积（或视频超过体积上限、ffmpeg 抽帧失败），返回里会直接写明原因，此时如实告诉对方你看不到，不要编造画面。',
    {
      key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
      messageId: z.union([z.number(), z.string()]).describe('要查看的消息 id（QQ 消息 id 可为负数；二代也可用本地 seq）'),
      token: z.string().optional().describe('二代会话令牌（reserved2 下必填，见唤醒提示中的【会话令牌】）')
    },
    async ({ key, messageId, token }) => {
      try {
        const q = new URLSearchParams({ key, messageId: String(messageId) });
        const data = await agentApi(`/api/images/message?${q.toString()}`, {
          headers: token ? { 'x-agent-token': token } : {},
          timeoutMs: 180000
        });
        const images = Array.isArray(data?.images) ? data.images : [];
        if (!images.length) {
          return { content: [{ type: 'text', text: `消息 ${messageId} 没有可返回的图片/表情：${data?.note || '未找到'}` }] };
        }
        const content = [];
        const textParts = [];
        const mediaLabel = (img) => (img?.kind === 'face' ? '表情' : (img?.kind === 'video' ? '视频' : '图片'));
        for (const img of images) {
          if (img?.data && img?.mimeType) {
            textParts.push(`[${mediaLabel(img)}${img.index ?? ''}${img.text ? ' ' + img.text : ''}]`);
            content.push({ type: 'image', mimeType: img.mimeType, data: img.data });
          } else {
            textParts.push(`[${mediaLabel(img)}${img.index ?? ''}${img.text ? ' ' + img.text : '（获取失败）'}]`);
          }
        }
        if (textParts.length) {
          content.unshift({ type: 'text', text: `消息 ${messageId} 的媒体内容（${images.length} 项）：\n${textParts.join('\n')}` });
        }
        return { content };
      } catch (error) {
        return { content: [{ type: 'text', text: `获取图片失败：${errorText(error, '未知错误')}` }], isError: true };
      }
    }
  );
}

// ── 上网看：网页正文 + 外链视频抽帧（2026-10-28，B 计划） ─────────────────
// 动机：模型手里只有 web_fetch（纯 HTTP），贴吧/小红书这类过不了 JS 验证页；
// 也没有 shell 能自己 yt-dlp 抽帧。这两个工具把能力放在桥接侧：她只调名字。
server.tool(
  'qq_read_page',
  '读取一个网页的正文纯文本。桥接侧用 headless 浏览器渲染，所以百度贴吧/小红书这类需要过 JS 验证页的站点也能读（纯 fetch 会拿到「百度安全验证」）。适合「去某个吧学语录」「看一篇长文/公告/攻略」这类要正文的活。返回标题 + 正文，默认截到 2 万字；正文太长就让它分段（加 &pn= 翻页或换帖）。内网/本机地址会被拒绝。',
  {
    url: z.string().describe('http/https 链接（内网/本机地址会被拒绝）'),
    maxChars: z.number().optional().describe('正文上限，默认 20000，最大 200000'),
    render: z.boolean().optional().describe('默认 true＝浏览器渲染（慢 5~20 秒但能过验证页）；false＝纯 HTTP（快，贴吧这类只会拿到验证页）'),
    token: z.string().optional().describe('会话令牌（reserved2 下必填，见唤醒提示中的【会话令牌】）')
  },
  async ({ url, maxChars, render, token }) => {
    try {
      const data = await agentApi('/api/web/read', {
        method: 'POST',
        body: JSON.stringify({ url, maxChars, render }),
        headers: token ? { 'x-agent-token': token } : {},
        timeoutMs: 150000
      });
      const head = `【${data?.title || data?.url || url}】via=${data?.via ?? '?'}｜${data?.chars ?? 0} 字${data?.note ? '｜' + data.note : ''}`;
      return { content: [{ type: 'text', text: `${head}\n\n${String(data?.text ?? '').slice(0, 60000)}` }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `读取网页失败：${errorText(error, '未知错误')}` }], isError: true };
    }
  }
);

function resolveBrowseUrl(target, keyword) {
  const t = String(target || '').trim();
  if (/^https?:/i.test(t)) return t;
  const k = t.toLowerCase();
  const kw = String(keyword || '').trim();
  const enc = encodeURIComponent(kw);
  if (k === 'douyin' || t === '抖音') return kw ? 'https://www.douyin.com/search/' + enc : 'https://www.douyin.com/discover';
  if (k === 'xhs' || k === 'xiaohongshu' || t === '小红书') return kw ? 'https://www.xiaohongshu.com/search_result?keyword=' + enc : 'https://www.xiaohongshu.com/explore';
  if (k === 'weibo' || t === '微博') return 'https://s.weibo.com/top/summary';
  if (k === 'zhihu' || t === '知乎') return 'https://www.zhihu.com/hot';
  if (k === 'tieba' || t === '贴吧') return kw ? 'https://tieba.baidu.com/f?kw=' + enc : 'https://tieba.baidu.com/index.html';
  if (k === 'bilibili' || k === 'bili' || t === 'B站' || t === 'b站') return kw ? 'https://search.bilibili.com/all?keyword=' + enc : 'https://www.bilibili.com/v/popular/all';
  return '';
}

server.tool(
  'qq_watch_video',
  '直接「看」一个网页视频（B站/抖音/YouTube 等公开链接）：桥接用 yt-dlp 取流、ffmpeg 抽帧拼成网格图返回给你，你能按格子顺序（行优先 左上→右下）讲画面和时间线。抖音这类需要登录态的站点可能失败，失败原因会原样返回（cookie 不用你操心：桥接自动用 state/cookies/<域>.txt，没有就从 ego 真档案现场导出）。只想拿标题/简介/字幕就别用这个，用 platform_search 或 qq_read_page 更省。',
  {
    url: z.string().describe('视频页链接（http/https，必须公网）'),
    frames: z.number().int().min(4).max(12).optional().describe('目标帧数，范围 4~12，省略时使用桥接配置'),
    maxSeconds: z.number().positive().optional().describe('从开头最多取多少秒的画面，省略时使用桥接配置'),
    cookiesFromBrowser: z.string().optional().describe('一般不填。桥接已自动用 state/cookies 或 ego 登录态；只有两者都缺、且你确知某个浏览器登录过时才填，例如 chrome / edge'),
    token: z.string().optional().describe('会话令牌（reserved2 下必填，见唤醒提示中的【会话令牌】）')
  },
  async ({ url, frames, maxSeconds, cookiesFromBrowser, token }) => {
    try {
      const data = await agentApi('/api/media/video-frames', {
        method: 'POST',
        body: JSON.stringify({ url, frames, maxSeconds, cookiesFromBrowser }),
        headers: token ? { 'x-agent-token': token } : {},
        timeoutMs: 260000
      });
      if (!data?.image?.data) {
        return { content: [{ type: 'text', text: `视频没有拿到画面：${data?.note || data?.error || '未知原因'}` }], isError: true };
      }
      return {
        content: [
          { type: 'text', text: `视频：${data.title || data.url}｜${data.note || ''}` },
          { type: 'image', mimeType: data.image.mimeType || 'image/jpeg', data: data.image.data }
        ]
      };
    } catch (error) {
      return { content: [{ type: 'text', text: `看视频失败：${errorText(error, '未知错误')}` }], isError: true };
    }
  }
);

server.tool(
  'qq_video_to_gif',
  '把视频转成 GIF，可直接发到当前会话。支持工作区文件和公开视频链接，默认压到 6MB 内（fps/width/seconds/startSec 都可调，超限会按档位自动降）。已确认送达的 MP4 可以另转 GIF。已有在途任务、同参数的 GIF 已送达或 QQ 回执未确认时返回现有状态；回执未确认先核对会话消息。send=false 只转换并返回 GIF 路径。',
  {
    key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    path: z.string().optional().describe('工作区内视频路径（与 url 二选一）'),
    url: z.string().optional().describe('视频页/直链（与 path 二选一，桥接会自己下载）'),
    // 【2026-12-07 复核】旧调用方会传 4.5 这种小数，int 直接判非法；改成允许小数，桥接取整。
    seconds: z.number().min(1).max(30).optional().describe('截取多少秒，默认 8（越长 GIF 越大），范围 1~30；允许小数（4.5 这种会取整成 5）'),
    width: z.number().int().min(64).max(2048).optional().describe('GIF 宽度，默认 480；范围 64~2048，体积超限会自动降档'),
    // 【2026-12-07 修·fps 被 schema 拒绝】桥接早就读 fps/startSec，但工具参数表里没有，
    // 调用方一传就被判非法参数。现在暴露并做范围校验（范围外的值直接报错，不静默改写）。
    fps: z.number().int().min(1).max(30).optional().describe('GIF 帧率，默认 12；范围 1~30，体积超限会自动降档'),
    startSec: z.number().min(0).max(3600).optional().describe('从第几秒开始截，默认 0（单位秒）'),
    maxMB: z.number().min(0.1).max(12).optional().describe('GIF 体积上限（MB），默认 6，最大 12（QQ 图片上限）'),
    send: z.boolean().optional().describe('默认 true。设为 false 时只转换并返回 GIF 路径')
  },
  async ({ key, token, path: srcPath, url, seconds, width, fps, startSec, maxMB, send }) => {
    try {
      if (!srcPath && !url) return { content: [{ type: 'text', text: '需要 path 或 url 二选一' }], isError: true };
      const data = await agentApi('/api/media/video-gif', {
        method: 'POST',
        headers: token ? { 'x-agent-token': token } : {},
        body: JSON.stringify({
          key,
          path: srcPath,
          url,
          seconds,
          width,
          fps,
          startSec,
          maxBytes: maxMB ? Math.round(Number(maxMB) * 1024 * 1024) : undefined,
          send: send !== false
        }),
        timeoutMs: 300000
      });
      if (!data?.ok) return { content: [{ type: 'text', text: `转 GIF 失败：${data?.error || '未知原因'}` }], isError: true };
      if (data.duplicate && !data.file) {
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      }
      const mb = (Number(data.bytes || 0) / 1048576).toFixed(2);
      const delivery = data.duplicate ? data.note
        : data.sent ? `已发到 ${key}${data.messageId ? `，messageId=${data.messageId}` : ''}`
        : data.sendStatus === 'unconfirmed' ? '已尝试发送，QQ 未确认送达，请先核对消息'
        : data.sendStatus === 'failed' ? 'GIF 已生成，QQ 发送失败' : '未请求发送';
      const output = `GIF 已生成：${mb}MB（${data.width}px / ${data.fps}fps / ${data.seconds}s / 起点 ${data.startSec ?? 0}s）\n${delivery}`;
      return { content: [{ type: 'text', text: output + (data.file ? `\nPATH=${data.file}` : '') }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `转 GIF 失败：${errorText(error, '未知错误')}` }], isError: true };
    }
  }
);

server.tool(
  'qq_video_clip',
  `从 B 站、抖音、微博、X、TikTok、Instagram、Reddit 等 yt-dlp 支持的公开视频链接，或工作区视频文件截取带原音的 MP4 片段并发到当前会话。可指定 startSec+seconds，或 position="middle"；秒数范围 1~${VIDEO_CLIP_LIMITS.maxSeconds}，起点最多 12 小时，输出不超过 200MB。链接消息明确要求截取时，桥接会跳过整条视频自动回传。此工具会与桥接视频回传共用去重账本；回执未确认时先核对消息，勿重发。`,
  {
    key: z.string().describe('当前会话 key，格式 group:群号 或 private:QQ号'),
    token: z.string().min(1).describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    url: z.string().url().optional().describe('公开视频链接，与 path 二选一'),
    path: z.string().optional().describe('桥接工作区或 state 内已有的视频文件，与 url 二选一；出于安全限制，不接受系统临时目录或用户目录'),
    startSec: z.number().min(0).max(VIDEO_CLIP_LIMITS.maxStartSec).optional().describe('片段起始秒数，例如 83 表示 1:23'),
    seconds: z.number().min(1).max(VIDEO_CLIP_LIMITS.maxSeconds).default(10).describe(`片段时长，1~${VIDEO_CLIP_LIMITS.maxSeconds} 秒`),
    position: z.enum(['middle']).optional().describe('middle 表示视频中间位置。设此项时不要传 startSec'),
  },
  async ({ key, token, url, path: sourcePath, startSec, seconds, position }) => {
    if (Boolean(url) === Boolean(sourcePath)) {
      return { content: [{ type: 'text', text: 'url 和 path 需要且只能传一个' }], isError: true };
    }
    try {
      const data = await agentApi('/api/media/video-clip', {
        method: 'POST',
        headers: { 'x-agent-token': token },
        body: JSON.stringify({ key, token, url, path: sourcePath, startSec, seconds, position }),
        // Host 单次调用上限 725s，这里保留 25s 回包余量并给 yt-dlp/ffmpeg/QQ 链路完整预算。
        timeoutMs: 700000,
        keepBusinessStatus: true,
      });
      if (!data?.ok && data?.sendStatus !== 'unconfirmed') {
        return { content: [{ type: 'text', text: errorText(data?.error || data?.note, '视频裁剪或发送失败') }], isError: true };
      }
      const result = data.duplicate
        ? data.sendStatus === 'unconfirmed' ? '之前尝试发送但 QQ 回执未确认，请先核对消息，勿重发'
          : data.sendStatus === 'fallback' ? `此前已发送${data.format === 'gif' ? ' GIF' : '帧图'}预览，这次没有再次发送`
            : data.sendStatus === 'sent' ? '这个片段此前已处理过，没有再次发送'
            : data.note || '这个片段正在处理中，没有再次发送'
        : data.sendStatus === 'unconfirmed' ? 'QQ 回执未确认，请先核对消息，勿重发'
          : data.sendStatus === 'fallback' ? `已向 ${key} 发送${data.format === 'gif' ? ' GIF' : '帧图'}预览，带音轨的 MP4 发送失败`
            : data.sent ? `MP4 片段已发到 ${key}${data.messageId != null ? `，messageId=${data.messageId}` : ''}`
            : data.sendStatus === 'processing' || data.sendStatus === 'sending' ? data.note : '片段没有确认送达';
      return { content: [{ type: 'text', text: `视频片段 ${data.startSec ?? startSec ?? 0}s 起，${data.seconds ?? seconds}s，${(Number(data.bytes || 0) / 1048576).toFixed(2)}MB。${result}` }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `视频裁剪失败：${errorText(error, '未知错误')}` }], isError: true };
    }
  }
);

server.tool(
  'qq_gallery_fetch',
  '批量抓图集/视频页并发到会话：给一个 X 推主的 /media 页、单条帖子、或 gallery-dl 支持的其他站点链接，桥接会列出该页所有媒体直链，按体积闸下载后逐个发出（图片走图片通道，视频走视频通道、被 QQ 拦会自动转 GIF）。单条推文的图集按本会话发送账本续发：已经发过的图不再重复发，QQ 回执未确认的单独计数（先核对群消息，别当失败重发），要补齐剩下的就说「都发」。Pixiv 目前要 OAuth 授权，没授权会直接报错。',
  {
    key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    url: z.string().describe('页面/账号/帖子链接，例如 https://x.com/用户名/media'),
    count: z.number().optional().describe('最多抓几项，默认 6，上限 20'),
    maxImageMB: z.number().optional().describe('单张图片体积上限（MB），默认 8'),
    maxVideoMB: z.number().optional().describe('单个视频体积上限（MB），默认及最高 200'),
    send: z.boolean().optional().describe('默认 true；false 只下载并返回文件路径')
  },
  async ({ key, token, url, count, maxImageMB, maxVideoMB, send }) => {
    try {
      const data = await agentApi('/api/media/gallery', {
        method: 'POST',
        headers: token ? { 'x-agent-token': token } : {},
        body: JSON.stringify({ key, url, count, maxImageMB, maxVideoMB, send: send !== false }),
        timeoutMs: 420000,
        delivery: send !== false
      });
      if (!data?.ok) return { content: [{ type: 'text', text: `抓图集失败：${data?.error || '未知原因'}（共发现 ${data?.total ?? 0} 项）` }], isError: true };
      if (send === false) return { content: [{ type: 'text', text: serializeModelData(data) }] };
      const fail = Array.isArray(data.failed) && data.failed.length ? '；失败 ' + data.failed.map((f) => f.kind + ':' + f.error).join('，') : '';
      const video = (data.videoSkipped ? `；${data.videoSkipped} 个视频已有发送任务或记录` : '')
        + (data.videoUnconfirmed ? `；${data.videoUnconfirmed} 个视频回执未确认，请先核对消息` : '')
        + (data.albumSkipped ? `；${data.albumSkipped} 张图之前已经发过，本次跳过` : '')
        + (data.albumUnconfirmed ? `；${data.albumUnconfirmed} 张图回执未确认，先核对群消息再决定要不要补` : '');
      return { content: [{ type: 'text', text: `图集抓取完成：发现 ${data.found} 项，下载 ${data.downloaded} 项，已发 ${data.sent} 项（跳过 ${data.skipped}）${video}${fail}` }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `抓图集失败：${errorText(error, '未知错误')}` }], isError: true };
    }
  }
);

// ── 表情包体系工具（二代仿真模式） ─────────────────────────────────────────
if (cfg.socialV2?.sticker?.enabled !== false && cfg.socialV2?.tools?.listStickers !== false) {
  server.tool(
    'qq_list_stickers',
    '查看 QQ 账号上已收藏的表情包（自定义表情）列表：包含 id / resId（不是 emoji_id）、备注 desc、本地笔记 localNote、标签 tags、使用次数等。可通过 query 按备注/笔记/标签搜索；无备注的表情可以先调用 qq_get_sticker_image 看图理解，再用 qq_sticker_note 记下含义。刚新增/删除表情后如需立即同步，请传 refresh=true。',
    {
      key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
      query: z.string().optional().describe('可选搜索词，按备注/本地笔记/标签/用法过滤'),
      count: z.number().optional().describe('最多返回条数，默认 48，受 socialV2.sticker.maxListCount 配置上限约束（当前通常 100）'),
      refresh: z.boolean().optional().describe('是否强制从 QQ 重新同步收藏表情，默认 false（走缓存）')
    },
    async ({ key, token, query, count, refresh }) => {
      try {
        // 强制同步走 POST：GET 上的 refresh 参数会让「读接口」产生写副作用
        // （真的去问 OneBot 拉收藏表情并落盘 state/stickers.json），
        // 从而绕开控制台对所有非 GET 请求的 CSRF 防护（一个 <img src=...> 就能触发）。
        const data = await agentApi('/api/socialV2/sticker-list', {
          method: 'POST',
          headers: { 'x-agent-token': token },
          body: JSON.stringify({ key, query: query ? String(query) : '', count, refresh: refresh === true, token })
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `获取表情列表失败：${errorText(error, '未知错误')}` }], isError: true };
      }
    }
  );
}

if (cfg.socialV2?.sticker?.enabled !== false && cfg.socialV2?.tools?.getStickerImage !== false) {
  server.tool(
    'qq_get_sticker_image',
    '获取指定收藏表情的图片内容并直接以图像返回给模型（视觉模型可“看懂”）。当 qq_list_stickers 返回的表情 desc/localNote 为空、或你想确认表情实际长什么样时调用。stickerId 可用 qq_list_stickers 返回的 id / md5 / url。动图表情会被抽帧拼成多格图（行优先：左上→右下），说明里会写帧数与网格尺寸；体积过大时会自动缩放，说明里会给出原始尺寸。',
    {
      key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
      stickerId: z.string().describe('表情标识：emoji_id / md5 / 图片 URL（来自 qq_list_stickers）')
    },
    async ({ key, token, stickerId }) => {
      try {
        const q = new URLSearchParams({ key, stickerId: String(stickerId) });
        const data = await agentApi(`/api/socialV2/sticker-image?${q.toString()}`, { headers: { 'x-agent-token': token }, timeoutMs: 180000 });
        if (!data?.image?.data || !data?.image?.mimeType) {
          return { content: [{ type: 'text', text: `表情没有可返回的图片：${errorText(data?.error, '未知')}` }], isError: true };
        }
        const content = [
          { type: 'text', text: `表情 ${data.sticker?.id || stickerId}${data.sticker?.desc ? '（备注：' + data.sticker.desc + '）' : ''} 的图片内容：${data.note ? '（' + data.note + '）' : ''}` },
          { type: 'image', mimeType: data.image.mimeType, data: data.image.data }
        ];
        return { content };
      } catch (error) {
        return { content: [{ type: 'text', text: `获取表情图片失败：${errorText(error, '未知错误')}` }], isError: true };
      }
    }
  );
}

if (cfg.socialV2?.sticker?.enabled !== false && cfg.socialV2?.tools?.sendSticker !== false) {
  server.tool(
    'qq_send_sticker',
    '在指定会话发送一个 QQ 收藏表情包（自定义表情）。stickerId 用 qq_list_stickers 返回的 id / md5 / url。注意：一条消息只能是一张表情，不能在同一气泡里附带文字；想说的话请先用 qq_send_message / qq_reply 作为单独气泡发送，再单独发这张表情。需要引用/点名时可用 replyToMessageId / atUserId（群聊）。真人偶尔用表情包很自然，但别刷屏。',
    {
      key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
      stickerId: z.string().describe('表情标识：emoji_id / md5 / 图片 URL（来自 qq_list_stickers）'),
      targetSeq: z.number().int().positive().optional().describe('这张表情接的是哪条消息，传那条的 seq。QQ 上不会因此显示引用；要显示引用请另传 replyToMessageId。'),
      replyToMessageId: z.union([z.number(), z.string()]).optional().describe('要引用/回复的消息 id（非零整数，可为负数，可选）'),
      atUserId: z.union([z.number(), z.string()]).optional().describe('要 @ 的群成员 QQ 号（群聊中可选，私聊不可用）'),
      force: z.boolean().optional().describe('旧版兼容字段。外发由当前 QQ 回合决定；DSH 手打内容请由操作者在桥接控制台发送。')
    },
    async ({ key, token, stickerId, targetSeq, replyToMessageId, atUserId, force }) => {
      try {
        const data = await agentApi('/api/socialV2/send-sticker', {
          method: 'POST',
          body: JSON.stringify({ key, stickerId: String(stickerId), targetSeq, replyToMessageId, atUserId: atUserId ?? null, force: force === true }),
          headers: { 'x-agent-token': token },
          timeoutMs: 300000
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `发送表情失败：${errorText(error, '未知错误').replace(/^发送表情失败：/, '')}` }], isError: true };
      }
    }
  );
}

if (cfg.socialV2?.sticker?.enabled !== false && cfg.socialV2?.tools?.collectSticker !== false) {
  server.tool(
    'qq_collect_sticker',
    '收藏当前会话里别人发的一张表情/图片到你的 QQ 收藏表情，并可写一句简短备注（如“好图偷了，兄弟”）。messageId 用 qq_get_unread_messages / qq_get_recent_messages 返回的 messageId 或 seq。注意：不要频繁收藏，只在真的觉得有意思/好用/戳中你时才偷图；收藏后你可以在 qq_list_stickers 里看到并继续使用。',
    {
      key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
      messageId: z.string().describe('要收藏的那条消息的 messageId 或 seq（来自 qq_get_unread_messages / qq_get_recent_messages）'),
      remark: z.string().optional().describe('简短备注，最多 20 字，例如“好图偷了，兄弟”')
    },
    async ({ key, token, messageId, remark }) => {
      try {
        const data = await agentApi('/api/socialV2/collect-sticker', {
          method: 'POST',
          body: JSON.stringify({ key, messageId: String(messageId), remark: remark || '' }),
          headers: { 'x-agent-token': token },
          timeoutMs: 60000
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `收藏表情失败：${errorText(error, '未知错误')}` }], isError: true };
      }
    }
  );
}

{
  server.tool(
    'qq_send_voice',
    '在指定会话发一条 QQ 语音（把语音库里准备好的音频当语音条发出去）。voice 传 qq_list_voices 返回的 name（文件名，可带子目录），也可以直接传语音库里的文件名（不带扩展名也能匹配）。注意：① 只能发语音库（qq-bridge/audio/）里的文件，不能发任意本地路径，也不能发 URL/base64；② 受时长与频率上限约束（见 qq_list_voices 的 limits），超限会被拒绝；③ 语音是「开口说话」的强表达，别滥用，闲聊里偶尔发一条即可；④ 返回的 verified=true 表示已经用 get_msg 回读到这条消息的 record 段（语音确实落地了）—— 只有 verified=true 才能对用户说你发了语音；⑤ readback 只对「收到的」语音有意义（QQ 会转写别人的语音），自己发的语音一般拿不到转写文本，默认关闭，别依赖它。',
    {
      key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
      voice: z.string().optional().describe('语音库里的文件名（来自 qq_list_voices 的 name，可带子目录/可省略扩展名）。和 text 二选一。'),
      text: z.string().optional().describe('直接给一句话，桥接会用本机中文语音现场合成再当语音发（不用准备音频文件，最多 200 字）。和 voice 二选一。'),
      label: z.string().optional().describe('可选：写进会话记录里的说明，如「说了句晚安」'),
      targetSeq: z.number().int().positive().optional().describe('这段语音是接哪条消息的，传那条的 seq 来确定语气，不会显示引用；要显示引用请另传 replyToMessageId。'),
      verify: z.boolean().optional().describe('是否回读校验语音已落地（默认 true，建议保持开启）'),
      readback: z.boolean().optional().describe('是否额外索取 QQ 转写文本（自己发的语音通常没有，默认 false）'),
      force: z.boolean().optional().describe('旧版兼容字段。外发由当前 QQ 回合决定；DSH 手打内容请由操作者在桥接控制台发送。')
    },
    async ({ key, token, voice, text, label, targetSeq, verify, readback, force }) => {
      try {
        const data = await agentApi('/api/socialV2/send-voice', {
          method: 'POST',
          body: JSON.stringify({
            key,
            voice: voice ? String(voice) : '',
            text: text ? String(text) : '',
            label: label || '',
            targetSeq,
            verify: verify !== false,
            readback: readback === true,
            force: force === true,
            token
          }),
          headers: { 'x-agent-token': token },
          timeoutMs: 300000
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `发送语音失败：${errorText(error, '未知错误')}` }], isError: true };
      }
    }
  );

  server.tool(
    'qq_list_voices',
    '查看可用的语音库（qq-bridge 的 audio 目录里准备好的音频文件）：文件名、时长、大小。想发语音前先调用这个看有哪些能发（名字用返回的 name）。返回里 limits 是时长/体积/频率上限。语音库里没有合适内容时不要硬发，也不要假装发了语音。',
    {
      key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
      probe: z.boolean().optional().describe('是否逐个探测时长（默认 true；文件多时可传 false 加快）')
    },
    async ({ key, token, probe }) => {
      try {
        const q = new URLSearchParams({ key });
        if (probe === false) q.set('probe', '0');
        const data = await agentApi(`/api/socialV2/voices?${q.toString()}`, { headers: { 'x-agent-token': token } });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `获取语音库失败：${errorText(error, '未知错误')}` }], isError: true };
      }
    }
  );
}

if (cfg.socialV2?.tools?.getSelfImage !== false) {
  server.tool(
    'qq_get_self_image',
    '查看你自己的默认 Q 版形象图片（DeepSeek 小鲸鱼形象）。当你被问“你长什么样/发张自拍/你是什么形象”时，可以调用这个工具看自己的样子；返回的图片会直接进入你的视觉上下文。',
    {
      key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）')
    },
    async ({ key, token }) => {
      try {
        const q = new URLSearchParams({ key });
        const data = await agentApi(`/api/socialV2/self-image?${q.toString()}`, { headers: { 'x-agent-token': token } });
        if (!data?.image?.data || !data?.image?.mimeType) {
          return { content: [{ type: 'text', text: `没有可返回的形象图片：${errorText(data?.error, '未知')}` }], isError: true };
        }
        return {
          content: [
            { type: 'text', text: '这是你的默认 Q 版形象：' },
            { type: 'image', mimeType: data.image.mimeType, data: data.image.data }
          ]
        };
      } catch (error) {
        return { content: [{ type: 'text', text: `获取形象图片失败：${errorText(error, '未知错误')}` }], isError: true };
      }
    }
  );
}

if (cfg.socialV2?.sticker?.enabled !== false && cfg.socialV2?.tools?.stickerNote !== false) {
  server.tool(
    'qq_sticker_note',
    '给一个收藏表情记录你自己的理解/备注/标签/用法，供以后选择表情时参考。这是本地记忆，不会修改 QQ 账号的官方备注；适合对没有备注的表情看图后记住含义。',
    {
      key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
      stickerId: z.string().describe('表情标识：emoji_id / md5 / 图片 URL（来自 qq_list_stickers）'),
      note: z.string().optional().describe('你理解的表情含义/适合场景，最多 200 字'),
      tags: z.array(z.string()).optional().describe('可选标签，如 ["嘲讽","笑哭","怼人"]'),
      usage: z.string().optional().describe('可选用法说明，最多 200 字')
    },
    async ({ key, token, stickerId, note, tags, usage }) => {
      try {
        const payload = { key, stickerId: String(stickerId) };
        if (note !== undefined && note !== null) payload.note = String(note);
        if (tags !== undefined && tags !== null) payload.tags = Array.isArray(tags) ? tags.map(String) : [];
        if (usage !== undefined && usage !== null) payload.usage = String(usage);
        const data = await agentApi('/api/socialV2/sticker-note', {
          method: 'POST',
          body: JSON.stringify(payload),
          headers: { 'x-agent-token': token }
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `记录表情备注失败：${errorText(error, '未知错误')}` }], isError: true };
      }
    }
  );
}

if (cfg.socialV2?.sticker?.enabled !== false && cfg.socialV2?.tools?.setStickerRemark !== false) {
  server.tool(
    'qq_set_sticker_remark',
    '修改 QQ 账号里收藏表情的官方备注（desc）。这是写操作，会直接影响 QQ 账号的表情备注；仅在管理员明确允许（socialV2.tools.setStickerRemark=true）时可用。一般优先用 qq_sticker_note 记录自己的理解，不要随意改官方备注。',
    {
      key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
      stickerId: z.string().describe('表情标识：emoji_id / md5 / 图片 URL（来自 qq_list_stickers）'),
      remark: z.string().describe('新的表情备注，最多 50 字')
    },
    async ({ key, token, stickerId, remark }) => {
      try {
        const data = await agentApi('/api/socialV2/sticker-remark', {
          method: 'POST',
          body: JSON.stringify({ key, stickerId: String(stickerId), remark: String(remark || '') }),
          headers: { 'x-agent-token': token }
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `修改表情备注失败：${errorText(error, '未知错误')}` }], isError: true };
      }
    }
  );
}

// ── 合并转发消息查看工具（二代仿真模式） ────────────────────────────────────
if (cfg.socialV2?.tools?.getForwardMsg !== false) {
  server.tool(
    'qq_get_forward_msg',
    '查看当前会话中出现的合并转发消息/聊天记录内容（只读）。当消息文本里出现 `[转发消息 id=...]`，或 `qq_get_unread_messages` / `qq_get_recent_messages` / `qq_get_message_detail` 返回的某条消息带 `forwardIds` / `hasForward: true` 时调用。只能查看当前会话确实收到过的转发消息 id，不能任意读取。返回内容会包含每条消息的 text、media（图片/表情元数据）与 nestedForwardIds；如果合并转发里有图片，工具会直接把最多 5 张图片以图像内容返回给视觉模型；如果里面有嵌套合并转发，会附带嵌套转发 id 和前几条预览，必要时可继续用本工具查看嵌套 id。',
    {
      key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
      id: z.string().describe('合并转发消息 id（来自消息里的 [转发消息 id=...] 或 forwardIds 数组）')
    },
    async ({ key, token, id }) => {
      try {
        const q = new URLSearchParams({ key, id: String(id) });
        const data = await agentApi(`/api/socialV2/forward-message?${q.toString()}`, {
          headers: { 'x-agent-token': token },
          timeoutMs: 120000
        });
        const content = [{ type: 'text', text: serializeModelData(data) }];
        // 收集所有层级的图片/表情元数据（含嵌套预览），最多返回 5 张。
        const images = [];
        const seen = new Set();
        const collectMedia = (msgs) => {
          if (!Array.isArray(msgs)) return;
          for (const m of msgs) {
            if (!m || typeof m !== 'object') continue;
            for (const media of Array.isArray(m.media) ? m.media : []) {
              if (!media || typeof media !== 'object') continue;
              const keyId = media.url || media.file || media.faceId || '';
              if (!keyId || seen.has(keyId)) continue;
              seen.add(keyId);
              images.push(media);
            }
          }
        };
        collectMedia(data?.messages);
        if (Array.isArray(data?.nestedPreviews)) {
          for (const np of data.nestedPreviews) collectMedia(np?.messages);
        }
        const MAX_IMAGES = 5;
        const imageTexts = [];
        if (images.length) {
          try {
            const mediaRes = await agentApi('/api/socialV2/forward-media', {
              method: 'POST',
              body: JSON.stringify({ key, media: images.slice(0, MAX_IMAGES) }),
              headers: { 'x-agent-token': token },
              timeoutMs: 180000
            });
            const mediaImages = Array.isArray(mediaRes?.images) ? mediaRes.images : [];
            for (const img of mediaImages) {
              if (img?.data && img?.mimeType) {
                content.push({ type: 'image', mimeType: img.mimeType, data: img.data });
                imageTexts.push(`[转发内图片${img.index != null ? ' ' + img.index : ''}${img.text ? ' ' + img.text : ''}]`);
              } else {
                imageTexts.push(`[转发内图片${img.index != null ? ' ' + img.index : ''}（${img.text || '获取失败'}）]`);
              }
            }
          } catch (error) {
            imageTexts.push(`[转发内图片（批量获取失败：${errorText(error, '未知错误')}）]`);
          }
        }
        if (imageTexts.length) {
          content.unshift({ type: 'text', text: `合并转发 ${id} 的图片内容（${imageTexts.length} 项）：\n${imageTexts.join('\n')}` });
        }
        return { content };
      } catch (error) {
        return { content: [{ type: 'text', text: `查看合并转发失败：${errorText(error, '未知错误')}` }], isError: true };
      }
    }
  );
}

server.tool(
  'qq_send_local_image',
  '把图片或视频发到当前 QQ 会话。支持工作区文件和网图直链。普通图片、网图、GIF 原样和视频都会回报 sendStatus：queued、processing、sending 表示桥接接手中，sent 或 fallback 表示已有交付，unconfirmed 表示没拿到回执（媒体可能已进群）——先核对消息，别当发送成功、也别急着重发。duplicate=true 表示本次没有再次发送。若文件对应的视频链接已有自动回传、处理中或回执未确认记录，不要手动再发。X 的 video.twimg.com/tweet_video/*.mp4 属于动图素材，应先用 qq_video_to_gif 转为 GIF，不要当普通视频直接发。',
  {
    key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    path: z.string().describe('本地图片的绝对路径，或网图的 https 直链（两种都支持）'),
    sourceUrl: z.string().url().optional().describe('该本地视频对应的原始视频页链接。发送下载后的视频时建议提供，桥接可跨转码/重封装按来源与自动回传去重'),
    targetSeq: z.number().int().positive().optional().describe('群聊填触发这次发图的原话 seq（也就是你在回复谁/哪条），用于绑定听者、避免拿群里最新一条别人消息的口味误判拒收。私聊不用传'),
    replyToMessageId: z.union([z.number(), z.string()]).optional().describe('配合 targetSeq：要引用/回复的那条消息 id（可选，QQ 上不显示引用）'),
    force: z.boolean().optional().describe('旧版兼容字段。外发由当前 QQ 回合决定；DSH 手打内容请由操作者在桥接控制台发送。')
  },
  async ({ key, token, path, sourceUrl, targetSeq, replyToMessageId, force }) => {
    try {
      const isVideo = /\.(?:mp4|mov|webm|mkv|flv|m4v)$/i.test(String(path).trim());
      const data = await agentApi('/api/images/send-file', {
        method: 'POST',
        body: JSON.stringify({ key, path, sourceUrl, targetSeq, replyToMessageId, force: force === true }),
        headers: { 'x-agent-token': token },
        timeoutMs: isVideo ? 620000 : 120000,
        // 【2026-12-07 修】必须自己接住 200 + ok:false：
        // agentApi 默认会把它 throw 成错误，于是 sendStatus=unconfirmed 的分支永远到不了，
        // 用户看到的是「发送失败」，图却已经在群里 —— 再发一次就是双份。
        keepBusinessStatus: true
      });
      const unconfirmed = !!data && data.sendStatus === 'unconfirmed';
      // 只有「回执未确认」算需要核对的业务状态；其余 ok:false（模式不允许、质量闸、
      // 体积超限、视频通道失败…）仍是真错误，照旧按 isError 上报。
      if (data && data.ok === false && !unconfirmed) {
        return {
          content: [{ type: 'text', text: errorText(data.error ?? data.note, '桥接 API 返回 ok:false（未说明原因）') }],
          isError: true
        };
      }
      // 未确认也不能当成功：图很可能已经在群里了，重发就是双份，所以只提示先核对。
      const head = unconfirmed
        ? '已提交，但 QQ 没有回执：先核对群消息，别急着重发（不算发送成功）。\n'
        : '';
      return { content: [{ type: 'text', text: head + serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: errorText(error, '未知错误') }], isError: true };
    }
  }
);

// 让模型自己知道装了哪些 LoRA（文件、训练输出名、底座、高频标签），
// 新 LoRA 丢进 loras 目录后直接出现在清单里——不用等人改配置。
server.tool(
  'qq_list_loras',
  '列出本机 LoRA 的文件、中文名、触发词、训练底座和推荐调用。按 baseKind 和 usage 选工具：光辉、千问用各自底座的 comfy_draw。底座未知的条目没有推荐调用。',
  {
    key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）')
  },
  async ({ key, token }) => {
    try {
      const data = await agentApi('/api/loras/list', {
        method: 'GET',
        headers: { 'x-agent-token': token, 'x-lora-key': key },
        timeoutMs: 30000
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: errorText(error, '未知错误') }], isError: true };
    }
  }
);

// 克隆音色库：她自己列嗓子、换嗓子、学新嗓子（换完立刻生效，不用重启桥接）。
server.tool(
  'qq_voice_profiles',
  '列出她现在拥有哪些嗓子（本地克隆音色库）以及正在用哪个。被问到「你会几种声音」「能换声音吗」时，或者想换嗓子之前，先调它看清楚有什么。',
  {
    key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】'),
  },
  async ({ key, token }) => {
    try {
      const data = await agentApi('/api/socialV2/voice-profiles?key=' + encodeURIComponent(key), {
        method: 'GET',
        headers: { 'x-agent-token': token },
        timeoutMs: 30000
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: errorText(error, '未知错误') }], isError: true };
    }
  }
);

server.tool(
  'qq_voice_switch',
  '把自己的嗓子换成音色库里已有的某一个，几秒生效、下一句话就用它说（不用重启）。name 必须是 qq_voice_profiles 返回的名字；对方说「用某某的声音说话」就先看清单再切。',
  {
    key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】'),
    name: z.string().describe('音色名，取自 qq_voice_profiles 的 profiles[].name')
  },
  async ({ key, token, name }) => {
    try {
      const data = await agentApi('/api/socialV2/voice-switch?key=' + encodeURIComponent(key), {
        method: 'POST',
        body: JSON.stringify({ key, name }),
        headers: { 'x-agent-token': token },
        timeoutMs: 60000
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: errorText(error, '未知错误') }], isError: true };
    }
  }
);

server.tool(
  'qq_voice_learn',
  '从一段音频或视频学一个新嗓子，装好后立刻用它说话。source 可以是 B站/抖音/YouTube 链接、音频直链，或本机音频文件路径；name 是给它起的名字（中文/字母/数字，最多 24 字符）。内部自动：下载→挑最清楚的一段人声→分离伴奏→转写参考原话→装进音色库→切换。耗时 1~3 分钟，慢的话先告诉对方在学。',
  {
    key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】'),
    source: z.string().describe('素材来源：视频/音频链接或本机音频路径'),
    name: z.string().optional().describe('给音色起的名字，不给就用文件名'),
    separate: z.boolean().optional().describe('要不要先做一次人声分离（有背景音乐/游戏音就 true，默认 true）')
  },
  async ({ key, token, source, name, separate }) => {
    try {
      const data = await agentApi('/api/socialV2/voice-learn?key=' + encodeURIComponent(key), {
        method: 'POST',
        body: JSON.stringify({ key, source, name, separate }),
        headers: { 'x-agent-token': token },
        timeoutMs: 600000
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: errorText(error, '未知错误') }], isError: true };
    }
  }
);
server.tool(
  'qq_sing_song',
  '让她开嗓唱歌：整首完整歌（默认最多 5 分钟）换成她的嗓子清唱出来——旋律和原唱的气口都保留，只换音色，自动去伴奏、自动跳过前奏空白。唱完会自动切成每条 ≤60 秒的语音条依次发给对方，发完返回每条的 messageId，你不用再手动 qq_send_voice。也可以只唱一小段：传 maxSeconds。source 支持 http(s) 链接（B站/抖音/YouTube，自动抽音频）、本机音频路径、或语音库里的文件名。一分钟歌大约要跑 40~90 秒，桥接确认音源后自动报歌名和原唱，不要重复发送在录提示。超时行为：单次调用最多等 700 秒（宿主单次工具调用硬上限 725 秒，超过就不是「超时」而是整次调用被掐掉、连错误文本都读不到）；5 分钟内的整首通常够，机器慢或歌更长时先用 maxSeconds 缩成一小段，别硬等 —— 被掐后重试等于从头再唱一遍。',
  {
    key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】'),
    source: z.string().describe('歌的来源：链接、本机音频路径，或语音库文件名'),
    name: z.string().optional().describe('唱完存成什么名字（不填自动生成）'),
    voice: z.string().optional().describe('用哪个嗓子唱（同名音色库名字），不填用当前嗓子'),
    separate: z.boolean().optional().describe('要不要先分离人声去伴奏（整首歌必须 true，纯干声可 false，默认 true）'),
    maxSeconds: z.number().optional().describe('只唱前多少秒（不填=整首，最多 600）'),
    segmentSeconds: z.number().optional().describe('每条语音条最长多少秒，默认 60'),
    send: z.boolean().optional().describe('唱完要不要自动发出去（默认 true；只想生成文件不发就传 false）'),
    force: z.boolean().optional().describe('旧版兼容字段。外发由当前 QQ 回合决定；DSH 手打内容请由操作者在桥接控制台发送。')
  },
  async ({ key, token, source, name, voice, separate, maxSeconds, segmentSeconds, send, force }) => {
    try {
      const data = await agentApi('/api/socialV2/sing?key=' + encodeURIComponent(key), {
        method: 'POST',
        body: JSON.stringify({ key, force: force === true, source, name, voice, separate, maxSeconds, segmentSeconds, send }),
        headers: { 'x-agent-token': token },
        // 宿主对单次工具调用有硬上限 HOST_TOOL_CAP_MS=725000ms；原来这里写 1500000，
        // 于是整首歌在第 725 秒被宿主掐掉，连结果/错误文本都拿不到（长歌必中）。
        // 700000 = 725000 减 25s 回包余量，把预算压回宿主上限之内。
        timeoutMs: 700000
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: errorText(error, '未知错误') }], isError: true };
    }
  }
);
// 帮群友下模型/资源：走国内镜像（魔搭→hf-mirror）、测速择优、慢自动换源，完成后桥接自己回群。
server.tool(
  'qq_download_model',
  '帮群友下载模型或资源到 ComfyUI 的 models 目录（或通用资源）。内部走国内镜像并自动测速择优、慢就换源：hf:owner/repo/文件名 会自动尝试魔搭→hf-mirror→官方；gh:owner/repo/... 走 ghfast/gh-proxy。下载在后台跑，完成后桥接会自己往本会话发一条结果（成功/失败），你不用再汇报一遍。最多同时 2 个任务。',
  {
    key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    type: z.enum(['checkpoints', 'loras', 'vae', 'text_encoders', 'diffusion_models', 'unet', 'clip', 'clip_vision', 'upscale_models', 'controlnet', 'embeddings', 'style_models', 'model_patches']).describe('放到哪个模型目录（LoRA 就是 loras，大模型是 checkpoints，文本编码器 text_encoders，VAE 是 vae）'),
    source: z.string().describe('来源：hf:作者/仓库/文件名.safetensors 或 gh:作者/仓库/releases/download/... 或 http(s) 直链'),
    filename: z.string().optional().describe('可选：落盘用的文件名（不给就从 source 末段猜）')
  },
  async ({ key, token, type, source, filename }) => {
    try {
      const data = await agentApi('/api/download/start', {
        method: 'POST',
        body: JSON.stringify({ key, type, source, filename: filename ?? '' }),
        headers: { 'x-agent-token': token },
        timeoutMs: 60000
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: errorText(error, '未知错误') }], isError: true };
    }
  }
);

server.tool(
  'qq_download_status',
  '查看最近/正在进行的下载任务（哪个在跑、哪个完成、哪个失败）。群友问“下好了吗”时用。',
  {
    key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）')
  },
  async ({ key, token }) => {
    try {
      // key 必须透传：桥接只在带了 key 时才按会话过滤（bridge.js 的 /api/download/status：
      // reqKey 非空才算 mine，否则把**全部**任务返回）。原来这里只解 token、URL 不带 key，
      // 于是「按 key 过滤」那个分支永远不成立，任何会话的令牌都能看见别的群发起的下载任务。
      const q = new URLSearchParams({ key });
      const data = await agentApi(`/api/download/status?${q.toString()}`, { method: 'GET', headers: { 'x-agent-token': token }, timeoutMs: 30000 });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: errorText(error, '未知错误') }], isError: true };
    }
  }
);

// 「照这张图的人物画」专用：把 QQ 消息里的图落到本地磁盘，返回绝对路径。
server.tool(
  'qq_save_message_image',
  '保存某条 QQ 消息的参考图并返回本地路径。改图时，角色原图填 comfy_draw 的 image，另一张服装或姿势参考填 edit_reference。reserved2 下必须携带会话令牌 token。',
  {
    key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    messageId: z.string().describe('那条带参考图的消息 id（来自 qq_get_recent_messages / 引用消息 / 快照）')
  },
  async ({ key, token, messageId }) => {
    try {
      const data = await agentApi('/api/images/save-message', {
        method: 'POST',
        body: JSON.stringify({ key, messageId }),
        headers: { 'x-agent-token': token },
        timeoutMs: 120000
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: errorText(error, '未知错误') }], isError: true };
    }
  }
);

// 把图片直链或视频推文链接真正下载落盘（二代仿真没有 shell，只能靠这个）。
server.tool(
  'qq_save_media_url',
  '把图片或视频链接保存到工作区，返回本地路径。视频保存结果也会提示本会话已有的自动回传状态。视频已有自动投递记录时可保存用于查看或处理。需要手动交付时查看投递状态；回执未确认先核对会话消息。X 的 video.twimg.com/tweet_video/*.mp4 是动图素材，发送前先转 GIF。',
  {
    key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
    token: z.string().describe('会话令牌（见唤醒提示的【会话令牌】）'),
    url: z.string().describe('图片直链（kind=image）或视频推文/视频链接（kind=video）'),
    kind: z.enum(['image', 'video']).optional().describe('image 保存图片，video 下载视频；省略时按链接推断')
  },
  async ({ key, token, url, kind }) => {
    try {
      const data = await agentApi('/api/media/save', {
        method: 'POST',
        body: JSON.stringify({ key, url, kind }),
        headers: { 'x-agent-token': token },
        timeoutMs: 180000
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: errorText(error, '未知错误') }], isError: true };
    }
  }
);

// ── 语音/ASMR 能力（2026-10-31 新增）──────────────────────────────────────
// 三件事：听懂群友发的语音条（含日语）、去 asmr.one 找素材、把某条音轨的语气学下来
// 变成她说话的参数。注意：asmr_learn 会真的下载音频并切片，耗时 30~90 秒，别连续调。

server.tool(
  'qq_listen_voice',
  '听懂一条 QQ 语音消息（转文字 + 语种 + 情绪）。QQ 语音是真 SILK 编码，扩展名常写成 .amr，桥接内部会先解码再送多语种识别。支持中/日/英/韩/粤自动判别。用法：给当前会话里带 [语音] 的那条消息的 messageId；或者传 qq_get_recent_messages 返回的本地 seq；也可以给语音直链 url。',
  {
    key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
    token: z.string().min(1).describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    messageId: z.string().optional().describe('QQ 原始消息 ID'),
    seq: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional().describe('当前会话内本地消息 seq'),
    url: z.string().optional().describe('也可以直接给语音文件直链（https）'),
    lang: z.string().optional().describe('识别语种：auto（默认）/ zh / ja / en / ko / yue')
  },
  async ({ key, token, messageId, seq, url, lang }) => {
    const targetCount = Number(Boolean(messageId)) + Number(seq !== undefined) + Number(Boolean(url));
    if (targetCount !== 1) {
      return { content: [{ type: 'text', text: 'messageId、seq、url 需要且只能传一个' }], isError: true };
    }
    try {
      const body = { key };
      if (messageId) body.messageId = messageId;
      if (seq !== undefined) body.seq = seq;
      if (url) body.url = url;
      if (lang) body.lang = lang;
      const data = await agentApi('/api/voice/listen', {
        method: 'POST',
        body: JSON.stringify(body),
        headers: token ? { 'x-agent-token': token } : {},
        timeoutMs: 90000
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `听语音失败：${errorText(error, '未知错误')}` }], isError: true };
    }
  }
);

server.tool(
  'qq_asmr_search',
  '在本地 asmr.one 索引里搜作品（标题/社团/声优/标签，空格=同时满足）。索引是事先抓的，不联网。要日语娇喘素材就搜「耳舐め」「ささやき」「ASMR」这类词，lang 传 JPN 只留日语版。',
  {
    key: z.string().optional().describe('会话 key（可选；asmr 端点不按会话过滤，桥接不读这个字段，传了也无害）'),
    token: z.string().optional().describe('会话令牌（可选）'),
    q: z.string().optional().describe('搜索词，空格分词同时满足，例如「耳舐め ささやき」'),
    tags: z.array(z.string()).optional().describe('标签过滤，例如 ["ASMR","バイノーラル"]'),
    lang: z.string().optional().describe('语言版本过滤，例如 JPN / CHI / ENG'),
    minSeconds: z.number().optional().describe('最短时长（秒），找长音轨用'),
    limit: z.number().optional().describe('返回条数，默认 8，最多 30（桥接侧上限 30，超过按 30 处理）')
  },
  async ({ token, q, tags, lang, minSeconds, limit }) => {
    try {
      const data = await agentApi('/api/asmr/search', {
        method: 'POST',
        body: JSON.stringify({ q, tags, lang, minSeconds, limit }),
        headers: token ? { 'x-agent-token': token } : {},
        timeoutMs: 30000
      });
      // 2026-12-07 验收修复：索引文件不存在时 indexed 恒为 0，回执里补一句怎么建，别让她干瞪眼。
      if (data && typeof data.indexed === 'number' && data.indexed === 0) {
        data.hint = '本地 ASMR 索引为空（state/asmr/index.json 不存在）。先运行 node scripts/asmr-cli.mjs index --pages 1 建索引，否则永远搜不到。';
      }
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `搜索失败：${errorText(error, '未知错误')}` }], isError: true };
    }
  }
);

server.tool(
  'qq_asmr_tracks',
  '列出某个 asmr.one 作品的音轨（只返回音频节点，带 ext/时长/大小/直链）。学语气要挑 mp3：同样 10MB，mp3 能听十几分钟，flac 只有一分钟。',
  {
    key: z.string().optional().describe('会话 key（可选；asmr 端点不按会话过滤，桥接不读这个字段，传了也无害）'),
    token: z.string().optional().describe('会话令牌（可选）'),
    workId: z.number().describe('作品 id（从 qq_asmr_search 拿）'),
    limit: z.number().optional().describe('返回多少条，默认 25，最多 60')
  },
  async ({ token, workId, limit }) => {
    try {
      const data = await agentApi('/api/asmr/tracks', {
        method: 'POST',
        body: JSON.stringify({ workId, limit }),
        headers: token ? { 'x-agent-token': token } : {},
        timeoutMs: 60000
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `取音轨失败：${errorText(error, '未知错误')}` }], isError: true };
    }
  }
);

server.tool(
  'qq_asmr_learn',
  '从某个作品的一条音轨里学语气：跳过开头约 60 秒报幕（桥接内置固定值，不可调）→ 均匀切 N 段候选 → 逐段转写+测声学画像（基频/气声比/停顿）→ 按「气声重、话少」打分留最好的几段 → 得出语速/温度/topK/断句参数存成模板。耗时 30~90 秒，一次只学一条音轨。',
  {
    key: z.string().optional().describe('会话 key（可选；asmr 端点不按会话过滤，桥接不读这个字段，传了也无害）'),
    token: z.string().optional().describe('会话令牌（可选）'),
    workId: z.number().describe('作品 id'),
    trackIndex: z.number().optional().describe('池子里第几条音轨（池子=mp3 优先，默认 0）'),
    clips: z.number().optional().describe('留几段样本，默认 3，最多 6'),
    clipSeconds: z.number().optional().describe('每段多长，默认 8 秒'),
    lang: z.string().optional().describe('转写语种，默认 ja')
    // 没有 skipIntro：桥接的 /api/asmr/learn 只转 workId/trackIndex/clips/clipSeconds/lang，
    // 开头报幕由 asmr.js 的 learnStyle 内置跳过（固定 60s 基准）。schema 里再挂一个
    // 「默认 60」的参数只会让模型以为自己能调，实际改了也没用。
  },
  async ({ token, workId, trackIndex, clips, clipSeconds, lang }) => {
    try {
      const data = await agentApi('/api/asmr/learn', {
        method: 'POST',
        body: JSON.stringify({ workId, trackIndex, clips, clipSeconds, lang }),
        headers: token ? { 'x-agent-token': token } : {},
        timeoutMs: 600000
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `学语气失败：${errorText(error, '未知错误')}` }], isError: true };
    }
  }
);

server.tool(
  'qq_asmr_styles',
  '看已经学好的语气模板（含参数与被采样的台词片段）。把某个 id 写进 config.json 的 socialV2.voice.tts.cloneStyle，她之后就用这个节奏说话。桥接固定最多返回 30 条。',
  {
    key: z.string().optional().describe('会话 key（可选；asmr 端点不按会话过滤，桥接不读这个字段，传了也无害）'),
    token: z.string().optional().describe('会话令牌（可选）'),
    lang: z.string().optional().describe('只留某语种的模板')
    // 没有 limit：桥接的 /api/asmr/styles 把条数写死成 30（listStyles(..., { limit: 30 })），
    // schema 里再写「默认 20」只会让模型以为这个参数生效。
  },
  async ({ token, lang }) => {
    try {
      const q = new URLSearchParams();
      if (lang) q.set('lang', lang);
      const data = await agentApi(`/api/asmr/styles${q.toString() ? '?' + q.toString() : ''}`, {
        headers: token ? { 'x-agent-token': token } : {},
        timeoutMs: 30000
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `取语气模板失败：${errorText(error, '未知错误')}` }], isError: true };
    }
  }
);

// ── 梗百科（本地词库，2026-12-07 补）────────────────────────────────────────
// 只碰本仓库的 state/memewiki/memes.db：不联网、不起进程、不跨会话，属于无害模型侧工具。
// 命名沿用 qq_ 前缀，是为了让她在提示词里看到的名字（qq_meme_search）和 schema 里的真实
// 名字完全一致 —— 之前那个 search_meme_wiki 是插件注册的裸名，插件没装就成了幽灵。
server.tool(
  'qq_meme_search',
  '查本地梗百科词库（网络梗、外号、缩写、人名简称、数字梗）。顺序：先查这个，再 qq_slang_query（群内已确认黑话），最后才 mcp__web-search-safe__web_search 上网。返回命中的词条（标题/摘要/标签/别名/出处），查不到就是空数组，别当成工具坏了。',
  {
    query: z.string().min(1).describe('要查的词或外号，例如 马头 / 48bin / 难绷'),
    limit: z.number().int().min(1).max(10).optional().describe('最多返回几条，默认 5'),
  },
  async ({ query, limit }) => {
    try {
      const rows = searchMemeWiki(query, limit ?? 5);
      if (!rows.length) logMemeMiss(query);
      const total = countMemeWiki();
      const payload = { query, total, hits: rows };
      const text = rows.length
        ? serializeModelData(payload)
        : `查不到「${query}」（词库共 ${total ?? 0} 条）。下一步：qq_slang_query 查群内黑话，还没有再 mcp__web-search-safe__web_search 上网。`;
      return { content: [{ type: 'text', text }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `查梗失败：${errorText(error, '未知错误')}` }], isError: true };
    }
  }
);

server.tool(
  'qq_meme_add',
  '把确有来源的梗记进本地词库（她自己在群里刷到的、刚查实的新梗）。只记真的、有出处的；没搞清意思就别写。同名词条默认不覆盖，要改传 overwrite=true（会保留你没传的旧字段）。',
  {
    title: z.string().min(1).max(60).describe('词条标题，就是那个梗/外号本身'),
    summary: z.string().optional().describe('一句话说清它什么意思'),
    tags: z.string().optional().describe('标签，中文顿号分隔，例如 动物梗、表情包、反差'),
    aliases: z.string().optional().describe('别名，英文逗号分隔，例如 matou,马指导'),
    usage: z.string().optional().describe('怎么用，给一句例句最好'),
    origin: z.string().optional().describe('出处：哪个平台、谁先说的、哪条视频/帖'),
    other: z.string().optional().describe('其他补充'),
    overwrite: z.boolean().optional().describe('词条已存在时是否覆盖，默认 false（保留已有内容）'),
  },
  async ({ title, summary, tags, aliases, usage, origin, other, overwrite }) => {
    try {
      ensureMemeWikiDb();
      const result = addMemeWiki({ title, summary, tags, aliases, usage, origin, other, overwrite });
      return { content: [{ type: 'text', text: serializeModelData(result) }], isError: result?.ok === false };
    } catch (error) {
      return { content: [{ type: 'text', text: `记梗失败：${errorText(error, '未知错误')}` }], isError: true };
    }
  }
);

await server.connect(new StdioServerTransport());
