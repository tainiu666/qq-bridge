import path from 'node:path';
import { blocksToText, isLoopbackBase, NodeApiClient } from './dsh-client.js';
import { discoverDshBaseUrl, normalizeDshBaseUrl, probeDshBaseUrl } from './dsh-endpoint.js';

export const DISPATCH_PRESET = 'ops-ptc';

export class DshDispatchError extends Error {
  constructor(method, error) {
    super(`${method}: ${error?.code || 'RPC error'} ${error?.message || ''}`.trim());
    this.code = error?.code;
  }
}

export function createDispatchApi({ base, discover = discoverDshBaseUrl, probe = probeDshBaseUrl,
  createClient = (url) => new NodeApiClient(url, 8000, {}) } = {}) {
  let current = normalizeDshBaseUrl(base);
  if (base && (!current || !isLoopbackBase(current))) throw new Error('DSH 地址必须是本机 HTTP 地址');
  let client;

  async function connect() {
    if (client) return client;
    const found = current && await probe(current) ? current : await discover({ current });
    if (!found || !isLoopbackBase(found)) throw new Error('找不到已登录的本机 DeepSeek Harness');
    current = found;
    client = createClient(current);
    return client;
  }

  async function call(method, request) {
    const connection = await connect();
    // session/state is newer than the bridge's RPC argument table.
    const payload = method === 'session/state' ? { request } : request;
    let reply;
    try {
      reply = await connection.callUnary(method, payload, AbortSignal.timeout(9000));
    } catch (error) {
      client = undefined;
      throw error;
    }
    if (!reply.result.ok) throw new DshDispatchError(method, reply.result.error);
    return reply.result.value;
  }

  return {
    get base() { return current; },
    write: call,
    async read(method, request) {
      try { return await call(method, request); }
      catch (error) {
        if (error instanceof DshDispatchError) throw error;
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
};

export function projectDispatch(events, state, job) {
  const sentIds = new Set(job.messages.map((message) => message.id));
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
      const text = blocksToText(data.message?.content).trim();
      if (text) finalText = text;
    } else if (event.type === 'user/message' && data.source?.kind === 'user' && !sentIds.has(data.source.rpcId)) {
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
  let status;
  if (pending) status = phaseText[pending] ? pending : 'other';
  else if (job.paused) status = state?.running ? 'stopping' : 'paused';
  // Before a DSH session is created, unaccepted messages exist only in the local
  // dispatch record. Do not project them as queued in Harness, which implies the
  // request reached its session queue.
  else if (!job.sessionReady) status = 'ready';
  else if (state?.running) status = activeTool?.kind ?? 'running';
  else if (state?.queue?.length || job.messages.some((message) => !message.accepted)) status = 'queued';
  else if (terminal?.reason === 'completed') status = 'completed';
  else if (['aborted', 'canceled', 'cancelled'].includes(terminal?.reason)) status = 'paused';
  else if (terminal) status = 'failed';
  else if (turnStarted && state?.active === false) status = 'paused';
  else status = job.sessionReady ? 'queued' : 'ready';
  const queue = state?.queue ?? [];
  const pendingUserInputs = queue
    .filter((item) => item.rpcId && !sentIds.has(item.rpcId))
    .map((item) => ({ messageId: item.id ?? item.rpcId, text: blocksToText(item.content).trim() }))
    .filter((item) => item.text);
  // queued counts every item still waiting in the session queue, including the ones this
  // script dispatched; pendingUserInputs deliberately lists only outside input.
  const ownQueued = queue.filter((item) => item.rpcId && sentIds.has(item.rpcId)).length;
  return { status, label: phaseText[status], cursor: state?.cursor ?? -1, tool: activeTool?.tool, turn: terminal,
    finalText: terminal ? finalText : '', updates, pendingUserInputs, queued: queue.length, ownQueued };
}

async function assertDispatchRoute(api, job) {
  // A model selected explicitly in the session takes precedence over the desktop default.
  let selection;
  if (job.sessionReady) {
    const projection = await api.read('session/projections', { sessionId: job.sessionId });
    selection = projection?.values?.modelSelection?.next;
  }
  selection ??= (await api.read('session/modelCatalog')).default;
  if (selection?.provider !== job.provider || selection?.model !== job.model) {
    throw new Error(`DSH 当前模型 ${selection?.provider || '?'}/${selection?.model || '?'} 与本任务 ${job.provider}/${job.model} 不一致`);
  }
}

export async function deliverDispatch(api, job, save) {
  if (job.paused || job.messages.every((message) => message.accepted)) return;
  await assertDispatchRoute(api, job);
  if (!job.sessionReady) {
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
    await assertDispatchRoute(api, job);
  }
  // Harness makes prompt admission idempotent by requestId. A timeout leaves the
  // durable ID intact, including a crash between admission and the local receipt.
  for (const message of job.messages.filter((item) => !item.accepted)) {
    const receipt = await api.write('session/prompt', {
      // Legacy jobs may still have an unsent steer message. Queue it so recovery
      // cannot interrupt an in-progress turn, while retaining its request ID.
      sessionId: job.sessionId, requestId: message.id, mode: 'queue',
      content: [{ type: 'text', text: message.text }]
    });
    if (!receipt.accepted) throw new Error('DSH 未确认接单');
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
