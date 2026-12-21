import fs from 'node:fs';
import { randomUUID } from 'node:crypto';

// Never expose a work-in-progress WAV under a playable cache name.
export async function chooseVoiceTake({ outPath, body, policy, render, review, check, log }) {
  const retries = Number.isInteger(policy.retries) ? Math.max(0, Math.min(3, policy.retries)) : 2;
  const splits = ['cut2', 'cut5', 'cut3', 'cut0'].filter(s => s !== body.text_split_method);
  const files = [];
  let best, reason;
  try {
    for (let i = 0; i <= retries; i++) {
      const file = outPath + '.' + randomUUID() + '.part.wav';
      files.push(file);
      const params = i === 0 ? body : { ...body, text_split_method: splits[i - 1],
        temperature: Math.max(0.5, (body.temperature || 1) - 0.06 * i),
        top_k: Math.max(5, Math.round((body.top_k || 20) * (1 - 0.12 * i))),
        repetition_penalty: Math.min(1.6, (body.repetition_penalty || 1.15) + 0.05 * i) };
      let bytes;
      try { bytes = await render(params, file); }
      catch (error) {
        if (!i) throw error;
        log('[tts] 候选生成失败：' + error.message);
        continue;
      }
      let audio, checks;
      try {
        audio = await review(file);
        checks = audio.ok ? await check(file, audio) : { ok: false, reason: audio.summary || audio.verdict };
      } catch (error) {
        throw Object.assign(new Error('语音审核异常，已拦下不发送：' + error.message), { reviewBlocked: true });
      }
      if (!checks.ok) {
        reason = checks.reason;
        log('[tts] 第 ' + (i + 1) + ' 版未过：' + reason);
        continue;
      }
      const score = Number(audio.score) || 0;
      if (!best || score > best.score) best = { file, score, checks, bytes, params };
      if (!i || score >= 95) break;
    }
    if (!best) throw Object.assign(new Error('语音复核未通过（' + reason + '），已拦下不发送'), { reviewBlocked: true });
    fs.renameSync(best.file, outPath);
    return best;
  } finally {
    for (const file of files) try { fs.unlinkSync(file); } catch {}
  }
}
