import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const executable = process.env.QQB_NATIVE_BINARY || fileURLToPath(new URL('../native/qq-perf/target/release/qq-perf' +
  (process.platform === 'win32' ? '.exe' : ''), import.meta.url));

export const MAX_NATIVE_INPUT = 2 ** 21;
export const MAX_PROBE_BYTES = 64 * 1024;
const MAX_RESPONSE = 2 ** 21;
const SHARED_COOLDOWN_MS = 30000;

// One long-lived child, one outstanding request on the wire. Concurrent JS
// callers are queued in order so batches reuse the same process.
export function createNativePipe({ binary = executable, args = [], timeoutMs = 3000, idleMs = 0 } = {}) {
  const child = spawn(binary, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  const handles = [child, child.stdin, child.stdout];
  const queue = [];
  let pending, idle, timer, stopped = false;

  function hold() {
    if (idleMs > 0) for (const handle of handles) handle.ref?.();
  }
  function armIdle() {
    if (stopped || pending || queue.length || idleMs <= 0) return;
    clearTimeout(idle);
    idle = setTimeout(() => close(), idleMs);
    idle.unref?.();
    for (const handle of handles) handle.unref?.();
  }

  function close(error = Error('native pipe stopped')) {
    if (stopped) return;
    stopped = true;
    try { child.kill(); } catch {}
    clearTimeout(idle);
    clearTimeout(timer);
    timer = undefined;
    const request = pending;
    pending = undefined;
    if (request) request.reject(error);
    while (queue.length) queue.shift().reject(error);
  }
  child.on('error', close);
  child.stdin.on('error', close);
  child.stdout.on('error', close);
  child.on('exit', () => close());
  child.stdout.on('data', chunk => {
    if (!pending) return close(Error('unexpected response'));
    const request = pending;
    request.chunks.push(chunk);
    request.bytes += chunk.length;
    if (request.bytes < 4) return;
    if (request.length == null) request.length = Buffer.concat(request.chunks, 4).readUInt32BE();
    if (request.length > MAX_RESPONSE || request.bytes > request.length + 4) return close(Error('bad frame'));
    if (request.bytes === request.length + 4) {
      const body = Buffer.concat(request.chunks).subarray(4);
      pending = undefined;
      clearTimeout(timer);
      timer = undefined;
      if (queue.length) pump(); else armIdle();
      request.resolve(body);
    }
  });

  function pump() {
    if (stopped || pending || !queue.length) return;
    const item = queue.shift();
    clearTimeout(idle);
    hold();
    const header = Buffer.alloc(5);
    header[0] = item.op;
    header.writeUInt32BE(item.data.length, 1);
    pending = { resolve: item.resolve, reject: item.reject, bytes: 0, chunks: [] };
    timer = setTimeout(() => close(Error('native timeout')), timeoutMs);
    try {
      child.stdin.write(Buffer.concat([header, item.data]), error => { if (error) close(error); });
    } catch (error) {
      close(error);
    }
  }

  function request(data, op = 1) {
    const payload = Buffer.isBuffer(data) ? data : Buffer.from(data);
    if (stopped) return Promise.reject(Error('native pipe unavailable'));
    if (payload.length > MAX_NATIVE_INPUT) return Promise.reject(Error('native pipe unavailable or busy'));
    return new Promise((resolve, reject) => {
      queue.push({ data: payload, op, resolve, reject });
      pump();
    });
  }

  function hexResponse(body) {
    const hex = body.toString('latin1');
    if (!/^[0-9a-f]{64}$/.test(hex)) throw Error('native sha256 failed');
    return hex;
  }

  async function sha256(data) {
    return hexResponse(await request(data, 6));
  }

  async function sha256File(file) {
    return hexResponse(await request(Buffer.from(String(file), 'utf8'), 8));
  }

  async function probeHead(file, maxBytes = 16) {
    const cap = Math.trunc(Number(maxBytes));
    if (!Number.isSafeInteger(cap) || cap < 1 || cap > MAX_PROBE_BYTES) throw Error('bad probe size');
    const pathBytes = Buffer.from(String(file), 'utf8');
    const data = Buffer.allocUnsafe(4 + pathBytes.length);
    data.writeUInt32BE(cap, 0);
    pathBytes.copy(data, 4);
    const head = await request(data, 7);
    if (head.length > cap) throw Error('bad probe response');
    return head;
  }

  async function sha256Many(items) {
    return Promise.all(items.map(item => sha256(item)));
  }

  async function convert(html) {
    return new TextDecoder('utf-8', { fatal: true }).decode(await request(Buffer.from(html)));
  }
  return {
    convert, request, sha256, sha256File, probeHead, sha256Many, close,
    get stopped() { return stopped; },
  };
}

// Process-wide resident pipe for media routes. Failures disable it for a
// cooldown so a missing binary does not respawn on every request; callers
// fall back to their original JS implementation.
let sharedPipe = null;
let sharedDisabledUntil = 0;

export function getSharedNativePipe() {
  // Child-process IPC is useful when the caller values event-loop isolation,
  // but Node's native crypto is faster for the default throughput path.
  if (process.env.QQB_NATIVE_MEDIA !== '1') return null;
  if (sharedPipe && !sharedPipe.stopped) return sharedPipe;
  sharedPipe = null;
  if (Date.now() < sharedDisabledUntil) return null;
  sharedPipe = createNativePipe({ idleMs: 0 });
  return sharedPipe;
}

export function reportNativePipeFailure(pipe, error) {
  if (pipe && pipe !== sharedPipe) {
    try { pipe.close(error); } catch {}
    return;
  }
  sharedDisabledUntil = Date.now() + SHARED_COOLDOWN_MS;
  const current = sharedPipe;
  sharedPipe = null;
  if (current) {
    try { current.close(error); } catch {}
  }
}

export function setSharedNativePipe(pipe) {
  const previous = sharedPipe;
  if (previous && previous !== pipe && !previous.stopped) {
    try { previous.close(); } catch {}
  }
  sharedPipe = pipe ?? null;
  sharedDisabledUntil = 0;
}
