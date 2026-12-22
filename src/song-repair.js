// song-repair.js — 局部修唱：在 generated 里定位局部唱崩（音高偏差/八度、破音、掉声），
// 从原唱干声切带上下文的片段交给注入的同音色转换，交叉淡化精确拼回，保持时长，
// 返回候选 wav 绝对路径供主流程复审；没有可修/没修成返回 null。
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

// 修复上限：次数、单窗时长、总时长（都只是局部小修，不整首重唱）
const LIMITS = {
  maxRepairs: 3,
  maxWindow: 6,
  maxTotal: 15,
  context: 0.6,      // 切片时两侧多带的原唱干声上下文（秒）
  xfade: 0.08,       // 拼回时的交叉淡化（秒）
  timeoutMs: 180000
};

/** 读 wav 头：采样率/声道/位数/采样数，用于校验候选时长没变。 */
export function wavInfo(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const total = fs.fstatSync(fd).size;
    if (total < 44) return null;
    const read = (pos, len) => {
      const buf = Buffer.alloc(len);
      return fs.readSync(fd, buf, 0, len, pos) === len ? buf : null;
    };
    const head = read(0, 12);
    if (!head || head.toString('ascii', 0, 4) !== 'RIFF' || head.toString('ascii', 8, 12) !== 'WAVE') return null;
    let off = 12, fmt = null, dataBytes = 0;
    for (let chunks = 0; off + 8 <= total && chunks < 4096; chunks++) {
      const hdr = read(off, 8);
      if (!hdr) return null;
      const id = hdr.toString('ascii', 0, 4);
      const size = hdr.readUInt32LE(4);
      if (id === 'fmt ') {
        if (size < 16 || off + 24 > total) return null;
        const b = read(off + 8, 16);
        if (!b) return null;
        fmt = { format: b.readUInt16LE(0), channels: b.readUInt16LE(2),
          sampleRate: b.readUInt32LE(4), bits: b.readUInt16LE(14) };
      } else if (id === 'data') {
        dataBytes = Math.min(size, total - off - 8);
        break;
      }
      off += 8 + size + (size % 2);
    }
    if (!fmt || !(dataBytes > 0)) return null;
    const samples = Math.floor(dataBytes / Math.max(1, (fmt.bits / 8) * fmt.channels));
    return { ...fmt, dataBytes, samples, seconds: samples / (fmt.sampleRate || 1) };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function parseJson(text) {
  const s = String(text || '');
  const i = s.indexOf('{'), j = s.lastIndexOf('}');
  if (i < 0 || j <= i) return null;
  try { return JSON.parse(s.slice(i, j + 1)); } catch { return null; }
}

function runPython(python, args, timeoutMs = LIMITS.timeoutMs) {
  return new Promise((resolve) => {
    let cmd = python, argv = args;
    // Windows 上 python 可能是 .cmd 包装：走 cmd /c 才能启动
    if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(python)) {
      const q = (s) => '"' + String(s).replace(/"/g, '""') + '"';
      cmd = process.env.ComSpec || 'cmd.exe';
      argv = ['/d', '/s', '/c', [q(python), ...args.map(q)].join(' ')];
    }
    let child;
    try {
      child = spawn(cmd, argv, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      resolve({ code: -1, stdout: '', stderr: String(error?.message ?? error) });
      return;
    }
    let stdout = '', stderr = '', settled = false;
    const done = (r) => { if (!settled) { settled = true; clearTimeout(timer); resolve(r); } };
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      done({ code: -2, stdout, stderr: stderr + '\n超时' });
    }, timeoutMs);
    child.stdout.on('data', (b) => { stdout += String(b); });
    child.stderr.on('data', (b) => { stderr = (stderr + String(b)).slice(-4000); });
    child.on('error', (e) => done({ code: -1, stdout, stderr: String(e?.message ?? e) }));
    child.on('close', (code) => done({ code, stdout, stderr }));
  });
}

/**
 * 局部修唱：定位 → 切原唱干声（带上下文）→ 注入的同音色转换 → 交叉淡化拼回 → 返回候选。
 * @param {object} opts
 * @param {string} opts.root 项目根目录（含 scripts/song-repair.py）
 * @param {string} opts.python 运行 python 脚本的解释器
 * @param {string} opts.vocal 原唱人声干轨 wav（时间轴与 generated 对齐）
 * @param {string} opts.generated 当前要修的生成 wav
 * @param {string} opts.work 本次工作目录（切片/中间件/候选都写这里）
 * @param {number} [opts.pitchShift] 整首已做的移调半音数（分析时扣掉，不算跑调）
 * @param {(inputWav: string, tag: string) => Promise<string>} opts.convert 同音色转换，返回 wav 路径
 * @param {(msg: string) => void} [opts.onLog]
 * @returns {Promise<string|null>} 候选 wav 绝对路径；没定位到/没修成返回 null
 */
export async function repairSong({ root, python, vocal, generated, work, pitchShift, convert, onLog } = {}) {
  const log = typeof onLog === 'function' ? onLog : () => {};
  const bail = (msg) => { log('[repair] ' + msg); return null; };
  if (!root || !python) return bail('缺少 root/python，跳过修复');
  if (typeof convert !== 'function') return bail('缺少同音色转换 convert，跳过修复');
  if (!vocal || !generated || !work) return bail('缺少 vocal/generated/work，跳过修复');
  const script = path.resolve(root, 'scripts', 'song-repair.py');
  if (!fs.existsSync(script)) return bail('找不到 scripts/song-repair.py');
  const vocalAbs = path.resolve(String(vocal));
  const genAbs = path.resolve(String(generated));
  if (!fs.existsSync(vocalAbs) || !fs.existsSync(genAbs)) return bail('原唱干声或生成 wav 不存在');
  const genInfo = wavInfo(genAbs);
  if (!genInfo) return bail('生成 wav 读不了');
  const workAbs = path.resolve(String(work));
  try { fs.mkdirSync(workAbs, { recursive: true }); } catch (error) { return bail('建工作目录失败：' + String(error?.message ?? error)); }
  const stamp = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const stage = path.join(workAbs, 'repair-' + stamp);
  try { fs.mkdirSync(stage, { recursive: true }); } catch (error) { return bail('建修复目录失败：' + String(error?.message ?? error)); }

  // 1) 定位：局部音高偏差/八度、破音、掉声（次数与窗口由脚本限定）
  const an = await runPython(python, [script, 'analyze', '--ref', vocalAbs, '--gen', genAbs,
    '--pitch-shift', String(Number(pitchShift) || 0), '--max-repairs', String(LIMITS.maxRepairs),
    '--max-window', String(LIMITS.maxWindow), '--max-total', String(LIMITS.maxTotal)]);
  const analysis = parseJson(an.stdout);
  if (an.code !== 0 || !analysis || !analysis.ok) {
    return bail('定位失败：' + String(analysis?.error || an.stderr.trim().split(/\r?\n/).pop() || ('退出码 ' + an.code)).slice(0, 200));
  }
  const windows = Array.isArray(analysis.windows) ? analysis.windows : [];
  if (!windows.length) {
    try { fs.rmSync(stage, { recursive: true, force: true }); } catch {}
    log('[repair] 没定位到局部音高偏差/八度、破音、掉声，不需要修复');
    return null;
  }
  const duration = Number(analysis.duration) || genInfo.seconds;
  log('[repair] 定位到 ' + windows.length + ' 处待修：' + windows.map((w) =>
    `${(w.kinds || []).join('+') || '缺陷'}@${Number(w.start).toFixed(2)}-${Number(w.end).toFixed(2)}s`).join('，'));

  // 2) 逐处：切原唱干声（带上下文）→ 注入的同音色转换 → 拼回当前版本
  let current = genAbs;
  let repaired = 0;
  const cuts = [], stages = [];
  for (let i = 0; i < windows.length; i++) {
    const w = windows[i];
    const cutStart = Math.max(0, Number(w.start) - LIMITS.context);
    const cutEnd = Math.min(duration, Number(w.end) + LIMITS.context);
    if (!(cutEnd > cutStart)) continue;
    const cutPath = path.join(stage, `cut-${i}.wav`);
    const cutRes = parseJson((await runPython(python, [script, 'cut', '--src', vocalAbs,
      '--start', cutStart.toFixed(6), '--end', cutEnd.toFixed(6), '--out', cutPath])).stdout);
    if (!cutRes || !cutRes.ok) { log('[repair] 切第 ' + (i + 1) + ' 处失败：' + String(cutRes?.error || '脚本无返回')); continue; }
    cuts.push(cutPath);
    const tag = 'repair' + i; // 纯英文数字
    let converted = null;
    try {
      converted = await convert(path.resolve(cutPath), tag);
    } catch (error) {
      log('[repair] 第 ' + (i + 1) + ' 处同音色转换失败（' + tag + '）：' + String(error?.message ?? error).slice(0, 160));
    }
    if (!converted || typeof converted !== 'string' || !fs.existsSync(converted)) {
      if (converted) log('[repair] 第 ' + (i + 1) + ' 处转换没产出 wav，跳过');
      continue;
    }
    const stageOut = path.join(stage, `stage-${i}.wav`);
    const sp = parseJson((await runPython(python, [script, 'splice', '--base', current,
      '--cut', cutPath, '--patch', path.resolve(converted), '--at', cutStart.toFixed(6),
      '--xfade', LIMITS.xfade.toFixed(3), '--out', stageOut])).stdout);
    if (!sp || !sp.ok) { log('[repair] 第 ' + (i + 1) + ' 处拼回失败：' + String(sp?.error || '脚本无返回')); continue; }
    if (Number(sp.samples) !== Number(sp.baseSamples)) { log('[repair] 第 ' + (i + 1) + ' 处拼回后采样数变了，丢弃'); continue; }
    current = stageOut;
    stages.push(stageOut);
    repaired += 1;
    log(`[repair] 第 ${repaired} 处已修（${(w.kinds || []).join('+')}，切 ${cutStart.toFixed(2)}-${cutEnd.toFixed(2)}s，交叉淡化 ${Math.round(LIMITS.xfade * 1000)}ms）`);
  }

  if (!repaired) {
    try { fs.rmSync(stage, { recursive: true, force: true }); } catch {}
    return bail('没有修成任何一处，保留原版');
  }
  // 3) 候选：采样数必须和 generated 完全一致（保持时长），再清理中间文件
  const finalPath = path.resolve(path.join(stage, 'candidate.wav'));
  try { fs.copyFileSync(current, finalPath); } catch (error) { return bail('写候选失败：' + String(error?.message ?? error)); }
  const finalInfo = wavInfo(finalPath);
  if (!finalInfo || finalInfo.samples !== genInfo.samples) return bail('候选时长和原版不一致，丢弃');
  for (const p of [...cuts, ...stages]) { try { fs.unlinkSync(p); } catch {} }
  log(`[repair] 候选已生成 ${finalPath}（修 ${repaired}/${windows.length} 处，时长 ${finalInfo.seconds.toFixed(3)}s 未变），交主流程复审`);
  return finalPath;
}