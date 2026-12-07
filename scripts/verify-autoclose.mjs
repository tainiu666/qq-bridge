// 自动收尾（收尾归桥接）回归：闸门只排队，桥接自己等安静窗口完成收尾。
// 2026-11-14：旧实现让模型自己排 qq_wait_for_messages 凑窗口，每轮收尾多一次唤醒。
import assert from 'node:assert/strict';
import http from 'node:http';
import { bridgeHarness } from './audit-bridge-harness.mjs';

const KEY = 'group:456';
let failures = 0;
let tests = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function withBridge(run, wake = {}) {
  const h = await bridgeHarness({ config: { socialV2: {
    wait: { minMs: 100, maxMs: 2000, minQuietAfterNewMs: 0 },
    wake: { preSleepWaitEnabled: true, preSleepWaitMs: 600, ...wake },
    proactive: { enabled: false },
    sticker: { enabled: false }
  } } });
  h.setMode('reserved2');
  const st = h.getSocialV2State(KEY);
  const server = h.startConsoleServer();
  if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
  const request = (route, body) => new Promise((resolve, reject) => {
    const headers = { 'x-console-token': 'fixture-console-token' };
    if (st.agentToken) headers['x-agent-token'] = st.agentToken;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const req = http.request({ hostname: '127.0.0.1', port: server.address().port,
      path: '/api/socialV2/' + route, method: body === undefined ? 'GET' : 'POST', headers,
    }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { data += c; });
      res.on('end', () => { try { resolve({ status: res.statusCode, data: JSON.parse(data) }); } catch (e) { reject(e); } });
    });
    req.on('error', reject);
    req.end(body === undefined ? undefined : JSON.stringify({ key: KEY, ...body }));
  });
  const append = (text) => h.appendSocialV2Message(KEY, 'fixture-person', text, text, false, false, 'msg-' + Date.now() + Math.random(), [], '789');
  try { await run({ h, st, request, append }); }
  finally { await new Promise((r) => server.close(r)); await h.close(); }
}

async function test(name, run, wake) {
  tests++;
  try { await run(); console.log('PASS ' + name); }
  catch (error) { failures++; console.error('FAIL ' + name + ' — ' + (error?.stack ?? error)); }
}

await test('mark_read 被闸门拦下时不报错，而是排队并直接返回成功', async () => {
  await withBridge(async ({ h, st, request, append }) => {
    append('刚有人说话');
    const r = await request('mark-read', {});
    assert.equal(r.status, 200, '必须是 200，否则 MCP 层 res.ok 判断会把它变成失败');
    assert.equal(r.data.ok, true);
    assert.equal(r.data.queued, true, '应返回 queued=true');
    assert.equal(r.data.autoClose, true);
    assert.match(String(r.data.message), /不用等/, '文案要明说不用自己等');
    const p = h.getSocialV2State(KEY).autoClosePending;
    assert.ok(p, '排队态必须写进状态');
    assert.equal(p.kind, 'markRead');
  });
});

await test('安静窗口没满时绝不提前收尾', async () => {
  await withBridge(async ({ h, request, append }) => {
    append('刚有人说话');
    await request('mark-read', {});
    h.socialLoopTick();
    assert.ok(h.getSocialV2State(KEY).autoClosePending, '窗口未满不得收尾');
  });
});

await test('安静满窗口后 tick 自己完成收尾：清排队 + 推水位 + 退活跃', async () => {
  await withBridge(async ({ h, st, request, append }) => {
    append('刚有人说话');
    const seq = h.getSocialV2State(KEY).lastUnreadSeq;
    // 模拟「这条已经展示给她看过了」（autoAckDisplayedV2 只推进真正展示过的水位）
    h.getSocialV2State(KEY).modelSeenSeqs = new Set([seq]);
    await request('mark-read', {});
    assert.ok(st.autoClosePending);
    await sleep(800);
    h.socialLoopTick();
    assert.equal(st.autoClosePending, undefined, '收尾后排队态必须清掉');
    assert.ok(Number(st.lastReadThroughSeq) >= Number(seq), '水位要推到看过的最新一条：' + st.lastReadThroughSeq + ' vs ' + seq);
  });
});

await test('set_wake_config 走同一条队列，到点自动落配置进睡眠', async () => {
  await withBridge(async ({ h, st, request, append }) => {
    append('刚有人说话');
    // 必须与当前生效值不同，否则会走「幂等短路」直接成功、根本不进闸门
    const r = await request('wake-config', { config: { mode: 'diving', infinite: false, sleepMs: 3600000 } });
    assert.equal(r.status, 200, 'status=' + r.status + ' body=' + JSON.stringify(r.data));
    assert.equal(r.data.queued, true, 'body=' + JSON.stringify(r.data));
    const p = h.getSocialV2State(KEY).autoClosePending;
    assert.equal(p.kind, 'wakeConfig');
    assert.equal(p.wakeConfig.mode, 'diving', '排队时要记住她想设的配置');
    await sleep(800);
    h.socialLoopTick();
    assert.equal(st.autoClosePending, undefined);
    assert.equal(st.wakeConfig.mode, 'diving', '自动收尾必须真的把配置落下去');
    assert.equal(st.wakeConfig.confirmedBy, 'auto_close');
  });
});

await test('preSleepWaitEnabled=false 时不排队，直接放行（老开关仍然有效）', async () => {
  await withBridge(async ({ h, request, append }) => {
    append('刚有人说话');
    const r = await request('mark-read', {});
    assert.notEqual(r.data.queued, true, '关了闸门就不该排队');
    assert.equal(r.data.ok, true);
  }, { preSleepWaitEnabled: false });
});

console.log('\n' + (failures ? 'FAILED' : 'ALL PASS') + '  tests=' + tests + ' failures=' + failures);
if (failures) process.exit(1);