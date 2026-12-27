import path from 'node:path';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

export const DISPATCH_PRESET = 'ops-ptc';

// Keep the pure projection helpers self-contained: a dispatched workspace only
// receives the files listed in its manifest, so the transport adapters may not
// be present there. The same helpers live in dsh-client.js/dsh-endpoint.js and
// must stay behavior-compatible with them.
function blocksToText(content) {
  return (content ?? [])
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('');
}

function normalizeDshBaseUrl(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
    if (url.username || url.password) return '';
    url.search = '';
    url.hash = '';
    url.pathname = url.pathname.replace(/\/+$/, '');
    return url.toString().replace(/\/+$/, '');
  } catch {
    return '';
  }
}

function isLoopbackBase(baseUrl) {
  try {
    const url = new URL(String(baseUrl));
    const host = url.hostname.toLowerCase();
    if (host === 'localhost' || host.endsWith('.localhost')) return true;
    if (host === '::1' || host === '[::1]') return true;
    // 127.0.0.0/8 整个网段都是回环
    return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
  } catch {
    return false;
  }
}

export class DshDispatchError extends Error {
  constructor(method, error) {
    super(`${method}: ${error?.code || 'RPC error'} ${error?.message || ''}`.trim());
    this.code = error?.code;
  }
}

export function createDispatchApi({ base, discover, probe, createClient,
  timeoutMs = process.env.QQB_DISPATCH_TIMEOUT_MS } = {}) {
  // A busy desktop may still be processing previous session creations.
  // Only extend the wait for this dispatcher, never replay a write here.
  const wait = Number(timeoutMs);
  const extended = Number.isSafeInteger(wait) && wait >= 9000 && wait <= 120000;
  let current = normalizeDshBaseUrl(base);
  if (base && (!current || !isLoopbackBase(current))) throw new Error('DSH 地址必须是本机 HTTP 地址');
  let client;
  let endpointModule;
  let probeMs = 0;

  async function connect() {
    if (client) return client;
    // Load the network adapters only when they are actually needed. Pure
    // projection/validation and injected test transports must not require the
    // transport modules to exist in an isolated dispatch workspace.
    const loadEndpoint = async () => (endpointModule ??= await import('./dsh-endpoint.js'));
    const probeBase = probe ?? (await loadEndpoint()).probeDshBaseUrl;
    const probeStarted = performance.now();
    let found;
    try {
      found = current && await probeBase(current, extended ? { timeoutMs: wait } : undefined)
        ? current : await (discover ?? (await loadEndpoint()).discoverDshBaseUrl)({ current });
    } finally {
      probeMs = Math.round(performance.now() - probeStarted);
    }
    if (!found || !isLoopbackBase(found)) {
      throw Object.assign(new Error('找不到已登录的本机 DeepSeek Harness'), { code: 'DISPATCH_ENDPOINT_UNAVAILABLE' });
    }
    current = found;
    if (createClient) {
      client = createClient(current);
    } else {
      const { NodeApiClient } = await import('./dsh-client.js');
      client = new NodeApiClient(current, extended ? wait : 8000, {});
    }
    return client;
  }

  async function call(method, request) {
    const connection = await connect();
    // session/state is newer than the bridge's RPC argument table.
    const payload = method === 'session/state' ? { request } : request;
    let reply;
    try {
      reply = await connection.callUnary(method, payload, AbortSignal.timeout(extended ? wait : 9000));
    } catch (error) {
      client = undefined;
      throw error;
    }
    if (!reply.result.ok) throw new DshDispatchError(method, reply.result.error);
    return reply.result.value;
  }

  return {
    get base() { return current; },
    get probeMs() { return probeMs; },
    write: call,
    async read(method, request) {
      try { return await call(method, request); }
      catch (error) {
        // A negative RPC reply or an HTTP client error won't improve on reconnect.
        if (error instanceof DshDispatchError || /\bHTTP 4\d\d\b/.test(error.message)
            || error.code === 'DISPATCH_ENDPOINT_UNAVAILABLE') throw error;
        return call(method, request);
      }
    }
  };
}

export async function dispatchEvents(api, sessionId, { after = -1, through } = {}) {
  const events = [];
  let before;
  for (;;) {
    const page = await api.read('session/page', {
      address: { kind: 'session', sessionId }, maxMessages: 40,
      ...(before === undefined ? {} : { beforeSeq: before }),
      ...(through === undefined ? {} : { throughSeq: through })
    });
    through ??= page.cursor;
    const records = page.records.map((record) => record.event).filter((event) => Number.isSafeInteger(event?.seq));
    events.push(...records.filter((event) => event.seq > after));
    const earliest = Math.min(...records.map((event) => event.seq));
    if (!page.hasMore || earliest <= after) break;
    if (!Number.isFinite(earliest) || (before !== undefined && earliest >= before)) {
      throw new Error('DSH 会话分页未能继续，保留原任务游标');
    }
    before = earliest;
  }
  return events.sort((a, b) => a.seq - b.seq);
}

function toolPhase(name, args) {
  const value = `${name || ''} ${JSON.stringify(args ?? {})}`;
  if (/\b(?:node\b[^\n]*--(?:test|check)\b|(?:npm|pnpm|yarn)\s+(?:run\s+)?test\b|pytest|vitest|cargo test|go test)\b/i.test(value)) return 'testing';
  if (/apply_patch|(?:edit|write)(?:_local)?_file|Set-Content|writeFile(?:Sync)?/i.test(value)) return 'editing';
  return 'tool';
}

const phaseText = {
  queued: '排队', running: '执行中', editing: '正在改', testing: '正在测', tool: '正在调用工具',
  approval: '等待审批', question: '等待用户输入', other: '等待确认',
  stopping: '正在停止', paused: '已暂停', completed: '已完成', failed: '失败', ready: '等待派发',
  disconnected: 'DSH 不可达',
  'session-missing': '原会话不存在',
  awaiting: '已接单，等待新回合记录',
};

const CONNECTION_ERROR_CODES = new Set([
  'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET', 'FETCH_FAILED', 'DISPATCH_ENDPOINT_UNAVAILABLE'
]);

/**
 * 判断错误是否属于可恢复的 DSH 连接故障。
 * 模型线路不匹配、预设缺失和协议拒绝必须继续抛出，避免把配置错误伪装成
 * 暂时离线。找不到本机 Harness 则允许 status/watch 展示本地状态并等待恢复。
 */
export function isDispatchConnectionError(error) {
  if (!error || error instanceof DshDispatchError) return false;
  if (error.name === 'TimeoutError' || CONNECTION_ERROR_CODES.has(error.code)
      || CONNECTION_ERROR_CODES.has(error.cause?.code)) return true;
  return /^(?:找不到已登录的本机 DeepSeek Harness|fetch failed|connection (?:refused|reset|closed)|socket hang up|timeout)\b/i
    .test(String(error.message ?? error));
}

// Missing sessions are a response from a reachable host. Never report their queue
// as empty or allow this local view to satisfy the review/verify/apply gate.
export function projectLocalDispatch(job, error) {
  const messages = Array.isArray(job?.messages) ? job.messages : [];
  const pending = messages.filter((message) => !message.accepted).length;
  const missing = error?.code === 'session/not-found';
  const status = job?.paused ? 'paused' : missing ? 'session-missing'
    : (!job?.sessionReady || pending ? 'ready' : 'disconnected');
  return {
    status,
    label: phaseText[status],
    cursor: -1,
    tool: undefined,
    turn: undefined,
    finalText: '',
    updates: [],
    pendingUserInputs: [],
    queued: null,
    ownQueued: null,
    connection: missing ? 'connected' : error ? 'unavailable' : 'not-checked',
    ...(missing ? { sessionMissing: true, sessionError: error.code }
      : error ? { connectionError: String(error.message ?? error) } : {}),
    localPending: pending,
    localAccepted: messages.length - pending,
  };
}

export function projectDispatch(events, state, job) {
  const sentIds = new Set(job.messages.map((message) => message.id));
  const lastMessage = job.messages.at(-1);
  let lastInputSeq;
  let seenOwnInput = false;
  let observedRoute;
  const updates = [];
  const activeTools = new Map();
  let terminal;
  let turnStarted = false;
  let finalText = '';
  for (const event of events) {
    const data = event.data ?? {};
    if (event.type === 'turn/start') {
      turnStarted = true;
      terminal = undefined;
      finalText = '';
      observedRoute = undefined;
      activeTools.clear();
    } else if (event.type === 'tool/call') {
      const info = { kind: toolPhase(data.name, data.arguments), tool: data.name };
      activeTools.set(data.callId, info);
      updates.push({ seq: event.seq, ...info });
    } else if (event.type === 'tool/result') {
      const callId = data.message?.toolCallId;
      const info = activeTools.get(callId);
      if (info) {
        activeTools.delete(callId);
        updates.push({ seq: event.seq, kind: 'tool-result', tool: info.tool, ok: !data.message.isError });
      }
    } else if (event.type === 'assistant/message') {
      const source = data.message?.source;
      if (source?.provider && source.model) observedRoute = { provider: source.provider, model: source.model };
      const text = blocksToText(data.message?.content).trim();
      if (text) finalText = text;
    } else if (event.type === 'user/message' && data.source?.kind === 'user') {
      if (sentIds.has(data.source.rpcId)) {
        seenOwnInput = true;
        if (data.source.rpcId === lastMessage?.id) lastInputSeq = event.seq;
        continue;
      }
      const text = blocksToText(data.content).trim();
      if (text) updates.push({ seq: event.seq, kind: 'user-input', messageId: data.id ?? data.source.rpcId, text });
    } else if (event.type === 'turn/end') {
      activeTools.clear();
      const reason = data.reason?.kind ?? data.reason;
      terminal = { seq: event.seq, reason };
      updates.push({ seq: event.seq, kind: 'turn-end', reason });
    }
  }
  const activeTool = [...activeTools.values()].at(-1);
  const pending = state?.pendingInput?.[0];
  // A receipt can precede both the queue view and the next turn. An old turn/end
  // cannot settle the new input. Older histories may have no rpcId at all.
  const awaiting = seenOwnInput && lastMessage?.accepted && !lastMessage.held
    && (lastInputSeq === undefined || (terminal && terminal.seq < lastInputSeq));
  if (awaiting) terminal = undefined;
  let status;
  if (pending) status = phaseText[pending] ? pending : 'other';
  else if (job.paused) status = state?.running ? 'stopping' : 'paused';
  // Before a DSH session is created, unaccepted messages exist only in the local
  // dispatch record. Do not project them as queued in Harness, which implies the
  // request reached its session queue.
  else if (!job.sessionReady) status = 'ready';
  else if (state?.running) status = activeTool?.kind ?? 'running';
  // Only the live session queue proves a request is waiting in Harness. A
  // locally recorded message without an admission receipt stays "ready" until
  // the queue shows it or recover replays it with the same requestId.
  else if (state?.queue?.length) status = 'queued';
  else if (job.messages.some((message) => !message.accepted)) status = 'ready';
  else if (awaiting) status = 'awaiting';
  else if (terminal?.reason === 'completed') status = 'completed';
  else if (['aborted', 'canceled', 'cancelled'].includes(terminal?.reason)) status = 'paused';
  else if (terminal) status = 'failed';
  else if (turnStarted && state?.active === false) status = 'paused';
  else status = job.sessionReady ? 'queued' : 'ready';
  const queue = state?.queue ?? [];
  // Script-sent inputs always carry this job's requestId as rpcId. Queue items
  // without one (or with a foreign one) are native DSH input and must stay visible.
  const pendingUserInputs = queue
    .filter((item) => !item.rpcId || !sentIds.has(item.rpcId))
    .map((item) => ({ messageId: item.id ?? item.rpcId, text: blocksToText(item.content).trim() }))
    .filter((item) => item.text);
  // queued counts every item still waiting in the session queue, including the ones this
  // script dispatched; pendingUserInputs deliberately lists only outside input.
  const ownQueued = queue.filter((item) => item.rpcId && sentIds.has(item.rpcId)).length;
  const settled = ['completed', 'failed', 'paused'].includes(status) && !!terminal;
  return { status, label: phaseText[status], cursor: state?.cursor ?? -1, tool: activeTool?.tool,
    observedRoute: awaiting ? undefined : observedRoute, turn: settled ? terminal : undefined,
    finalText: settled ? finalText : '', updates, pendingUserInputs, queued: queue.length, ownQueued };
}

async function assertDispatchRoute(api, job) {
  // A model selected explicitly in the session takes precedence over the desktop default.
  let selection;
  if (job.sessionReady) {
    const projection = await api.read('session/projections', { sessionId: job.sessionId });
    selection = projection?.values?.modelSelection?.next;
  }
  if (!selection) selection = await defaultModelSelection(api);
  if (selection?.provider !== job.provider || selection?.model !== job.model) {
    throw Object.assign(new Error(`DSH 当前模型 ${selection?.provider || '?'}/${selection?.model || '?'} 与本任务 ${job.provider}/${job.model} 不一致`),
      { code: 'DISPATCH_MODEL_MISMATCH' });
  }
}

async function resolveDispatchModel(api, job, save) {
  if (job.sessionReady || job.modelPolicy !== 'follow-default') return;
  const selection = await defaultModelSelection(api);
  if (!selection || typeof selection.provider !== 'string' || typeof selection.model !== 'string'
      || !selection.provider.trim() || !selection.model.trim()) {
    throw new Error('DSH 当前没有可确认的默认模型，任务尚未投递');
  }
  job.provider = selection.provider;
  job.model = selection.model;
  job.modelPolicy = 'resolved-default';
  job.modelResolvedAt = Date.now();
  save(job);
}

async function defaultModelSelection(api) {
  try {
    const catalog = await api.read('session/modelCatalog');
    if (catalog?.default) return catalog.default;
    throw new Error('DSH 模型目录未返回默认模型，无法确认派工线路');
  } catch (error) {
    // Older Harness builds do not expose this endpoint. Keep other failures visible
    // so an outage or authentication problem cannot silently select another model.
    const unsupported = error?.code === 'session/modelCatalog/not-found'
      || error?.code === 'rpc/method-not-found'
      || /\/api\/session\/modelCatalog: HTTP 404\b/i.test(String(error?.message ?? error));
    if (!unsupported) throw error;
  }

  const settings = await api.read('settings/describe');
  const modelSetting = settings?.namespaces?.find((namespace) => namespace.ns === 'agent-default-model');
  return modelSetting?.value;
}

// 只对新会话的建单阶段限流。已建会话继续并发，进程退出时系统释放管道锁。
function sharedInFlight(dir, ttl) {
  let n = 0, names = [];
  try { names = fs.readdirSync(dir); } catch { return 0; }
  for (const name of names) {
    const m = /^(\d+)-(\d+)-[a-z0-9]+\.ticket$/.exec(name);
    if (!m) continue;
    const f = path.join(dir, name);
    const age = Date.now() - +m[2];
    let ok = age >= 0 && age <= ttl;
    if (ok && +m[1] !== process.pid) {
      try { process.kill(+m[1], 0); } catch (e) { ok = e.code === 'EPERM'; }
    }
    if (ok) n++;
    else { try { fs.rmSync(f, { force: true }); } catch {} }
  }
  return n;
}

const admissionInFlight = new Map();

export function dispatchBackoffMs({ probeMs = 0, elapsedMs = 0, inFlight = 1 } = {}) {
  const probe = Math.max(0, Number(probeMs) || 0);
  const elapsed = Math.max(0, Number(elapsedMs) || 0);
  const pending = Math.max(1, Math.ceil(Number(inFlight) || 1));
  const pressure = Math.max(probe, elapsed);
  if (pressure <= 1000) return 0;
  const factor = 1 + Math.min(pending - 1, 4) * 0.5;
  return Math.min(3000, Math.round((pressure / 2) * factor));
}

// 只对新会话的建单阶段限流。已建会话继续并发，进程退出时系统释放管道锁。
export async function withDispatchAdmission(root, work, {
  timeoutMs = 120000, now = () => performance.now(), sleep = delay,
  ticketDir, ticketTtlMs = 300000
} = {}) {
  const key = path.resolve(root).toLowerCase();
  const id = createHash('sha256').update(key).digest('hex').slice(0, 24);
  const name = process.platform === 'win32' ? '\\\\.\\pipe\\qqb-create-' + id
    : process.platform === 'linux' ? '\0qqb-create-' + id : path.join(root, '.dispatch-create.sock');
  const dir = ticketDir ?? path.join(os.tmpdir(), 'qqb-dispatch-wait-' + id);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const ticket = path.join(dir, `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}.ticket`);
  fs.writeFileSync(ticket, '', { mode: 0o600, flag: 'wx' });
  admissionInFlight.set(key, (admissionInFlight.get(key) ?? 0) + 1);
  const inFlight = () => Math.max(admissionInFlight.get(key) ?? 0, sharedInFlight(dir, ticketTtlMs));
  const started = now();
  let retries = 0;
  try {
    for (;;) {
      const server = net.createServer(socket => socket.destroy());
      const locked = await new Promise((resolve, reject) => {
        server.once('error', e => e.code === 'EADDRINUSE' ? resolve(false) : reject(e));
        server.listen(name, () => resolve(true));
      });
      if (locked) {
        const admitted = now();
        const context = { retries, get inFlight() { return inFlight(); }, probeMs: 0 };
        try { return await work(Math.round(admitted - started), context); }
        finally {
          const ms = dispatchBackoffMs({ probeMs: context.probeMs, elapsedMs: now() - admitted, inFlight: inFlight() });
          try { if (ms > 0) await sleep(ms); }
          finally { await new Promise(done => server.close(done)); }
        }
      }
      retries++;
      const elapsed = now() - started;
      if (elapsed >= timeoutMs) {
        throw Object.assign(Error('DSH 建单排队超时，请用原任务 ID recover (' + Math.round(elapsed) + 'ms, retries=' + retries + ')'),
          { code: 'DISPATCH_ADMISSION_TIMEOUT', waitMs: Math.round(elapsed), retries, inFlight: inFlight() });
      }
      await sleep(100 + Math.random() * 150);
    }
  } finally {
    const left = (admissionInFlight.get(key) ?? 1) - 1;
    if (left <= 0) admissionInFlight.delete(key);
    else admissionInFlight.set(key, left);
    try { fs.rmSync(ticket, { force: true }); } catch {}
  }
}

export async function deliverDispatch(api, job, save) {
  if (job.sessionReady || !job.workspaceRoot || job.paused || job.messages.every(m => m.accepted)) {
    return deliverNow(api, job, save);
  }
  return withDispatchAdmission(job.workspaceRoot, async (waitMs, context) => {
    const timings = { waitMs, admissionRetries: context.retries, admissionInFlight: context.inFlight };
    const timed = kind => async (method, args) => {
      const start = performance.now();
      try { return await api[kind](method, args); }
      finally { timings[method] = (timings[method] ?? 0) + Math.round(performance.now() - start); }
    };
    const proxy = { get base() { return api.base; }, read: timed('read'), write: timed('write') };
    try {
      await deliverNow(proxy, job, save);
    } finally {
      const probeMs = Math.max(
        Number(api.probeMs) || 0,
        timings['session/modelCatalog'] ?? 0,
        timings['settings/describe'] ?? 0
      );
      context.probeMs = probeMs;
      timings.probeMs = probeMs;
    }
    return timings;
  });
}

async function deliverNow(api, job, save) {
  if (job.paused || job.messages.every((message) => message.accepted)) return;
  if (!job.sessionReady) {
    if (job.modelPolicy === 'follow-default') await resolveDispatchModel(api, job, save);
    else await assertDispatchRoute(api, job);
    const { presets } = await api.read('agentPresets/list');
    if (!presets?.some(({ id }) => id === DISPATCH_PRESET)) {
      throw new Error('当前 DSH 没有 OPS (PTC) 预设（ops-ptc），任务尚未投递');
    }
    const root = job.workspaceRoot ?? job.workspace;
    const { workspace, created } = await api.write('workspace/create', { path: root });
    if (created || workspace.title === path.basename(root) || (!job.workspaceRoot && !workspace.sessionIds.includes(job.sessionId))) {
      const renamed = await api.write('workspace/rename', { workspaceId: workspace.workspaceId, title: job.workspaceTitle });
      job.workspaceTitle = renamed.workspace?.title ?? job.workspaceTitle;
    } else {
      job.workspaceTitle = workspace.title ?? job.workspaceTitle;
    }
    if (!workspace.sessionIds.includes(job.sessionId)) {
      const created = await api.write('session/create', {
        workspaceId: workspace.workspaceId, sessionId: job.sessionId, agentPreset: DISPATCH_PRESET
      });
      if (created.sessionId !== job.sessionId) throw new Error('DSH 返回了不同的会话 ID');
      if (created.agentPreset && created.agentPreset !== DISPATCH_PRESET) {
        throw new Error('DSH 未按 OPS (PTC) 创建会话，任务尚未投递');
      }
    }
    await api.write('session/rename', { sessionId: job.sessionId, title: job.title });
    job.sessionReady = true;
    job.base = api.base;
    save(job);
  }
  // Harness makes prompt admission idempotent by requestId. A timeout leaves the
  // durable ID intact, including a crash between admission and the local receipt.
  for (const message of job.messages.filter((item) => !item.accepted)) {
    await assertDispatchRoute(api, job);
    const receipt = await api.write('session/prompt', {
      // Keep the delivery mode with the durable request so recovery preserves
      // whether this message was queued or meant to steer the active turn.
      sessionId: job.sessionId, requestId: message.id,
      mode: message.mode === 'steer' ? 'steer' : 'queue',
      content: [{ type: 'text', text: message.text }]
    });
    if (receipt?.accepted !== true) throw new Error('DSH 未确认接单');
    message.accepted = true;
    job.base = api.base;
    save(job);
  }
}

export async function readDispatch(api, job, events = []) {
  if (!job.sessionReady) return { events, summary: projectDispatch(events, null, job) };
  const state = await api.read('session/state', { sessionId: job.sessionId });
  const cursor = events.at(-1)?.seq ?? -1;
  if (state.cursor < cursor) throw new Error('DSH 会话游标回退，等待原会话恢复');
  const history = state.cursor === cursor ? events
    : [...events, ...await dispatchEvents(api, job.sessionId, { after: cursor, through: state.cursor })];
  return { events: history, summary: projectDispatch(history, state, job) };
}
