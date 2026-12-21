// Keep quality and identity separate: a cleaner melody cannot compensate for a wrong voice.
export function assessSong(review, similarity, { minScore, pitchShift = 0, minSpeakerSim = 0.35 }) {
  if (!review?.ok) return review;
  const notes = [...(review.notes || [])];
  const metrics = { ...review.metrics, speakerSimilarity: similarity, minSpeakerSim };
  const issues = [];
  if (!Number.isFinite(similarity) || similarity < minSpeakerSim) issues.push('目标声纹未通过，分数 ' + (similarity ?? '不可用'));
  if (!(metrics.pitchHit >= 0.5)) issues.push('音准命中不足 50%');
  if (!(metrics.voicingIou >= 0.5)) issues.push('演唱与原曲发声时间重合不足 50%');
  if (!Number.isFinite(metrics.globalShiftCents) || Math.abs(metrics.globalShiftCents - pitchShift * 100) > 150) issues.push('实际调性偏离计划超过 1.5 个半音');
  return { ...review, minScore, metrics, notes: [...issues, ...notes],
    pass: review.pass === true && review.score >= minScore && !issues.length };
}

export async function chooseSongTake({ initial, audit, repair, retry, original, voice, onLog }) {
  let best = { produced: initial, review: await audit(initial), voice };
  let attempts = 1;
  const history = [];
  for (const [kind, make] of [['local', repair], ['retry', retry], ['original', original]]) {
    if (!best.review?.ok || best.review.pass || !make) break;
    try {
      const candidate = await make();
      if (!candidate) continue;
      attempts++;
      const review = await audit(candidate, kind);
      history.push({ kind, score: review?.score, pass: review?.pass, error: review?.error });
      if (review?.ok && (review.pass || (kind !== 'original' && review.score > best.review.score))) {
        best = { produced: candidate, review, voice: kind === 'original' ? '原唱克隆' : voice };
      }
    } catch (error) {
      onLog('[sing] ' + kind + ' 重唱未完成：' + error.message);
      history.push({ kind, error: String(error.message).slice(0, 140) });
    }
  }
  if (best.review && history.length) best.review.retry = history;
  return { ...best, attempts };
}
