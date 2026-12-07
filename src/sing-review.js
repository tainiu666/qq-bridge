import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

// 唱歌自审的 Node 侧封装：调 scripts/sing-review.py，把她的清唱和原唱干轨
// 放在同一时间轴上比，拿回 {score, verdict, pass, metrics, notes}。
//
// 这个环节存在的意义：模型听不到音频，提示词写「先自己听一下」只是空话。
// 把「听」变成可量化分数之后，singing.js 才有办法判断「这一遍要不要发」
// 以及「是不是该换成原唱音色重唱」。

const REVIEW_PY = process.env.SING_REVIEW_PY || process.env.SING_DEMUCS_PY || 'F:/tts/gsv/Scripts/python.exe';

/**
 * @param {{root: string, reference: string, generated: string, minScore?: number, segments?: number, timeoutMs?: number, onLog?: (m:string)=>void}} opts
 * @returns {Promise<{ok: boolean, score?: number, verdict?: string, pass?: boolean, metrics?: object, notes?: string[], error?: string}>}
 */
export function reviewSinging({ root, reference, generated, inst = '', minScore = 78, segments = 2, timeoutMs = 900000, onLog = () => {} } = {}) {
  return new Promise((resolve) => {
    const script = path.join(root, 'scripts', 'sing-review.py');
    if (!fs.existsSync(script)) return resolve({ ok: false, error: '找不到 scripts/sing-review.py' });
    if (!reference || !generated) return resolve({ ok: false, error: '缺少对比音频（原唱干轨或唱转产物）' });
    for (const f of [reference, generated]) {
      if (!fs.existsSync(f)) return resolve({ ok: false, error: '对比音频不存在：' + path.basename(f) });
    }
    const outJson = path.join(path.dirname(generated), 'review-' + Date.now() + '.json');
    const args = [script, '--ref', reference, '--gen', generated, '--json', outJson,
      '--min-score', String(minScore), '--segments', String(Math.max(1, Math.min(4, Number(segments) || 2)))];
    // 有伴奏就一起送进去：她和伴奏调不一致是最致命的听感问题，光比"她 vs 原唱"看不出来。
    if (inst && fs.existsSync(inst)) args.push('--inst', inst);
    const child = spawn(REVIEW_PY, args, { windowsHide: true, env: { ...process.env, PYTHONIOENCODING: 'utf-8' } });
    let out = '';
    let err = '';
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, timeoutMs);
    child.stdout.on('data', (b) => { out = (out + String(b)).slice(-4000); });
    child.stderr.on('data', (b) => { err = (err + String(b)).slice(-3000); });
    child.on('error', (e) => { clearTimeout(timer); resolve({ ok: false, error: '评分脚本起不来：' + String(e?.message ?? e) }); });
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
