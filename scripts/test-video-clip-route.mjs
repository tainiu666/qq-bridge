// 离线回归：/api/media/video-clip 迁到 media/video-clip-route.js 后，方法与校验顺序保持不变。
import assert from 'node:assert/strict';
import { createConsoleRouter } from '../src/console/router.js';
import { registerVideoClipRoutes } from '../src/media/video-clip-route.js';

function setup(overrides = {}) {
  const state = {
    socialV2: { paused: false },
    cfg: { socialV2: { enabled: true } },
    tokenOk: true,
    sessionAllowed: true,
    originError: '',
    toolEnabled: true,
    handlerCalls: [],
  };
  const router = createConsoleRouter();
  registerVideoClipRoutes(router.on, {
    isAgentCall: req => req.headers['x-agent-call'] !== undefined || Boolean(req.headers['x-agent-token']),
    unifiedAgentToken: (req, body) => {
      const h = String(req.headers['x-agent-token'] || '');
      const b = String(body?.token || '');
      if (h && b && h !== b) return { error: '令牌来源不一致（header 与 body 的 agent token 不同）' };
      return { token: h || b };
    },
    agentTokenOk: () => state.tokenOk,
    v2SessionAllowed: () => state.sessionAllowed,
    v2SessionInterjectionError: () => state.originError,
    v2ToolEnabled: () => state.toolEnabled,
    get handleVideoClipRequest() { return async (body, sendJson) => { state.handlerCalls.push(body); sendJson({ ok: true, sent: true }); }; },
    get socialV2() { return state.socialV2; },
    get cfg() { return state.cfg; },
    ...overrides,
  });
  async function call({ method = 'POST', path = '/api/media/video-clip', headers = {}, body = {}, readBodyThrows = false } = {}) {
    let response = null;
    let reads = 0;
    const ctx = {
      req: { method, headers },
      url: new URL('http://127.0.0.1' + path),
      readBody: async () => { reads += 1; if (readBodyThrows) throw new Error('坏请求体'); return body; },
      sendJson: (data, status = 200) => { response = { data, status }; },
    };
    const handled = await router.dispatch(ctx);
    return { handled, response, reads };
  }
  return { state, call };
}

let passed = 0;
function ok(condition, message) { assert.ok(condition, message); passed += 1; }

// 1) 非智能体调用：不读请求体，仍按旧行为落到统一 404。
{
  const { state, call } = setup();
  const out = await call({ path: '/api/media/video-clip' });
  ok(out.handled === true, '路由被匹配');
  ok(out.reads === 0, '非智能体不读 body');
  assert.deepEqual(out.response, { data: { ok: false, error: 'not found' }, status: 404 });
  ok(state.handlerCalls.length === 0, '非智能体不调用裁剪处理器');
}

// 2) 旧内联分支不区分方法，GET 也必须命中同一套校验与处理器。
{
  const { state, call } = setup();
  const out = await call({ method: 'GET', headers: { 'x-agent-call': '1', 'x-agent-token': 't' }, body: { key: 'group:1', token: 't' } });
  ok(out.handled === true && out.response?.status === 200 && state.handlerCalls.length === 1, 'GET 智能体调用仍执行');
  const other = await call({ path: '/api/media/video-clip/extra', headers: { 'x-agent-call': '1' } });
  ok(other.handled === false, '路径必须精确匹配');
}

// 3) 校验顺序与文案：令牌不一致 → 空令牌 → token 不匹配 → 模式 → 来源 → 暂停/关闭 → 工具开关。
{
  const { state, call } = setup();
  const base = { headers: { 'x-agent-call': '1', 'x-agent-token': 'a' }, body: { key: 'group:1', token: 'b' } };
  let out = await call(base);
  ok(out.response.status === 403 && out.response.data.error === '令牌来源不一致（header 与 body 的 agent token 不同）', 'header/body 令牌冲突先报');
  out = await call({ headers: { 'x-agent-call': '1' }, body: { key: 'group:1' } });
  ok(out.response.status === 403 && out.response.data.error === '会话令牌无效', '空令牌拒绝');
  state.tokenOk = false;
  out = await call({ headers: { 'x-agent-call': '1', 'x-agent-token': 't' }, body: { key: 'group:1', token: 't' } });
  ok(out.response.status === 403 && out.response.data.error === '会话令牌无效', 'token 不匹配拒绝');
  state.tokenOk = true; state.sessionAllowed = false;
  out = await call({ headers: { 'x-agent-call': '1', 'x-agent-token': 't' }, body: { key: 'group:1', token: 't' } });
  ok(out.response.status === 403 && out.response.data.error === '目标不在当前模式允许范围内', '模式不允许拒绝');
  state.sessionAllowed = true; state.originError = '当前轮次未确认来自 QQ';
  out = await call({ headers: { 'x-agent-call': '1', 'x-agent-token': 't' }, body: { key: 'group:1', token: 't' } });
  ok(out.response.status === 403 && out.response.data.error === '当前轮次未确认来自 QQ', '来源校验拒绝');
  state.originError = ''; state.socialV2.paused = true;
  out = await call({ headers: { 'x-agent-call': '1', 'x-agent-token': 't' }, body: { key: 'group:1', token: 't' } });
  ok(out.response.status === 403 && out.response.data.error === 'AI 已暂停或二代模式已关闭', '暂停拒绝');
  state.socialV2.paused = false; state.cfg.socialV2.enabled = false;
  out = await call({ headers: { 'x-agent-call': '1', 'x-agent-token': 't' }, body: { key: 'group:1', token: 't' } });
  ok(out.response.status === 403 && out.response.data.error === 'AI 已暂停或二代模式已关闭', '二代关闭拒绝');
  state.cfg.socialV2.enabled = true; state.toolEnabled = false;
  out = await call({ headers: { 'x-agent-call': '1', 'x-agent-token': 't' }, body: { key: 'group:1', token: 't' } });
  ok(out.response.status === 403 && out.response.data.error === '工具未启用：qq_video_clip', '工具关闭拒绝');
  ok(state.handlerCalls.length === 0, '校验失败不触发处理器');
}

// 4) 全部放行后调用裁剪处理器；暂停/关闭与开关走访问器读最新值。
{
  const { state, call } = setup();
  const body = { key: 'group:1', token: 't', url: 'https://example.invalid/v' };
  const out = await call({ headers: { 'x-agent-call': '1', 'x-agent-token': 't' }, body });
  ok(out.response.status === 200 && out.response.data.ok === true && out.response.data.sent === true, '成功路径返回处理器结果');
  ok(state.handlerCalls.length === 1 && state.handlerCalls[0] === body, '处理器收到原请求体');
  const { state: s2, call: c2 } = setup();
  s2.cfg.socialV2.enabled = true;
  const late = await c2({ headers: { 'x-agent-call': '1', 'x-agent-token': 't' }, body });
  ok(late.response.status === 200, '注册后读取最新 cfg');
}

// 5) 请求体解析异常由外层 bridge catch 兜底：这里确认异常原样抛出。
{
  const { call } = setup();
  await assert.rejects(() => call({ headers: { 'x-agent-call': '1', 'x-agent-token': 't' }, readBodyThrows: true }), /坏请求体/);
  passed += 1;
}

console.log('test-video-clip-route: 通过 ' + passed + ' 项');

// 6) 视频发送总开关关闭：在入口直接拒绝，不进入下载/裁剪处理器。
{
  const { state, call } = setup();
  state.cfg.socialV2.biliVideo = { enabled: false };
  const out = await call({ headers: { 'x-agent-call': '1', 'x-agent-token': 't' }, body: { key: 'group:1', token: 't', url: 'https://example.invalid/v' } });
  ok(out.response.status === 403, '总开关关闭返回 403');
  ok(/视频发送已临时关闭/.test(out.response.data.error), '提示明确已临时关闭');
  ok(state.handlerCalls.length === 0, '总开关关闭不进入裁剪处理器');
}
