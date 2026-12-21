#!/usr/bin/env node
// test-v5-pitch.mjs — 合成数据离线验收：song-pitch.py + planSongPitch
// 只在 .tmp/ 下生成临时 wav，跑完清理；不碰真实音色库和服务。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { planSongPitch } from '../src/song-pitch.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const work = path.join(root, '.tmp', 'v5-pitch-test-' + process.pid);
const python = process.env.PITCH_TEST_PY || process.env.SING_DEMUCS_PY || 'F:/tts/gsv/Scripts/python.exe';
const SR = 22050;

function writeWav(file, samples) {
  const n = samples.length;
  const buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + n * 2, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(SR, 24);
  buf.writeUInt32LE(SR * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) {
    const v = Math.max(-1, Math.min(1, samples[i]));
    buf.writeInt16LE(Math.round(v * 32767), 44 + i * 2);
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, buf);
  return file;
}

function tone(freq, seconds, amp = 0.5) {
  const n = Math.floor(seconds * SR);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    const env = Math.min(1, i / (0.02 * SR), (n - 1 - i) / (0.02 * SR));
    const vib = 1 + 0.003 * Math.sin(2 * Math.PI * 5 * t);
    const ph = 2 * Math.PI * freq * vib * t;
    out[i] = amp * env * (Math.sin(ph) + 0.35 * Math.sin(2 * ph) + 0.15 * Math.sin(3 * ph)) / 1.5;
  }
  return out;
}

function melody(notes) {
  const parts = notes.map(([f, s]) => tone(f, s));
  const total = parts.reduce((a, p) => a + p.length, 0);
  const out = new Float32Array(total);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

const logs = [];
const onLog = (m) => logs.push(String(m));
let passed = 0;
async function check(name, fn) {
  await fn();
  passed += 1;
  console.log('PASS ' + name);
}

try {
  // 原唱：中心 220Hz，音域约 196–294Hz 的唱句
  const vocal = writeWav(path.join(work, 'vocal.wav'), melody([[220, 1.2], [196, 0.3], [247, 0.3], [262, 0.3], [294, 0.3], [220, 1.0]]));
  // 说话参考：120Hz 平稳说话
  const ref = writeWav(path.join(work, 'voice-a', 'ref.wav'), melody([[120, 3.0]]));
  // 同音色唱歌专用参考：pop 中心 196Hz（低），ballad 中心 330Hz（高）
  writeWav(path.join(work, 'voice-a', 'singing', 'pop.wav'), melody([[196, 1.5], [165, 0.5], [220, 0.5], [247, 0.5], [196, 1.5]]));
  writeWav(path.join(work, 'voice-a', 'singing', 'ballad.wav'), melody([[330, 1.5], [262, 0.5], [392, 0.5], [294, 0.5], [330, 1.5]]));

  let r = null;
  await check('自动按音域选中 pop.wav，保守移调 -2 半音', async () => {
    r = await planSongPitch({ root, python, vocal, ref, maxSemi: 3, autoPitch: true, onLog });
    assert.equal(r.range?.source, 'singing');
    assert.equal(path.basename(r.ref), 'pop.wav');
    assert.equal(r.range.style, 'pop');
    assert.equal(r.pitchShift, -2);
    assert.ok(r.range.vocal.quantiles.p50 > 205 && r.range.vocal.quantiles.p50 < 235, '原唱 p50=' + r.range.vocal.quantiles.p50);
    assert.ok(r.range.vocal.quantiles.p10 < r.range.vocal.quantiles.p50);
    assert.ok(r.range.vocal.quantiles.p90 > r.range.vocal.quantiles.p50);
    assert.ok(r.range.vocal.frames.used > 100);
    assert.ok(r.range.ref.quantiles.p50 > 185 && r.range.ref.quantiles.p50 < 210, 'pop p50=' + r.range.ref.quantiles.p50);
  });

  await check('style=ballad 选 ballad.wav，移调被上限钳到 +3', async () => {
    const x = await planSongPitch({ root, python, vocal, ref, maxSemi: 3, style: 'ballad', onLog });
    assert.equal(x.range?.source, 'singing');
    assert.equal(path.basename(x.ref), 'ballad.wav');
    assert.equal(x.range.style, 'ballad');
    assert.equal(x.pitchShift, 3);
  });

  await check('style 大小写不敏感，未命中的风格回退自动选择', async () => {
    const a = await planSongPitch({ root, python, vocal, ref, maxSemi: 3, style: 'POP', onLog });
    assert.equal(path.basename(a.ref), 'pop.wav');
    const b = await planSongPitch({ root, python, vocal, ref, maxSemi: 3, style: 'nostyle', onLog });
    assert.equal(b.range?.source, 'singing');
    assert.equal(path.basename(b.ref), 'pop.wav');
    assert.equal(b.pitchShift, -2);
  });

  await check('maxSemi=1 时钳到 ±1', async () => {
    const x = await planSongPitch({ root, python, vocal, ref, maxSemi: 1, onLog });
    assert.equal(path.basename(x.ref), 'pop.wav');
    assert.equal(x.pitchShift, -1);
  });

  await check('无 singing 目录：兼容说话参考（120×0.9 → 移调 -3）', async () => {
    const speech = writeWav(path.join(work, 'voice-b', 'ref.wav'), melody([[120, 3.0]]));
    const x = await planSongPitch({ root, python, vocal, ref: speech, maxSemi: 3, onLog });
    assert.equal(x.range?.source, 'speech');
    assert.equal(x.ref, speech);
    assert.equal(x.pitchShift, -3);
    assert.ok(Math.abs(x.range.ref.effectiveCenter - 108) < 2, 'effectiveCenter=' + x.range.ref.effectiveCenter);
  });

  await check('singing 参考损坏时退回说话参考正常调音', async () => {
    const speech = writeWav(path.join(work, 'voice-c', 'ref.wav'), melody([[120, 3.0]]));
    fs.mkdirSync(path.join(work, 'voice-c', 'singing'), { recursive: true });
    fs.writeFileSync(path.join(work, 'voice-c', 'singing', 'broken.wav'), Buffer.from('not a wav'));
    const x = await planSongPitch({ root, python, vocal, ref: speech, maxSemi: 3, onLog });
    assert.equal(x.range?.source, 'speech');
    assert.equal(x.ref, speech);
    assert.equal(x.pitchShift, -3);
  });

  await check('autoPitch=false：不移调，沿用传入参考', async () => {
    const x = await planSongPitch({ root, python, vocal, ref, maxSemi: 3, autoPitch: false, onLog });
    assert.deepEqual(x, { ref, pitchShift: 0, range: null });
  });

  await check('原唱缺失/python 无效：失效退默认（ref 原样、shift 0、range null）', async () => {
    const a = await planSongPitch({ root, python, vocal: path.join(work, 'missing.wav'), ref, maxSemi: 3, onLog });
    assert.deepEqual(a, { ref, pitchShift: 0, range: null });
    const b = await planSongPitch({ root, python: path.join(work, 'no-such-python.exe'), vocal, ref, maxSemi: 3, onLog });
    assert.deepEqual(b, { ref, pitchShift: 0, range: null });
    const c = await planSongPitch({ root, python, ref, maxSemi: 3, onLog });
    assert.deepEqual(c, { ref, pitchShift: 0, range: null });
  });

  await check('八度离群帧不拖偏音域统计（220Hz 中夹 110Hz 短误判）', async () => {
    const oct = writeWav(path.join(work, 'vocal-oct.wav'), melody([[220, 1.5], [110, 0.18], [220, 1.8]]));
    const x = await planSongPitch({ root, python, vocal: oct, ref, maxSemi: 3, onLog });
    assert.equal(x.range?.source, 'singing');
    assert.ok(x.range.vocal.quantiles.p50 > 210 && x.range.vocal.quantiles.p50 < 230, 'oct p50=' + x.range.vocal.quantiles.p50);
    assert.ok(x.range.vocal.frames.outliers >= 1, 'outliers=' + x.range.vocal.frames.outliers);
    // 音域窄且完全落在 pop 参考音域内：保守规则不动调
    assert.equal(x.pitchShift, 0);
  });

  console.log('\n全部通过：' + passed + ' 项');
  console.log('日志样例：');
  for (const l of logs.filter((x) => x.startsWith('[pitch]')).slice(0, 4)) console.log('  ' + l);
} finally {
  if (process.env.KEEP_PITCH_TMP === '1') console.log('保留临时目录：' + work);
  else fs.rmSync(work, { recursive: true, force: true });
}
