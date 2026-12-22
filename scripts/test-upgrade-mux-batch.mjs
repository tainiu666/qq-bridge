import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

const sockets = [];
class TestSocket extends EventTarget {
  frames = [];
  constructor() {
    super();
    sockets.push(this);
  }
  send(data) { this.frames.push(JSON.parse(data)); }
  close() { this.dispatchEvent(new Event('close')); }
  open() { this.dispatchEvent(new Event('open')); }
  get follows() {
    return this.frames.filter(f => f.endpoint === 'session/follow')
      .map(f => f.payload.args.request.address.sessionId);
  }
}
globalThis.WebSocket = TestSocket;
const { NodeApiClient, FOLLOW_OPEN_BATCH_SIZE: size, FOLLOW_OPEN_BATCH_DELAY_MS: interval } =
  await import('../src/dsh-client.js');
const client = new NodeApiClient('http://127.0.0.1:3080', undefined, {});
client.ensureAuth = async () => { client.cookie = 'fixture'; };

async function connect() {
  const stream = client.events.mux({}, undefined, () => {});
  const done = stream[Symbol.asyncIterator]().next();
  await new Promise(resolve => setImmediate(resolve));
  const socket = sockets.shift();
  assert.ok(socket);
  socket.open();
  return {
    stream, socket,
    async disconnect() {
      socket.close();
      assert.equal((await done).done, true);
    }
  };
}
async function waitForCount(socket, count) {
  const until = performance.now() + 5000;
  while (socket.follows.length < count) {
    assert.ok(performance.now() < until, 'replay took too long');
    await delay(interval);
  }
  assert.equal(socket.follows.length, count);
  assert.equal(new Set(socket.follows).size, count);
}

const first = await connect();
first.stream.follow('seed');
await first.disconnect();
const ids = Array.from({ length: size * 3 + 1 }, (_, i) => 'b' + i);
for (const id of ids) first.stream.follow(id);

const replay = await connect();
assert.equal(replay.socket.follows.length, size);
assert.ok(replay.socket.frames.some(f => f.endpoint === '$events'));
// Explicit follow must not wait for the final batch or be replayed twice.
replay.stream.follow(ids.at(-1));
assert.equal(replay.socket.follows.at(-1), ids.at(-1));
await waitForCount(replay.socket, ids.length + 1);
await replay.disconnect();
replay.stream.forget(ids[0]);

const interrupted = await connect();
assert.equal(interrupted.socket.follows.length, size);
await interrupted.disconnect();
await delay(interval * 4);
assert.equal(interrupted.socket.follows.length, size);

const resumed = await connect();
resumed.stream.forget(ids[size * 2]);
await waitForCount(resumed.socket, ids.length - 1);
await delay(interval * 2);
assert.deepEqual(resumed.socket.follows, ['seed', ...ids.filter((_, i) => i && i !== size * 2)]);
await resumed.disconnect();
console.log('Batched reconnect replay passed');
