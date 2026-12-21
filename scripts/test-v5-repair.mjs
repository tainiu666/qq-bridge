#!/usr/bin/env node
// 离线验收 song-repair（只用合成音频 + 假的同音色转换，不碰真实服务/数据）。
// 临时文件全放本工单 .tmp/，成功后清理。
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { repairSong, wavInfo } from '../src/song-repair.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const scriptPy = path.join(root, 'scripts', 'song-repair.py');
const SR = 44100;
const TMP = path.join(root, '.tmp', 'v5-repair-' + process.pid);
fs.mkdirSync(TMP, { recursive: true });

const isBatch = (p) => /\.(cmd|bat)$/i.test(p);
// 找真正的 python.exe：where python 可能给 .cmd 包装，读包装里的 python.exe；避免 cmd 启动吞参数
function findPython() {
  const cands = [];
  if (process.env.SONG_REPAIR_PY) cands.push(process.env.SONG_REPAIR_PY);
  try {
    const where = spawnSync('where', ['python'], { encoding: 'utf8' });
    for (const line of String(where.stdout || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean)) {
      cands.push(line);
      if (isBatch(line)) {
        try {
          const txt = fs.readFileSync(line, 'utf8');
          for (const m of txt.matchAll(/"([^"\r\n]*?python\.exe)"/gi)) {
            cands.push(m[1].replace(/%USERPROFILE%/gi, process.env.USERPROFILE || ''));
          }
        } catch {}
      }
    }
  } catch {}
  for (const p of cands) {
    if (!p || !/\.exe$/i.test(p) || !fs.existsSync(p)) continue;
    const r = spawnSync(p, ['-c', 'import numpy'], { encoding: 'utf8' });
    if (r.status === 0) return p;
  }
  throw new Error('找不到带 numpy 的 python.exe（可用 SONG_REPAIR_PY 指定）');
}
const PY = findPython();

function writeWav(file, sr, channels, samples) {
  const frames = Math.floor(samples.length / channels);
  const data = Buffer.alloc(frames * channels * 2);
  for (let i = 0; i < frames * channels; i++) {
    const v = Math.max(-1, Math.min(1, samples[i]));
    data.writeInt16LE(Math.round(v * 32767), i * 2);
  }
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + data.length, 4); h.write('WAVE', 8);
  h.write('fmt ', 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(channels, 22);
  h.writeUInt32LE(sr, 24); h.writeUInt32LE(sr * channels * 2, 28); h.writeUInt16LE(channels * 2, 32); h.writeUInt16LE(16, 34);
  h.write('data', 36); h.writeUInt32LE(data.length, 40);
  fs.writeFileSync(file, Buffer.concat([h, data]));
}

function readWav(file) {
  const buf = fs.readFileSync(file);
  let off = 12, dataOff = -1, dataLen = 0, ch = 1, sr = SR;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4), size = buf.readUInt32LE(off + 4);
    if (id === 'fmt ') { ch = buf.readUInt16LE(off + 10); sr = buf.readUInt32LE(off + 12); }
    if (id === 'data') { dataOff = off + 8; dataLen = Math.min(size, buf.length - dataOff); break; }
    off += 8 + size + (size % 2);
  }
  const frames = Math.floor(dataLen / 2 / ch);
  const samples = new Float32Array(frames * ch);
  for (let i = 0; i < frames * ch; i++) samples[i] = buf.readInt16LE(dataOff + i * 2) / 32768;
  return { sr, ch, frames, samples };
}

// 合成“唱”：0.5s 一个音，带谐波和逐音包络；可注入局部音分偏差/静音/削波。
const NOTE_LEN = 0.5;
const MELODY = [220, 246.94, 261.63, 293.66, 329.63, 293.66, 261.63, 246.94, 220, 196, 220, 246.94, 261.63, 293.66, 329.63, 293.66, 261.63];
function synth({ seconds = 8.5, pitchShift = 0, centsAt = () => 0, ampAt = () => 1, clipAt = () => false } = {}) {
  const frames = Math.round(seconds * SR);
  const out = new Float32Array(frames);
  let ph = 0;
  for (let i = 0; i < frames; i++) {
    const t = i / SR;
    const idx = Math.min(MELODY.length - 1, Math.floor(t / NOTE_LEN));
    const f = MELODY[idx] * Math.pow(2, (pitchShift * 100 + centsAt(t)) / 1200);
    ph += 2 * Math.PI * f / SR;
    let v = Math.sin(ph) + 0.35 * Math.sin(2 * ph) + 0.12 * Math.sin(3 * ph);
    const lp = (t - idx * NOTE_LEN) / NOTE_LEN;
    v *= 0.45 * (0.55 + 0.45 * Math.sin(Math.PI * Math.min(1, Math.max(0, lp))));
    v *= ampAt(t);
    if (clipAt(t)) v = Math.max(-1, Math.min(1, v * 3.5));
    out[i] = v;
  }
  return out;
}

function analyze(ref, gen, pitchShift = 0) {
  const r = spawnSync(PY, [scriptPy, 'analyze', '--ref', ref, '--gen', gen, '--pitch-shift', String(pitchShift)], { encoding: 'utf8', shell: isBatch(PY) });
  assert.equal(r.status, 0, 'analyze 失败：' + r.stderr + r.stdout);
  return JSON.parse(r.stdout);
}

// 假的同音色转换：把切的干声复制出来当转换结果；可加延迟（模拟 SVC 输出前导静音）。
function makeConvert(work, { delaySamples = 0, fail = false } = {}) {
  const calls = [];
  const fn = async (input, tag) => {
    calls.push({ input, tag });
    assert.equal(typeof input, 'string');
    assert.ok(path.isAbsolute(input), 'convert 输入必须是绝对路径：' + input);
    assert.ok(/^[A-Za-z0-9]+$/.test(String(tag)), 'tag 必须纯英文数字：' + tag);
    if (fail) throw new Error('模拟同音色转换失败');
    assert.ok(fs.existsSync(input), 'convert 输入不存在：' + input);
    const src = readWav(input);
    fs.mkdirSync(work, { recursive: true });
    const pad = Math.max(0, delaySamples | 0);
    const out = new Float32Array((src.frames + pad) * src.ch);
    out.set(src.samples, pad * src.ch);
    const file = path.join(work, `conv-${tag}.wav`);
    writeWav(file, src.sr, src.ch, out);
    return file;
  };
  return { fn, calls };
}

const logs = [];
const log = (m) => logs.push(String(m));
let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log('✅ ' + name); }
  catch (e) { failed++; console.log('❌ ' + name + '\n   ' + String(e?.stack || e).split('\n').slice(0, 5).join('\n   ')); }
}

await test('干净音频不修复，返回 null 且不调转换', async () => {
  const vocal = path.join(TMP, 'clean-vocal.wav');
  const gen = path.join(TMP, 'clean-gen.wav');
  writeWav(vocal, SR, 1, synth());
  writeWav(gen, SR, 1, synth());
  const work = path.join(TMP, 'work-clean');
  const c = makeConvert(work);
  const res = await repairSong({ root, python: PY, vocal, generated: gen, work, pitchShift: 0, convert: c.fn, onLog: log });
  assert.equal(res, null);
  assert.equal(c.calls.length, 0);
});

await test('整首移调（pitchShift）不算跑调', async () => {
  const vocal = path.join(TMP, 'shift-vocal.wav');
  const gen = path.join(TMP, 'shift-gen.wav');
  writeWav(vocal, SR, 1, synth());
  writeWav(gen, SR, 1, synth({ pitchShift: 2 }));
  const work = path.join(TMP, 'work-shift');
  const c = makeConvert(work);
  const res = await repairSong({ root, python: PY, vocal, generated: gen, work, pitchShift: 2, convert: c.fn, onLog: log });
  assert.equal(res, null, '整首移调应被扣掉，不该触发修复');
  assert.equal(c.calls.length, 0);
});

await test('音高偏差/八度/掉声三处修复 + 转换延迟对齐 + 保持时长', async () => {
  const vocal = path.join(TMP, 'def-vocal.wav');
  const gen = path.join(TMP, 'def-gen.wav');
  writeWav(vocal, SR, 1, synth());
  writeWav(gen, SR, 1, synth({
    centsAt: (t) => (t >= 1.0 && t < 1.5 ? 260 : t >= 2.8 && t < 3.3 ? 1200 : 0),
    ampAt: (t) => (t >= 4.6 && t < 5.1 ? 0 : 1)
  }));
  const before = analyze(vocal, gen);
  assert.equal(before.windows.length, 3, '应定位到 3 个窗口：' + JSON.stringify(before.windows));
  const kinds = new Set(before.defects.map((d) => d.kind));
  for (const k of ['octave', 'pitch', 'drop']) assert.ok(kinds.has(k), '应检出 ' + k);
  const work = path.join(TMP, 'work-def');
  const c = makeConvert(work, { delaySamples: 441 });
  const res = await repairSong({ root, python: PY, vocal, generated: gen, work, pitchShift: 0, convert: c.fn, onLog: log });
  assert.ok(res && path.isAbsolute(res), '应返回候选绝路径：' + res);
  assert.ok(fs.existsSync(res), '候选文件不存在');
  assert.equal(c.calls.length, 3, '三处缺陷应调用三次转换');
  assert.equal(new Set(c.calls.map((x) => x.tag)).size, 3, 'tag 不得重复');
  const gi = wavInfo(gen), ri = wavInfo(res);
  assert.equal(ri.sampleRate, gi.sampleRate);
  assert.equal(ri.channels, gi.channels);
  assert.equal(ri.samples, gi.samples, '采样数必须与原版一致（保持时长）');
  const after = analyze(vocal, res);
  assert.equal(after.windows.length, 0, '修完不应再有缺陷窗口：' + JSON.stringify(after.windows));
  const cand = readWav(res);
  const s = Math.round(4.7 * SR), e = Math.round(5.0 * SR);
  let sum = 0;
  for (let i = s; i < e; i++) sum += cand.samples[i] ** 2;
  assert.ok(Math.sqrt(sum / (e - s)) > 0.05, '掉声区应恢复出声');
  assert.ok(logs.some((m) => m.includes('候选已生成')), '日志应报告候选');
  const stageDirs = fs.readdirSync(work).filter((n) => n.startsWith('repair-'));
  assert.equal(stageDirs.length, 1, '应保留一个修复目录');
  assert.deepEqual(fs.readdirSync(path.join(work, stageDirs[0])), ['candidate.wav'], '中间切片/阶段文件应清理');
});

await test('破音（削波）修复', async () => {
  const vocal = path.join(TMP, 'brk-vocal.wav');
  const gen = path.join(TMP, 'brk-gen.wav');
  writeWav(vocal, SR, 1, synth());
  writeWav(gen, SR, 1, synth({ clipAt: (t) => t >= 6.4 && t < 6.7 }));
  const before = analyze(vocal, gen);
  assert.ok(before.defects.some((d) => d.kind === 'break'), '应定位到 break：' + JSON.stringify(before.defects));
  const work = path.join(TMP, 'work-brk');
  const c = makeConvert(work);
  const res = await repairSong({ root, python: PY, vocal, generated: gen, work, pitchShift: 0, convert: c.fn, onLog: log });
  assert.ok(res && fs.existsSync(res), '应返回候选');
  assert.equal(c.calls.length, 1);
  assert.equal(wavInfo(res).samples, wavInfo(gen).samples);
  const after = analyze(vocal, res);
  assert.equal(after.windows.length, 0, '破音修完应干净：' + JSON.stringify(after.windows));
});

await test('缺陷多于上限时限定转换次数（≤3）', async () => {
  const vocal = path.join(TMP, 'lim-vocal.wav');
  const gen = path.join(TMP, 'lim-gen.wav');
  writeWav(vocal, SR, 1, synth());
  writeWav(gen, SR, 1, synth({
    centsAt: (t) => (t >= 1.0 && t < 1.5 ? 260 : t >= 2.8 && t < 3.3 ? 1200 : 0),
    ampAt: (t) => (t >= 4.6 && t < 5.1 ? 0 : 1),
    clipAt: (t) => t >= 6.4 && t < 6.7
  }));
  const before = analyze(vocal, gen);
  const bk = new Set(before.defects.map((d) => d.kind));
  for (const k of ['octave', 'pitch', 'drop', 'break']) assert.ok(bk.has(k), '应检出 ' + k + '：' + JSON.stringify(before.defects));
  assert.equal(before.windows.length, 3, '分析层也应把窗口限定为 3 个：' + JSON.stringify(before.windows));
  const work = path.join(TMP, 'work-lim');
  const c = makeConvert(work);
  const res = await repairSong({ root, python: PY, vocal, generated: gen, work, pitchShift: 0, convert: c.fn, onLog: log });
  assert.ok(res && fs.existsSync(res), '应返回候选');
  assert.ok(c.calls.length >= 1 && c.calls.length <= 3, '转换次数必须受限：' + c.calls.length);
  assert.equal(wavInfo(res).samples, wavInfo(gen).samples);
  const after = analyze(vocal, res);
  assert.ok(after.windows.length < before.windows.length, '应至少减少缺陷窗口');
});

await test('转换失败返回 null（保留原版）', async () => {
  const vocal = path.join(TMP, 'fail-vocal.wav');
  const gen = path.join(TMP, 'fail-gen.wav');
  writeWav(vocal, SR, 1, synth());
  writeWav(gen, SR, 1, synth({ centsAt: (t) => (t >= 1.0 && t < 1.5 ? 260 : 0) }));
  const work = path.join(TMP, 'work-fail');
  const c = makeConvert(work, { fail: true });
  const res = await repairSong({ root, python: PY, vocal, generated: gen, work, pitchShift: 0, convert: c.fn, onLog: log });
  assert.equal(res, null);
  assert.ok(c.calls.length >= 1 && c.calls.length <= 3);
});

await test('输入缺失或没给转换函数返回 null 且不调用转换', async () => {
  const work = path.join(TMP, 'work-missing');
  const c = makeConvert(work);
  const r1 = await repairSong({ root, python: PY, vocal: path.join(TMP, 'nope-vocal.wav'), generated: path.join(TMP, 'nope-gen.wav'), work, pitchShift: 0, convert: c.fn, onLog: log });
  const r2 = await repairSong({ root, python: PY, vocal: path.join(TMP, 'clean-vocal.wav'), generated: path.join(TMP, 'clean-gen.wav'), work, pitchShift: 0, convert: null, onLog: log });
  assert.equal(r1, null);
  assert.equal(r2, null);
  assert.equal(c.calls.length, 0);
});

if (!failed) { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {} }
else console.log('临时目录保留：' + TMP);
console.log(`结果：${passed} 通过，${failed} 失败`);
if (failed) process.exitCode = 1;