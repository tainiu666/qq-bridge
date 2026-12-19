/**
 * 功能恢复回归（2026-12-09）：只跑本地纯逻辑 + 假依赖，绝不启停任何进程/服务、
 * 不发任何 QQ 消息、不动线上 state。
 *
 * 覆盖本单修的 5 项功能缺陷里可离线验证的部分：
 *   A 清空工作区：列表失败 / 停止失败 / 归档失败 → 准确失败 + 部分结果，本地不推进
 *   B 3100 安全重启：attempt 归因（旧报告不能提前结束轮询）+ 下发失败可反馈
 *   C 7799 控制台：三态健康 + fresh=1 手动刷新（从页面源码取真实函数跑）
 *   D 语音自动补发：排队/合成中断可恢复、发送中与回执未知去重、跨代/换号不补发
 *
 * 跑法：node scripts/test-functional-recovery.mjs
 */
import { createVoiceOutboxStore, voiceJobAuthorized } from '../src/voice-persistence.js';
import { isWorkspaceStatePath, runWorkspaceReset } from '../src/workspace-reset.js';
import { makeRestartAttempt, restartLaunchView } from '../src/restart-state.js';
import { bridgeHarness } from './audit-bridge-harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { createVoiceOutbox, planVoiceRecovery } from '../src/voice-outbox.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP_ROOT = (() => {
  const dir = path.join(ROOT, '.dispatch-tmp');
  try { fs.mkdirSync(dir, { recursive: true }); return fs.mkdtempSync(path.join(dir, 'recovery-')); }
  catch { return fs.mkdtempSync(path.join(os.tmpdir(), 'qqb-recovery-')); }
})();

let bad = 0;
const ok = (cond, name, extra = '') => {
  if (cond) console.log('  OK   ' + name + (extra ? ' — ' + extra : ''));
  else { bad += 1; console.log('  FAIL ' + name + (extra ? ' — ' + extra : '')); }
};
const eq = (a, b, name) => ok(JSON.stringify(a) === JSON.stringify(b), name, JSON.stringify(a) + ' vs ' + JSON.stringify(b));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── 从源码里取真实函数：测的就是线上跑的那一份，而不是另抄一版 ──────────────
/** 跳过字符串字面量（单引号/双引号/反引号，支持反斜杠转义）。 */
function skipString(source, i) {
  const quote = source[i];
  i += 1;
  while (i < source.length) {
    const ch = source[i];
    if (ch === '\\') { i += 2; continue; }
    if (ch === quote) return i + 1;
    i += 1;
  }
  return i;
}
/** 从 start 处的开括号配对到闭括号，跳过字符串与 //、/* *\/ 注释；返回闭括号后一位。 */
function matchPair(source, start, open, close) {
  let depth = 0;
  for (let i = start; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '/' && source[i + 1] === '/') {
      const nl = source.indexOf('\n', i);
      if (nl < 0) return -1;
      i = nl;
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2);
      if (end < 0) return -1;
      i = end + 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { i = skipString(source, i) - 1; continue; }
    if (ch === open) depth += 1;
    else if (ch === close) { depth -= 1; if (!depth) return i + 1; }
  }
  return -1;
}
/** 取 `function name(` / `async function name(` 的完整源码（先配对参数括号，再配对函数体）。 */
function extractFunction(source, name) {
  const re = new RegExp('(?:async\\s+)?function\\s+' + name + '\\s*\\(');
  const m = re.exec(source);
  if (!m) throw new Error('源码里找不到函数 ' + name);
  const parenEnd = matchPair(source, source.indexOf('(', m.index), '(', ')');
  if (parenEnd < 0) throw new Error('参数括号未闭合：' + name);
  const bodyStart = source.indexOf('{', parenEnd);
  if (bodyStart < 0) throw new Error('函数没有函数体：' + name);
  const bodyEnd = matchPair(source, bodyStart, '{', '}');
  if (bodyEnd < 0) throw new Error('函数未闭合：' + name);
  return source.slice(m.index, bodyEnd);
}
const loadFrom = (source, name) => new Function('return (' + extractFunction(source, name) + ')')();

const bridgeSource = fs.readFileSync(path.join(ROOT, 'src', 'bridge.js'), 'utf8');
const consoleSource = fs.readFileSync(path.join(ROOT, 'public', 'console.html'), 'utf8');

// ═══ A. 清空工作区：失败要准确、本地不推进、归档过 unwrap 才计数 ═══════════
console.log('## A 清空工作区（共享流程与控制台入口）');
{
  const stateDir = path.join(TMP_ROOT, 'state');
  const makeUnwrap = (raw) => (value, label) => {
    if (!value || typeof value !== 'object' || value.ok === false) throw new Error(label + ' 失败');
    return value.value !== undefined ? value.value : value;
  };
  const makeDeps = (over = {}) => {
    const calls = { backup: 0, clearLocal: 0, bumpEpoch: 0, stop: [], archive: [], list: 0 };
    const deps = {
      timeoutMs: 1000,
      withTimeout: (p, ms, label) => Promise.resolve(p),
      unwrap: makeUnwrap(),
      isUnderState: cwd => isWorkspaceStatePath(cwd, stateDir),
      backup: () => { calls.backup += 1; },
      clearLocal: () => { calls.clearLocal += 1; },
      bumpEpoch: () => { calls.bumpEpoch += 1; },
      log: () => {},
      api: {
        sessions: { list: async () => { calls.list += 1; return { ok: true, value: { items: over.items ?? [] } }; } },
        stopSessionWork: async (id) => { calls.stop.push(id); if (over.stopFail && over.stopFail.includes(id)) throw new Error('stop 挂了'); return { ok: true }; },
        workspace: { archiveSession: async ({ sessionId }) => { calls.archive.push(sessionId); if (over.archiveFail && over.archiveFail.includes(sessionId)) return { ok: false }; return { ok: true, value: { sessionId } }; } }
      },
      ...(over.deps || {})
    };
    return { deps, calls };
  };
  const session = (sessionId, cwd, extra = {}) => ({ sessionId, cwd, ...extra });

  {
    const { deps, calls } = makeDeps();
    deps.api.sessions.list = async () => { throw new Error('DSH 连不上'); };
    const r = await runWorkspaceReset(deps);
    eq([r.ok, r.code], [false, 'list_failed'], '列表失败 → 明确失败');
    eq(calls.clearLocal + calls.bumpEpoch, 0, '列表失败时本地清理一步都不推进');
    ok(/未清空任何会话/.test(r.error), '错误里说清「未清空」', r.error);
  }
  {
    const { deps, calls } = makeDeps({ deps: { backup: () => { throw new Error('磁盘只读'); } } });
    const r = await runWorkspaceReset(deps);
    eq([r.ok, r.code], [false, 'backup_failed'], '备份失败 → 明确失败');
    eq(calls.list, 0, '备份失败连列表都不读');
    eq(calls.clearLocal + calls.bumpEpoch, 0, '备份失败本地不推进');
  }
  {
    const { deps, calls } = makeDeps({
      items: [session('s1', path.join(stateDir, 'qq-chat', 'a'), {}), session('s2', path.join(stateDir, 'qq-chat', 'b'))],
      stopFail: ['s2']
    });
    const r = await runWorkspaceReset(deps);
    eq([r.ok, r.code], [false, 'partial_failure'], '停止失败 → 部分失败');
    eq(calls.archive, ['s1'], '停不掉的会话绝不归档');
    eq([r.archivedCount, r.stoppedCount], [1, 1], '部分结果准确');
    eq(r.failures.map((f) => [f.sessionId, f.stage]), [['s2', 'stop']], '失败明细带会话与阶段');
    eq(calls.clearLocal + calls.bumpEpoch, 0, '部分失败时本地映射/令牌/日志保持不动');
  }
  {
    const { deps, calls } = makeDeps({ items: [session('s1', path.join(stateDir, 'qq-chat', 'a'))], archiveFail: ['s1'] });
    const r = await runWorkspaceReset(deps);
    eq([r.ok, r.code], [false, 'partial_failure'], '归档失败 → 部分失败');
    eq([r.archivedCount, r.stoppedCount], [0, 1], '归档没成功就不计数（不再「试过就算」）');
    eq(r.failures.map((f) => f.stage), ['archive'], '归档失败被单独记录');
    eq(calls.clearLocal + calls.bumpEpoch, 0, '归档失败本地不推进');
  }
  {
    const { deps, calls } = makeDeps({
      items: [
        session('s1', path.join(stateDir, 'qq-chat', 'a')),
        session('s2', path.join(stateDir, 'qq-chat', 'b')),
        session('sub1', path.join(stateDir, 'qq-chat', 'c'), { origin: 'subagent' }),
        session('sub2', path.join(stateDir, 'qq-chat', 'd'), { parentSessionId: 's1' }),
        session('foreign', 'C:\\Users\\someone\\else')
      ]
    });
    const r = await runWorkspaceReset(deps);
    eq([r.ok, r.archivedCount, r.stoppedCount, r.candidates], [true, 2, 2, 2], '全部成功 → 计数准确');
    eq(calls.archive, ['s1', 's2'], '子代理/外部 cwd 一律不归档');
    eq([calls.clearLocal, calls.bumpEpoch], [1, 1], '只有全部成功才清本地并推进代际');
  }
  {
    const { deps } = makeDeps({ items: [{ cwd: path.join(stateDir, 'x') }] });
    const r = await runWorkspaceReset(deps);
    eq([r.ok, r.code], [false, 'partial_failure'], '缺 sessionId 也算失败（不能静默跳过）');
  }

  // 在非 Windows 主机上也按 Windows 的盘符、大小写和分隔符规则验证。
  const windows = { pathApi: path.win32, platform: 'win32' };
  const root = path.win32.normalize('E:/qq-bridge/state');
  ok(isWorkspaceStatePath('e:/QQ-BRIDGE/State/qq-chat/a', root, windows), 'R01 Windows 混合大小写和正斜杠');
  ok(!isWorkspaceStatePath('D:/qq-bridge/state/chat', root, windows), 'R02 其他盘符排除在外');

  // 只在 VM 中调用实际请求处理器。listen 是空实现，DSH 与所有状态文件由夹具隔离。
  const http = { createServer: handle => ({ handle, listen() {}, on() {}, address: () => null }) };
  const h = await bridgeHarness({
    globals: { http },
    savedState: { sessions: { 'group:456': 'existing' }, workspaceEpoch: 7 },
    files: { 'state/social-v2.json': { conversations: {} } }
  });
  try {
    const { handle } = h.startConsoleServer();
    const dir = path.join(h.temp, 'state');
    const valid = path.join(dir, 'qq-chat', 'a');
    const reset = async items => {
      h.api.sessions.list = async () => ({ result: { ok: true, value: { items } } });
      const stopped = h.calls.cancelled.length;
      const archived = h.calls.archived.length;
      const req = {
        method: 'POST', url: '/api/workspace/reset',
        headers: { host: '127.0.0.1:0', 'content-type': 'application/json', 'x-console-token': h.cfg.consoleToken }
      };
      let status, body;
      await handle(req, {
        writeHead(code) { status = code; },
        end(data) { body = JSON.parse(data); }
      });
      return { status, body, stop: h.calls.cancelled.slice(stopped), archive: h.calls.archived.slice(archived) };
    };

    const before = fs.readFileSync(path.join(dir, 'social-v2.json'), 'utf8');
    const partial = await reset([session('first', valid), { cwd: valid }]);
    eq([partial.status, partial.stop, partial.archive], [500, ['first'], ['first']], '入口部分失败保留已完成的归档');
    eq([h.state.workspaceEpoch, h.state.sessions['group:456']], [7, 'existing'], '入口部分失败保留本地代际和会话映射');
    const backup = fs.readdirSync(dir).find(name => name.startsWith('social-v2.json.bak-'));
    ok(backup && fs.readFileSync(path.join(dir, backup), 'utf8') === before, '入口已备份清理前的状态');

    const mixed = process.platform === 'win32' ? valid.toUpperCase().replaceAll('\\', '/') : valid;
    const cases = [
      ['R01 入口识别工作区内的会话', [session('mixed', mixed)], 'mixed'],
      ['R02 入口按规范化后的严格子目录筛选', [
        session('outside', dir + path.sep + '..' + path.sep + 'other'),
        session('sibling', dir + '-other' + path.sep + 'chat'),
        session('root', dir + path.sep),
        session('inside', valid + path.sep + '..' + path.sep + 'b')
      ], 'inside'],
      ['R03 入口跳过缺失或异常 cwd 后继续处理', [
        { sessionId: 'missing' }, session('null', null), session('blank', ' '),
        session('malformed', [valid]), session('last', valid)
      ], 'last']
    ];
    for (const [label, items, expected] of cases) {
      const { status, body, stop, archive } = await reset(items);
      eq([status, body.ok, body.stoppedCount, body.archivedCount, stop, archive],
        [200, true, 1, 1, [expected], [expected]], label);
    }
    eq([h.state.workspaceEpoch, h.state.sessions], [10, {}], '成功重置每次只推进一次代际并清除映射');
  } finally {
    await h.close();
  }
}

// ═══ B. 3100 安全重启：本次 attempt 归因 + 下发失败 ═══════════════════════
console.log('## B 安全重启归因');
{
  const restartSource = fs.readFileSync(path.join(ROOT, 'src', 'console', 'restart.js'), 'utf8');
  const restartAttemptMatches = loadFrom(consoleSource, 'restartAttemptMatches');
  const a1 = makeRestartAttempt(1700000000000, () => 0.123456);
  const a2 = makeRestartAttempt(1700000000001, () => 0.987654);
  ok(/^[a-z0-9-]{1,40}$/.test(a1), 'attempt 形态合法', a1);
  ok(a1 !== a2, '不同时刻/随机数 → 不同 attempt', a1 + ' / ' + a2);

  ok(restartAttemptMatches('', 'a-old') === true, '没有 expected（旧客户端/没触发）时按旧行为放行');
  ok(restartAttemptMatches('a-new', 'a-old') === false, '旧报告不能匹配本次 attempt');
  ok(restartAttemptMatches('a-new', null) === false, '本次报告还没写出来时不算结束');
  ok(restartAttemptMatches('a-new', 'a-new') === true, '本次报告到了才结束轮询');

  const now = 1700000000000;
  eq(restartLaunchView({ attempt: 'a-1', ok: false, error: 'schtasks 拒绝', at: now }, now), { attempt: 'a-1', ok: false, error: 'schtasks 拒绝', at: now }, '下发失败可见');
  eq(restartLaunchView({ attempt: 'a-1', ok: true, at: now }, now).ok, true, '下发成功不误报');
  ok(restartLaunchView({ attempt: 'a-1', ok: false, at: now - 60 * 60 * 1000 }, now) === null, '超龄下发结果不算（防上一轮串味）');
  ok(restartLaunchView(null, now) === null, '没有下发记录 → null');
  ok(restartLaunchView({ at: 'x' }, now) === null, '坏字段 → null');

  ok(/apiRead\('\/api\/services\/restart-all\/status', \{ timeoutMs: 5000 \}\)/.test(consoleSource), '状态轮询走有界超时');
  ok(/launch\.ok === false/.test(consoleSource), '页面识别「下发失败」');
  ok(/attempt: \(report && typeof report\.attempt === 'string'\)/.test(restartSource), '状态接口回传本次 attempt');
  ok(/restartLaunchView\(readJsonBoundedFile\(RESTART_LAUNCH_FILE/.test(restartSource), '状态接口回传下发结果');
  const request = new Function('fetch', 'localStorage', 'readConsoleToken', 'return (' + extractFunction(consoleSource, 'api') + ')')(
    async () => Response.json({ ok: false, code: 'partial_failure', stoppedCount: 2, archivedCount: 1, error: '归档失败' }, { status: 502 }),
    { getItem() {} },
    () => ''
  );
  const partial = await request('/api/workspace/reset', 'POST', {});
  eq([partial.ok, partial.code, partial.stoppedCount, partial.archivedCount], [false, 'partial_failure', 2, 1], '错误响应保留部分归档计数');

  const field = { style: {} };
  const timers = [];
  let click;
  const htmlStart = consoleSource.indexOf('const RESTART_ALL_PHASE');
  const htmlEnd = consoleSource.indexOf("document.getElementById('clearWsBtn').addEventListener", htmlStart);
  vm.runInNewContext(consoleSource.slice(htmlStart, htmlEnd), {
    document: { getElementById: () => ({ style: field.style, addEventListener: (_, fn) => { click = fn; }, set textContent(text) { field.text = text; } }) },
    confirm: () => true,
    api: async () => { throw new Error('连接已中断'); },
    apiRead: async () => ({ running: false, report: { startedAt: '2000-01-01T00:00:00.000Z', phase: 'done', result: 'ok' } }),
    refresh: () => { throw new Error('旧报告不应结束轮询'); },
    setTimeout: (fn) => { timers.push(fn); }
  });
  await click();
  await timers.shift()();
  ok(timers.length === 1 && /等待本次重启报告/.test(field.text), '下发回执丢失时继续等本轮报告，忽略历史成功');
}

// ═══ C. 7799 控制台：三态健康 + fresh=1（从页面源码取真实函数）═══════════
// 直接 import 页面自己导出的纯逻辑：测的是线上同一份实现。
// console-ui.mjs 只有直接运行才 listen / 起预热定时器，import 是安静的。
const ui = await import('../scripts/console-ui.mjs');
console.log('## C 7799 控制台（console-ui.mjs 真函数）');
{
  const health = ui.computeServiceHealth;
  const pick = ui.pickRestartAttempt;
  const page = String(ui.PAGE_HTML || '');
  ok(typeof health === 'function' && typeof pick === 'function', '纯逻辑可 import（import 不监听端口）');
  const healthy = { bridge: { reachable: true, dshReady: true, snowluma: { connected: true, accountOnline: true } } };
  eq(health({ ...healthy, selfcheck: [{ id: 'dsh', ok: false }] }).overall, 'bad', '关键自检已失败时总览同步显示异常');
  eq(health(healthy).overall, 'ok', '桥接/DSH/SnowLuma/账号四项齐全 → 全部正常');
  eq(health({ bridge: { reachable: true, dshReady: false, snowluma: { connected: true, accountOnline: true } } }).keys.dsh, 'bad', 'DSH 未就绪 → 异常');
  eq(health({ bridge: { reachable: true, dshReady: true, snowluma: { connected: true, accountOnline: false } } }).keys.account, 'bad', '账号离线 → 异常（不是只看连接）');
  eq(health({ bridge: { reachable: true } }).overall, 'unknown', '旧桥接缺 dshReady/账号字段 → 未知');
  ok(health({ bridge: { reachable: true } }).text !== '全部正常', '未知绝不能被写成「全部正常」');
  eq(health({ bridge: { reachable: true }, ports: [{ port: 3000, open: true }, { port: 5099, open: true }], procs: { qq: 2 } }).overall, 'unknown', 'TCP 端口全开也不等于正常');
  eq(health({ bridge: { reachable: true, dshReady: true, snowluma: { connected: true, accountOnline: true } }, ports: [{ port: 8188, open: false }, { port: 15080, open: false }, { port: 3010, open: false }] }).overall, 'ok', 'ComfyUI/TTS/备用号停机不算故障');
  eq(pick({ pendingAttempt: 'a-2', reportAttempt: 'a-1' }), '', '本次报告未出 → 不显示上一轮');
  eq(pick({ pendingAttempt: '', reportAttempt: 'a-1' }), 'a-1', '没发起过 → 显示历史报告');
  eq(pick({ pendingAttempt: 'a-2', reportAttempt: 'a-2' }), 'a-2', '本次报告到了才显示');
  ok(page.includes('manualRefresh') && page.includes("?fresh=1"), '手动刷新（立即刷新/重试/R）走 fresh=1');
  ok(page.includes("$('#btnRefresh').onclick = () => { void manualRefresh(); }"), '立即刷新 = 手动真采');
  ok(page.includes("$('#btnRetry').onclick = () => { void manualRefresh(); }"), '立即重试 = 手动真采');
  ok(page.includes('已暂停自动刷新（手动刷新 / 重试 / R 仍然可用）'), '暂停只停自动轮询，手动照常');
  ok(page.includes('refreshTimer = null; scheduleRefresh();'), '暂停不会留下双重定时器');
  const uiSource = fs.readFileSync(path.join(ROOT, 'scripts', 'console-ui.mjs'), 'utf8');
  ok(uiSource.includes('function collectStateShared(') && uiSource.includes('if (stateInFlight) { warmLog('), '服务端单采单飞：并发请求与预热不重复真采');
}

// ═══ D. 语音自动补发：持久化 / 中断恢复 / 去重 ═══════════════════════════
console.log('## D 语音自动补发');
{
  const memoryStore = () => {
    let rows = [];
    let failOn = null;
    return {
      rows: () => rows.map((r) => ({ ...r })),
      failWhen: (pred) => { failOn = pred; },
      read: () => rows.map((r) => ({ ...r })),
      write(next) {
        if (failOn && failOn(next)) return false;
        rows = next.map((r) => ({ ...r }));
        return true;
      }
    };
  };
  const waitIdle = async (q, ms = 3000) => {
    const t0 = Date.now();
    while ((q.isBusy() || q.size()) && Date.now() - t0 < ms) await sleep(5);
  };

  {
    // 正常路径：串行 + 落盘终态
    const store = memoryStore();
    const sent = [];
    let active = 0; let peak = 0;
    const q = createVoiceOutbox({
      synthesize: async (text) => { active += 1; peak = Math.max(peak, active); await sleep(10); active -= 1; return { path: text + '.wav' }; },
      send: async (_key, file) => { sent.push(file); return { message_id: 1 }; },
      store
    });
    q.enqueue('group:1', [{ text: 'a' }, { text: 'b' }]);
    await waitIdle(q);
    eq(sent, ['a.wav', 'b.wav'], '串行发完两条');
    eq(peak, 1, '并发仍恒为 1');
    eq(store.rows().map((r) => r.status), ['sent', 'sent'], '终态落盘');
    ok(store.rows().every((r) => !('text' in r)), '已完成的语音正文不持久化');
  }
  {
    // 中断在合成阶段：重启后补发（还没发出去，重复风险为零）
    const store = memoryStore();
    let release;
    const q1 = createVoiceOutbox({
      synthesize: () => new Promise((resolve) => { release = () => resolve({ path: 'made.wav' }); }),
      send: async () => ({ message_id: 1 }),
      store
    });
    q1.enqueue('group:1', [{ text: '半路' }]);
    await sleep(30);
    eq(store.rows().map((r) => r.status), ['synthesizing'], '合成中状态已落盘');
    // 模拟进程被杀：不再用 q1，恢复发生在新实例上
    const resumed = [];
    const q2 = createVoiceOutbox({
      synthesize: async (text) => ({ path: text + '.wav' }),
      send: async (_key, file) => { resumed.push(file); return { message_id: 2 }; },
      store
    });
    const plan = q2.restore(store.read(), { canResume: () => true });
    await waitIdle(q2);
    eq(plan.resume, 1, '合成中断的任务被恢复');
    eq(resumed, ['半路.wav'], '恢复后真的补发了');
    release && release();
  }
  {
    // 中断在发送阶段：sending 说明已经进了 OneBot 调用，回执未知 → 未确认终态、去重不重发
    const store = memoryStore();
    let sends = 0;
    const q = createVoiceOutbox({ synthesize: async () => ({ path: 'x.wav' }), send: async () => { sends += 1; return {}; }, store });
    const rows = [{ id: 'v-1', key: 'group:1', text: '已发但没回执', status: 'sending', at: Date.now() }];
    const plan = q.restore(rows, { canResume: () => true });
    await waitIdle(q);
    eq([plan.resume, plan.dedupe], [0, 1], 'sending 只去重、不补发');
    eq(sends, 0, '发送中的旧记录绝不重发');
    eq(store.rows()[0].status, 'unconfirmed', '发送中归为未确认终态');
    ok(!('text' in store.rows()[0]), '未确认终态不留正文');
    const again = q.restore(store.read(), { canResume: () => true });
    eq([again.resume, again.skipped, q.size()], [0, 1, 0], 'restore 按 id 幂等，重复恢复不重复入队');
  }
  {
    // 已发 / 回执未知：重启后都不补发
    const store = memoryStore();
    let sends = 0;
    const q = createVoiceOutbox({ synthesize: async () => ({ path: 'x.wav' }), send: async () => { sends += 1; return { message_id: 1 }; }, store });
    const now = Date.now();
    const plan = q.restore([
      { id: 'v-1', key: 'group:1', text: 'a', status: 'sent', at: now },
      { id: 'v-2', key: 'group:1', text: 'b', status: 'unconfirmed', at: now }
    ], { canResume: () => true });
    await waitIdle(q);
    eq([plan.resume, plan.dedupe, sends], [0, 2, 0], '已发/回执未知重启后去重不补发');
  }
  {
    // 发送前持久化失败 → 绝不发送
    const store = memoryStore();
    let sends = 0;
    store.failWhen((rows) => rows.some((r) => r.status === 'sending'));
    const q = createVoiceOutbox({ synthesize: async () => ({ path: 'x.wav' }), send: async () => { sends += 1; return { message_id: 1 }; }, store });
    q.enqueue('group:1', [{ text: '写不进去就别发' }]);
    await waitIdle(q);
    eq(sends, 0, 'sending 落盘失败就不调用发送');
    eq(q.stats.failed, 1, '计一次失败');
    ok(/持久化失败/.test(q.stats.lastError), '失败原因写清是持久化', q.stats.lastError);
  }
  {
    // 【2026-12-09 修复】合成期间 clear()：合成完成后这条已经不属于任何一代，
    // 既不该发送，也不该在落盘里凭空消失（旧实现会照发，且记录已被 clear 掉）。
    const store = memoryStore();
    let sends = 0;
    let release = null;
    const q = createVoiceOutbox({
      synthesize: () => new Promise((resolve) => { release = () => resolve({ path: 'half.wav' }); }),
      send: async () => { sends += 1; return { message_id: 1 }; },
      store
    });
    q.enqueue('group:1', [{ text: '清空时还在合成' }]);
    await sleep(30);
    eq(store.rows().map((r) => r.status), ['synthesizing'], '合成中先落盘');
    q.clear('工作区已清空');
    release();
    await waitIdle(q);
    eq(sends, 0, 'clear 之后合成完成也绝不发送（本次修复的缺陷）');
    eq(store.rows().length, 0, '落盘里不会留下这条（没有「发了却查不到」）');
    eq(q.stats.skipped, 1, '记一次跳过而不是已发送');
    eq(q.stats.done, 0, '不计入已发送');
  }
  {
    // 发送点复核：账号/会话在最后这一刻变了就不发（beforeSend 就贴在 send 前面）
    const store = memoryStore();
    let sends = 0;
    let calls = 0;
    const q = createVoiceOutbox({
      synthesize: async () => ({ path: 'x.wav' }),
      send: async () => { sends += 1; return {}; },
      store,
      beforeSend: () => { calls += 1; return false; }
    });
    q.enqueue('group:1', [{ text: '授权失效' }]);
    await waitIdle(q);
    eq([calls, sends], [1, 0], '发送前复核被调用且不通过就不发送');
    eq(q.stats.skipped, 1, '计跳过而不是失败');
    eq(store.rows()[0].status, 'dropped', '记录标成 dropped 终态');
  }
  {
    // 跨代 / 换号 / 换会话：只在持久化绑定都对上时才补发
    const plan = planVoiceRecovery([
      { id: 'v-1', key: 'group:1', text: 'a', status: 'queued', workspaceEpoch: 1, account: '10001', binding: 's1|p1' },
      { id: 'v-2', key: 'group:2', text: 'b', status: 'queued', workspaceEpoch: 2, account: '99999', binding: 's2|p2' },
      { id: 'v-3', key: 'group:3', text: 'c', status: 'queued', workspaceEpoch: 2, account: '10001', binding: 's3|p3' },
      { id: 'v-4', key: 'group:4', text: 'd', status: 'queued', workspaceEpoch: 2, account: '10001', binding: 'stale|p4' }
    ], { account: '10001', canResume: (job) => Number(job.workspaceEpoch) === 2 && job.binding === 's3|p3' });
    eq(plan.resume.map((j) => j.id), ['v-3'], '跨代/换号/换绑定都不补发');
    eq(plan.dropped.map((j) => j.id).sort(), ['v-1', 'v-2', 'v-4'], '丢弃明细完整');
  }
  {
    // 授权判定是顶层纯函数：账号 / 持久化代际 / 会话绑定 / 当前模式四项
    const job = { key: 'group:1', account: '10001', workspaceEpoch: 3, binding: 's1|p1' };
    const ctx = { account: '10001', workspaceEpoch: 3, binding: 's1|p1' };
    ok(voiceJobAuthorized(job, ctx).ok === true, '三项一致 → 允许');
    eq(voiceJobAuthorized(job, { ...ctx, account: '10002' }).reason, '机器人账号已变化', '换号 → 拒绝');
    eq(voiceJobAuthorized(job, { ...ctx, workspaceEpoch: 4 }).reason, '工作区已重置', '持久化代际变了 → 拒绝');
    eq(voiceJobAuthorized(job, { ...ctx, binding: 's2|p2' }).reason, '会话绑定已变化', '会话重建 → 拒绝');
    eq(voiceJobAuthorized(job, { ...ctx, allowSend: () => false }).reason, '当前模式不允许发送', '当前模式不允许 → 拒绝');
    ok(voiceJobAuthorized({ key: 'group:1' }, { workspaceEpoch: 7 }).ok === true, '没有持久化代际的旧任务不被进程内计数误杀');
  }
  {
    // 工作区清空：队列作废 + 落盘清空（旧任务不能跨代发）
    const store = memoryStore();
    const q = createVoiceOutbox({ synthesize: async () => ({ path: 'x' }), send: async () => ({}), store });
    q.enqueue('group:1', [{ text: 'a' }, { text: 'b' }]);
    await waitIdle(q);
    q.enqueue('group:1', [{ text: 'c' }]);
    const dropped = q.clear('工作区已清空');
    ok(dropped >= 0, 'clear 可调用', String(dropped));
    eq(q.size(), 0, '清空后待发队列为空');
    eq(store.rows().length, 0, '清空后落盘记录一起作废');
  }
  {
    // 桥接侧落盘实现：原子替换 + 有界读 + 坏文件不抛
    const file = path.join(TMP_ROOT, 'voice-outbox.json');
    const store = createVoiceOutboxStore({ file, fs, maxBytes: 64 * 1024 });
    eq(store.read(), [], '文件不存在 → 空数组');
    ok(store.write([{ id: 'v-1', key: 'group:1', text: 'a', status: 'queued' }]) === true, '写入成功');
    eq(store.read().map((r) => r.id), ['v-1'], '读回同一条');
    ok(!fs.existsSync(file + '.tmp'), '临时文件已 rename 掉（原子替换）');
    fs.writeFileSync(file, 'not json', 'utf8');
    eq(store.read(), [], '坏 JSON 当读不到，不抛错');
  }
  {
    // 桥接接线：发送点复核接到 send 的第三参上，恢复也只认持久化绑定
    ok(/send: \(key, filePath, job\) => sendVoiceDirectV2/.test(bridgeSource)
      && /onebotPostMessage\(kind, id, message, 60000, \(\) => \{\s*assertAllowed\(\);\s*beforePosting\?\.\(\);/.test(bridgeSource)
      && /messageTransport\.postOneBot\(kind, id, segments, \{ timeoutMs, info, beforeSubmit \}\)/.test(bridgeSource), '发送前在实际 OneBot 调用点复核');
    ok(bridgeSource.includes('beforeSend: (job) => voiceJobStillAllowed(job)'), '队列发送前复核已接线');
    ok(bridgeSource.includes('binding: sessionBindingOf(key)'), '入队写入持久化会话绑定');
    ok(/state\.workspaceEpoch = workspaceEpochValue\(\) \+ 1/.test(bridgeSource), '清空工作区推进持久化代际');
    ok(!/epoch: sessionEpoch/.test(bridgeSource), '进程内 epoch 不再作为语音身份');
  }
}

try { fs.rmSync(TMP_ROOT, { recursive: true, force: true }); } catch {}
console.log(bad === 0 ? '\n全部通过' : '\n' + bad + ' 项失败');
if (bad > 0) process.exit(1);
