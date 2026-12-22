// scripts/test-wav-info.mjs — wavInfo 头解析（fd 定位读）离线回归：奇数块补位、data 截断、坏头。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { wavInfo } from '../src/song-repair.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wavinfo-'));
let n = 0;
const tmp = (buf) => { const f = path.join(dir, `t${n++}.wav`); fs.writeFileSync(f, buf); return f; };

function chunk(id, payload) {
  const h = Buffer.alloc(8);
  h.write(id, 0, 4, 'ascii');
  h.writeUInt32LE(payload.length, 4);
  return Buffer.concat([h, payload, Buffer.alloc(payload.length % 2)]); // 奇数块补 1 字节
}
function fmtPayload({ format = 1, channels = 2, sampleRate = 44100, bits = 16 } = {}) {
  const b = Buffer.alloc(16);
  b.writeUInt16LE(format, 0); b.writeUInt16LE(channels, 2);
  b.writeUInt32LE(sampleRate, 4);
  b.writeUInt32LE(sampleRate * channels * (bits / 8), 8);
  b.writeUInt16LE(channels * (bits / 8), 12); b.writeUInt16LE(bits, 14);
  return b;
}
function wav({ fmt = {}, extra = [], data, declared } = {}) {
  const f = chunk('fmt ', fmtPayload(fmt));
  const body = Buffer.from(data || Buffer.alloc(0));
  const d = Buffer.alloc(8);
  d.write('data', 0, 4, 'ascii');
  d.writeUInt32LE(declared ?? body.length, 4);
  const payload = Buffer.concat([f, ...extra, d, body]);
  const riff = Buffer.alloc(12);
  riff.write('RIFF', 0, 4, 'ascii'); riff.writeUInt32LE(payload.length + 4, 4); riff.write('WAVE', 8, 4, 'ascii');
  return Buffer.concat([riff, payload]);
}

try {
  // 1) 标准 44 字节头，立体声 16bit：400 字节 data → 100 帧
  let info = wavInfo(tmp(wav({ data: Buffer.alloc(400) })));
  assert.deepEqual(info, { format: 1, channels: 2, sampleRate: 44100, bits: 16, dataBytes: 400, samples: 100, seconds: 100 / 44100 });

  // 2) fmt 与 data 之间夹奇数长度块（size=3 + 1 字节补位），仍能定位 data
  const odd = chunk('LIST', Buffer.from('abc'));
  assert.equal(odd.length, 12);
  info = wavInfo(tmp(wav({ extra: [odd], data: Buffer.alloc(400) })));
  assert.equal(info.samples, 100);

  // 3) data 声明长度大于文件实际长度（截断）：按实际剩余字节算
  info = wavInfo(tmp(wav({ data: Buffer.alloc(1234), declared: 10000 })));
  assert.equal(info.dataBytes, 1234);
  assert.equal(info.samples, 308);

  // 4) 24bit 单声道字节率正确
  info = wavInfo(tmp(wav({ fmt: { channels: 1, bits: 24, sampleRate: 48000 }, data: Buffer.alloc(300) })));
  assert.equal(info.samples, 100);
  assert.equal(info.seconds, 100 / 48000);

  // 5) 异常输入返回 null：非 RIFF、头不足 44、fmt 截断、data 为空、文件缺失
  assert.equal(wavInfo(tmp(Buffer.alloc(60))), null);
  assert.equal(wavInfo(tmp(Buffer.alloc(20))), null);
  const fj = Buffer.alloc(8); fj.write('fmt ', 0, 4, 'ascii'); fj.writeUInt32LE(16, 4);
  const trunc = Buffer.concat([wav({ data: Buffer.alloc(0) }).subarray(0, 12), chunk('JUNK', Buffer.alloc(12)), fj, Buffer.alloc(4)]);
  assert.equal(trunc.length, 44);
  assert.equal(wavInfo(tmp(trunc)), null);
  assert.equal(wavInfo(tmp(wav({ data: Buffer.alloc(0) }))), null);
  assert.equal(wavInfo(path.join(dir, 'missing.wav')), null);

  console.log('test-wav-info: ok');
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
