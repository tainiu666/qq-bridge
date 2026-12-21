/**
 * 参考音频片段排序：纯函数，只依赖入参，不读写外部状态、不做任何 IO。
 *
 * 过滤：结构/数值无效、非同一说话人（eres < 0.5）、重削波（clip > 0.05）、
 *       空文本、无浊音帧（voiced <= 0）、时间区间非法。
 * 打分（满分 100）：声纹 eres 45 + cam 20、自然度 mos 15、
 *       目标音高 f0 8、目标语速 cps 6、目标响度 rms 6。
 *       声纹与自然度合计 80 分，优先于目标匹配的 20 分。
 * 去重：按得分降序贪心选取，丢弃与已选片段区间重叠的候选。
 */

const MIN_ERES = 0.5;
const MAX_CLIP = 0.05;
const WEIGHTS = { eres: 45, cam: 20, mos: 15, f0: 8, cps: 6, rms: 6 };

const isFiniteNumber = (value) => typeof value === 'number' && Number.isFinite(value);
const clamp01 = (value) => Math.min(1, Math.max(0, value));

function isValidCandidate(row) {
  if (row === null || typeof row !== 'object' || Array.isArray(row)) return false;
  const numeric = ['start', 'end', 'eres', 'cam', 'mos', 'f0', 'cps', 'rms', 'voiced', 'clip'];
  for (const key of numeric) {
    if (!isFiniteNumber(row[key])) return false;
  }
  if (typeof row.text !== 'string' || row.text.trim() === '') return false;
  if (row.start < 0 || row.end <= row.start) return false;
  if (row.eres < 0 || row.eres > 1) return false;
  if (row.cam < 0 || row.cam > 1) return false;
  if (row.mos < 1 || row.mos > 5) return false;
  if (row.voiced < 0 || row.voiced > 1) return false;
  if (row.clip < 0 || row.clip > 1) return false;
  if (row.f0 <= 0 || row.cps <= 0) return false;
  // 不同人：声纹相似度不足。
  if (row.eres < MIN_ERES) return false;
  // 重削波：削波比例超过阈值。
  if (row.clip > MAX_CLIP) return false;
  // 无浊音帧的片段对参考选段没有价值。
  if (row.voiced <= 0) return false;
  return true;
}

function normalizeAnchor(anchor) {
  if (anchor === null || typeof anchor !== 'object' || Array.isArray(anchor)) return null;
  const { f0, cps, rms } = anchor;
  return {
    f0: isFiniteNumber(f0) && f0 > 0 ? f0 : null,
    cps: isFiniteNumber(cps) && cps > 0 ? cps : null,
    rms: isFiniteNumber(rms) ? rms : null,
  };
}

function scoreCandidate(row, anchor) {
  const eres = row.eres;
  const cam = row.cam;
  const mos = (row.mos - 1) / 4;

  // 音高按半音距离匹配，差一个八度归零。
  let f0Match = 0;
  if (anchor.f0 !== null) {
    const semitones = Math.abs(12 * Math.log2(row.f0 / anchor.f0));
    f0Match = clamp01(1 - semitones / 12);
  }
  // 语速按相对偏差匹配，偏差达到 100% 归零。
  let cpsMatch = 0;
  if (anchor.cps !== null) {
    cpsMatch = clamp01(1 - Math.abs(row.cps - anchor.cps) / anchor.cps);
  }
  // 响度按 dB 偏差匹配，偏差 12 dB 及以上归零。
  let rmsMatch = 0;
  if (anchor.rms !== null) {
    rmsMatch = clamp01(1 - Math.abs(row.rms - anchor.rms) / 12);
  }

  const raw = WEIGHTS.eres * eres
    + WEIGHTS.cam * cam
    + WEIGHTS.mos * mos
    + WEIGHTS.f0 * f0Match
    + WEIGHTS.cps * cpsMatch
    + WEIGHTS.rms * rmsMatch;
  return Math.round(clamp01(raw / 100) * 100 * 1e6) / 1e6;
}

const overlaps = (a, b) => a.start < b.end && b.start < a.end;

/**
 * 对候选项打分、过滤、按得分降序排列并压制重叠片段。
 * @param {Array<object>} candidates 候选片段数组
 * @param {{f0?:number, cps?:number, rms?:number}} anchor 目标音高/语速/响度
 * @returns {Array<object>} 新数组，元素为原候选字段加 score（0..100），按得分降序
 */
export function rankReferences(candidates, anchor) {
  if (!Array.isArray(candidates)) return [];
  const target = normalizeAnchor(anchor);
  const rows = [];
  for (let index = 0; index < candidates.length; index += 1) {
    const candidate = candidates[index];
    if (!isValidCandidate(candidate)) continue;
    const score = target === null
      ? scoreCandidate(candidate, { f0: null, cps: null, rms: null })
      : scoreCandidate(candidate, target);
    rows.push({ candidate, index, score });
  }

  rows.sort((a, b) => b.score - a.score || a.index - b.index);

  const kept = [];
  for (const row of rows) {
    if (kept.some((chosen) => overlaps(chosen.candidate, row.candidate))) continue;
    kept.push(row);
  }
  return kept.map(({ candidate, score }) => ({ ...candidate, score }));
}
