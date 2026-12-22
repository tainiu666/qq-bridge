// Offline probe. Keep JS authoritative even on malformed output or worker loss.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { htmlToText } from '../src/web-read.js';

export const executable = fileURLToPath(new URL('../native/qq-perf/target/release/qq-perf' +
  (process.platform === 'win32' ? '.exe' : ''), import.meta.url));

export function createNativeProbe({ binary = executable, args = [], timeoutMs = 3000 } = {}) {
  const child = spawn(binary, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  let pending, stopped = false;
  function close(error = Error('native probe stopped')) {
    if (stopped) return;
    stopped = true;
    child.kill();
    pending?.reject(error);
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
    if (request.length > 2 ** 21 || request.bytes > request.length + 4) return close(Error('bad frame'));
    if (request.bytes === request.length + 4) request.resolve(Buffer.concat(request.chunks).subarray(4));
  });
  async function request(data, op = 1) {
    if (stopped || pending || data.length > 2 ** 21) throw Error('native probe unavailable or busy');
    const header = Buffer.alloc(5);
    header[0] = op;
    header.writeUInt32BE(data.length, 1);
    const response = Promise.withResolvers();
    pending = { ...response, bytes: 0, chunks: [] };
    const timer = setTimeout(() => close(Error('native timeout')), timeoutMs);
    try {
      child.stdin.write(Buffer.concat([header, data]));
      return await response.promise;
    } finally { clearTimeout(timer); pending = null; }
  }
  async function convert(html) {
    return new TextDecoder('utf-8', { fatal: true }).decode(await request(Buffer.from(html)));
  }
  async function compare(html) {
    const baseline = htmlToText(html);
    try {
      const candidate = await convert(html);
      return { text: baseline, equal: baseline === candidate, available: true };
    } catch { return { text: baseline, equal: false, available: false }; }
  }
  return { convert, compare, request, close };
}
