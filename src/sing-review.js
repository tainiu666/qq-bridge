import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

// 唱歌自审的 Node 侧封装：调 scripts/sing-review.py，把她的清唱和原唱干轨
// 放在同一时间轴上比，拿回 {score, verdict, pass, metrics, notes}。
//
// 这个环节存在的意义：模型听不到音频，提示词写「先自己听一下」只是空话。
// 把「听」变成可量化分数之后，singing.js 才有办法判断「这一遍要不要发」
// 以及「是否需要同音色局部重唱」。

const DEFAULT_PY = 'F:/tts/gsv/Scripts/python.exe';

/**
 * 统一解析唱歌链路的 Python（唱转/审核/人声分离共用一套候选）：
 * 配置 svcPython > SING_SVC_PY > SING_DEMUCS_PY > 默认。
 * 审核专用环境变量 SING_REVIEW_PY 由 resolveReviewPython 放在最前面。
 * @param {{cfgPython?: string, env?: object, review?: boolean}} [opts]
 * @returns {string}
 */
export function resolveSingPython({ cfgPython = '', env = process.env, review = false } = {}) {
  const list = [];
  const add = (v) => { const s = String(v || '').trim(); if (s && !list.includes(s)) list.push(s); };
  if (review) add(env.SING_REVIEW_PY);
  add(cfgPython);
  add(env.SING_SVC_PY);
  add(env.SING_DEMUCS_PY);
  add(DEFAULT_PY);
  return list[0];
}

/**
 * 审核用 Python 选择：SING_REVIEW_PY 显式配置时优先级最高且不做替换；
 * 否则把配置的 svcPython 当候选，再按 SING_SVC_PY / SING_DEMUCS_PY / 默认
 * 依次挑盘上真实存在的解释器；全都不存在时返回第一个候选交给调用方报错。
 * @param {{cfgPython?: string, env?: object}} [opts]
 * @returns {{python: string, tried: string[]}}
 */
export function resolveReviewPython({ cfgPython = '', env = process.env } = {}) {
  const explicit = String(env.SING_REVIEW_PY || '').trim();
  if (explicit) return { python: explicit, tried: [explicit] };
  const list = [];
  const add = (v) => { const s = String(v || '').trim(); if (s && !list.includes(s)) list.push(s); };
  add(cfgPython);
  add(env.SING_SVC_PY);
  add(env.SING_DEMUCS_PY);
  add(DEFAULT_PY);
  const exists = (p) => { try { return fs.existsSync(p); } catch { return false; } };
  return { python: list.find(exists) || list[0], tried: list };
}

function readSvcPython(root) {
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(root, 'config.json'), 'utf8'));
    const v = cfg?.socialV2?.singing?.svcPython;
    return typeof v === 'string' ? v.trim() : '';
  } catch {
    return '';
  }
}

/**
 * @param {{root: string, reference: string, generated: string, inst?: string, minScore?: number, segments?: number, timeoutMs?: number, onLog?: (m:string)=>void, svcPython?: string, python?: string}} opts
 * @returns {Promise<{ok: boolean, score?: number, verdict?: string, pass?: boolean, metrics?: object, notes?: string[], error?: string}>}
 */
export function reviewSinging({ root, reference, generated, inst = '', minScore = 78, segments = 2, timeoutMs = 900000, onLog = () => {}, svcPython = '', python = '' } = {}) {
  return new Promise((resolve) => {
    const script = path.join(root, 'scripts', 'sing-review.py');
    if (!fs.existsSync(script)) return resolve({ ok: false, error: '找不到 scripts/sing-review.py' });
    if (!reference || !generated) return resolve({ ok: false, error: '缺少对比音频（原唱干轨或唱转产物）' });
    for (const f of [reference, generated]) {
      if (!fs.existsSync(f)) return resolve({ ok: false, error: '对比音频不存在：' + path.basename(f) });
    }
    const cfgPython = String(python || svcPython || readSvcPython(root) || '').trim();
    const { python: reviewPy, tried } = resolveReviewPython({ cfgPython });
    if (!fs.existsSync(reviewPy)) {
      const tips = tried.length > 1 ? '（候选：' + tried.join('；') + '）' : '';
      return resolve({ ok: false, error: '审核 Python 不存在：' + reviewPy + tips + '。请配置 SING_REVIEW_PY 或 config.json 的 socialV2.singing.svcPython' });
    }
    const outJson = path.join(path.dirname(generated), 'review-' + Date.now() + '.json');
    const args = [script, '--ref', reference, '--gen', generated, '--json', outJson,
      '--min-score', String(minScore), '--segments', String(Math.max(1, Math.min(4, Number(segments) || 2)))];
    // 有伴奏就一起送进去：她和伴奏调不一致是最致命的听感问题，光比"她 vs 原唱"看不出来。
    if (inst && fs.existsSync(inst)) args.push('--inst', inst);
    let child;
    try {
      child = spawn(reviewPy, args, { windowsHide: true, env: { ...process.env, PYTHONIOENCODING: 'utf-8' } });
    } catch (e) {
      return resolve({ ok: false, error: '评分脚本起不来（' + reviewPy + '）：' + String(e?.message ?? e) });
    }
    let out = '';
    let err = '';
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, timeoutMs);
    child.stdout.on('data', (b) => { out = (out + String(b)).slice(-4000); });
    child.stderr.on('data', (b) => { err = (err + String(b)).slice(-3000); });
    child.on('error', (e) => { clearTimeout(timer); resolve({ ok: false, error: '评分脚本起不来（' + reviewPy + '）：' + String(e?.message ?? e) }); });
    child.on('close', () => {
      clearTimeout(timer);
      let result = null;
      try {
        if (fs.existsSync(outJson)) result = JSON.parse(fs.readFileSync(outJson, 'utf8'));
      } catch { /* 下面兜底 */ }
      try { fs.rmSync(outJson, { force: true }); } catch {}
      if (!result) return resolve({ ok: false, error: '评分没有产出结果：' + (out || err).slice(-200) });
      try { onLog('[sing] 审核 ' + result.score + ' 分（' + result.verdict + '）' + (result.notes?.length ? '：' + result.notes[0] : '')); } catch {}
      resolve(result);
    });
  });
}
