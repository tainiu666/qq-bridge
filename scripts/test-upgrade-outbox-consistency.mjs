import test from 'node:test';
import assert from 'node:assert/strict';
import { createVoiceOutbox } from '../src/voice-outbox.js';
const tick = () => new Promise(r => setImmediate(r));
const idle = async ob => { const until = Date.now() + 5000; while (ob.isBusy()) { assert.ok(Date.now() < until); await tick(); } };
function mk(over = {}) {
  const writes = [], sent = []; let d = 0, ov = 0, live = 0, mx = 0;
  const store = { write(rs) { d++; if (d > 1) ov++; writes.push(rs.map(r => ({ ...r }))); d--; return true; } };
  const ob = createVoiceOutbox({ store, synthesize: async t => ({ path: 'p' + t }),
    send: async (k, f, j) => { live++; mx = Math.max(mx, live); sent.push(j.id); await tick(); live--; return { sendStatus: 'sent', messageId: 1 }; }, ...over });
  return { ob, writes, sent, st: () => ({ ov, mx }) };
}
test('未知回执不重发', async () => {
  const h = mk({ send: async (k, f, j) => { h.sent.push(j.id); return { sendStatus: 'unconfirmed' }; } });
  h.ob.enqueue('p:1', ['hi']); await idle(h.ob);
  assert.equal(h.ob.records()[0].status, 'unconfirmed');
  const h2 = mk(); h2.ob.restore(h.writes.at(-1), { canResume: () => true }); await idle(h2.ob);
  assert.deepEqual(h2.sent, []);
  h2.ob.restore([{ id: 'c', key: 'p:1', status: 'sending', text: 'x', at: 1 }]);
  assert.equal(h2.ob.records().find(r => r.id === 'c').status, 'unconfirmed');
});
test('队列失败恢复', async () => {
  let n = 0;
  const h = mk({ makeId: () => 'j' + ++n, send: async (k, f, j) => { h.sent.push(j.id); if (j.id === 'j1') throw Error('x'); return { sendStatus: 'sent', messageId: 1 }; } });
  h.ob.enqueue('p:1', ['a', 'b']); await idle(h.ob);
  assert.deepEqual(h.sent, ['j1', 'j2']);
  assert.equal(h.ob.records().find(r => r.id === 'j1').status, 'failed');
  const h2 = mk();
  const r = h2.ob.restore([
    { id: 'q', key: 'p:1', status: 'queued', text: 'a', at: 1 },
    { id: 's', key: 'p:1', status: 'synthesizing', text: 'b', at: 1 },
    { id: 'f', key: 'p:1', status: 'failed', at: 1 },
    { id: 'u', key: 'p:1', status: 'sending', at: 1 },
  ], { canResume: () => true });
  await idle(h2.ob);
  assert.deepEqual(h2.sent, ['q', 's']); assert.equal(r.resume, 2);
  const h3 = mk({ store: { write: () => false } });
  h3.ob.enqueue('p:1', ['x']); await idle(h3.ob);
  assert.deepEqual(h3.sent, []); assert.equal(h3.ob.records()[0].status, 'failed');
});
test('唯一写入者', async () => {
  let n = 0; const h = mk({ makeId: () => 'k' + ++n });
  h.ob.enqueue('p:1', ['a']); h.ob.enqueue('p:1', ['b']); h.ob.enqueue('g:2', ['c']);
  await idle(h.ob);
  assert.equal(h.st().mx, 1); assert.equal(h.st().ov, 0);
  assert.deepEqual([...h.sent].sort(), ['k1', 'k2', 'k3']);
  const rk = { queued: 0, synthesizing: 1, sending: 2, sent: 3 }, seen = new Map();
  for (const s of h.writes) for (const r of s) { if (seen.has(r.id)) assert.ok(rk[r.status] >= seen.get(r.id)); seen.set(r.id, rk[r.status]); }
  for (const r of h.writes.at(-1)) assert.equal('text' in r, false);
  const h2 = mk();
  h2.ob.restore(h.writes.at(-1), { canResume: () => true });
  assert.equal(h2.ob.restore(h.writes.at(-1), { canResume: () => true }).resume, 0);
  await idle(h2.ob); assert.deepEqual(h2.sent, []);
});
