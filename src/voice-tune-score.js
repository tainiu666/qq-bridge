/**
 * 语音试听打分：纯函数，只依赖入参，不读写外部状态。
 *
 * 打分权重：eres 40、cam 20、coverage 20、mos 20。
 * eres、cam、coverage 按 0..1 直接归一化；mos 按 1..5 线性映射到 0..1。
 */

const CHECKS = [
  { key: 'eres', min: 0, max: 1, pass: 0.5 },
  { key: 'cam', min: 0, max: 1, pass: 0.35 },
  { key: 'coverage', min: 0, max: 1, pass: 0.7 },
  { key: 'mos', min: 1, max: 5, pass: 2.7 },
];

const WEIGHTS = { eres: 40, cam: 20, coverage: 20, mos: 20 };

function evaluate(row) {
  const values = { eres: 0, cam: 0, coverage: 0, mos: 0 };
  if (row === null || typeof row !== 'object' || Array.isArray(row)) {
    return { eligible: false, score: 0, reasons: ['row_invalid'], usable: false, values };
  }

  const reasons = [];
  let usable = true;
  for (const { key, min, max, pass } of CHECKS) {
    const value = row[key];
    if (value === undefined) {
      reasons.push(`${key}_missing`);
      usable = false;
    } else if (typeof value !== 'number' || !Number.isFinite(value)) {
      reasons.push(`${key}_not_finite`);
      usable = false;
    } else if (value < min || value > max) {
      reasons.push(`${key}_out_of_range`);
      usable = false;
    } else {
      values[key] = value;
      if (value < pass) reasons.push(`${key}_below_threshold`);
    }
  }

  if (typeof row.ok !== 'boolean') {
    reasons.push('ok_missing');
    usable = false;
  } else if (!row.ok) {
    reasons.push('ok_failed');
  }

  // 缺字段或非法数值的试听不可用：没有完整分数，也不参与汇总均值。
  if (!usable) {
    for (const { key } of CHECKS) values[key] = 0;
    return { eligible: false, score: 0, reasons, usable: false, values };
  }

  const mos = (values.mos - 1) / 4;
  const raw = WEIGHTS.eres * values.eres
    + WEIGHTS.cam * values.cam
    + WEIGHTS.coverage * values.coverage
    + WEIGHTS.mos * mos;
  const score = Math.min(100, Math.max(0, raw));
  return { eligible: reasons.length === 0, score, reasons, usable: true, values };
}

/**
 * 对一条试听打分。
 * @param {{eres:number, cam:number, mos:number, coverage:number, ok:boolean}} row
 * @returns {{eligible:boolean, score:number, reasons:string[]}}
 */
export function scoreTake(row) {
  const { eligible, score, reasons } = evaluate(row);
  return { eligible, score, reasons };
}

/**
 * 汇总同一组试听：每条都合格才算组合格，各项返回可用行的均值。
 * 空组、非数组或全为不可用行时视为不合格，各项为 0；不可用的行不计入均值。
 * @param {Array<{eres:number, cam:number, mos:number, coverage:number, ok:boolean}>} rows
 * @returns {{eligible:boolean, score:number, eres:number, cam:number, mos:number, coverage:number}}
 */
export function summarizeTakes(rows) {
  const list = Array.isArray(rows) ? rows : [];
  if (list.length === 0) {
    return { eligible: false, score: 0, eres: 0, cam: 0, mos: 0, coverage: 0 };
  }

  const total = { score: 0, eres: 0, cam: 0, coverage: 0, mos: 0 };
  let eligible = true;
  let count = 0;
  for (const row of list) {
    const result = evaluate(row);
    if (!result.eligible) eligible = false;
    if (!result.usable) continue;
    count += 1;
    total.score += result.score;
    for (const { key } of CHECKS) total[key] += result.values[key];
  }

  if (count === 0) {
    return { eligible: false, score: 0, eres: 0, cam: 0, mos: 0, coverage: 0 };
  }
  return {
    eligible,
    score: total.score / count,
    eres: total.eres / count,
    cam: total.cam / count,
    mos: total.mos / count,
    coverage: total.coverage / count,
  };
}
