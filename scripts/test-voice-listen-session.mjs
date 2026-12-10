import assert from 'node:assert/strict';
import http from 'node:http';
import { bridgeHarness } from './audit-bridge-harness.mjs';

const h = await bridgeHarness({
  config: { allow: { groups: ['456'] } },
  globals: {
    listenRecord: async (_root, data, opts) => ({
      ok: true,
      text: `${data.file}:${opts.messageId}`,
      lang: 'zh',
      emotion: '',
    }),
  },
});

function call(port, body, token) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, path: '/api/voice/listen', method: 'POST',
      headers: { 'content-type': 'application/json', 'x-agent-token': token, 'x-console-token': 'fixture-console-token' },
    }, (res) => {
      let raw = '';
      res.on('data', (chunk) => { raw += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(raw) }));
    });
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
}

try {
  h.setMode('reserved2');
  const key = 'group:456';
  const state = h.getSocialV2State(key);
  h.appendSocialV2Message(key, '群友', '[语音]', '[语音]', false, false, '9001', [
    { kind: 'audio', file: 'fixture-record.amr' },
  ], '789');
  const conversation = h.getSocialV2State(key);
  const message = conversation.unread.pop();
  conversation.unread = [];
  conversation.pendingCatchup = [];
  conversation.pendingCatchup.push(message);
  const server = h.startConsoleServer();
  if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
  const port = server.address().port;
  const bySeq = await call(port, { key, messageId: '1' }, state.agentToken);
  assert.equal(bySeq.status, 200, JSON.stringify(bySeq.json));
  assert.match(bySeq.json.text, /group:456.*9001/);
  assert.equal(h.calls.http.at(-1).body.message_id, 9001);
  const explicitSeq = await call(port, { key, seq: 1 }, state.agentToken);
  assert.equal(explicitSeq.status, 200, JSON.stringify(explicitSeq.json));
  assert.equal(h.calls.http.at(-1).body.message_id, 9001);
  const ambiguous = await call(port, { key, seq: 1, messageId: '9001' }, state.agentToken);
  assert.equal(ambiguous.status, 400);
  let unknown;
  for (let i = 0; i < 3; i += 1) {
    unknown = await call(port, { key, messageId: '9002' }, state.agentToken);
    assert.equal(unknown.status, 403);
  }
  const validAgain = await call(port, { key, seq: 1 }, state.agentToken);
  assert.equal(validAgain.status, 200, 'invalid references must not consume the per-minute quota');
  for (let i = 0; i < 2; i += 1) assert.equal((await call(port, { key, seq: 1 }, state.agentToken)).status, 200);
  const limited = await call(port, { key, seq: 1 }, state.agentToken);
  assert.equal(limited.status, 429);
  await new Promise((resolve) => server.close(resolve));
  console.log('PASS voice seq resolves to message id');
} finally {
  await h.close();
}
