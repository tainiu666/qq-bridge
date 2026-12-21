/**
 * 试听联合统计：纯函数，只依赖入参，不读写外部状态。
 * 复用 voice-tune-score.js 的 summarizeTakes / scoreTake。
 */
import { summarizeTakes, scoreTake } from './voice-tune-score.js';

const FIELDS = ['eres', 'cam', 'mos', 'coverage'];

function validateRows(rows) {
  if (!Array.isArray(rows) || rows.length === 0) {
    throw new TypeError('jointStats: rows must be a non-empty array');
  }
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    if (row === null || typeof row !== 'object' || Array.isArray(row)) {
      throw new TypeError(`jointStats: row[${i}] must be an object`);
    }
    if (typeof row.ok !== 'boolean') {
      throw new TypeError(`jointStats: row[${i}].ok must be a boolean`);
    }
    for (const key of FIELDS) {
      const value = row[key];
      if (typeof value !== 'number' || !Number.isFinite(value) || value < (key === 'mos' ? 1 : 0) || value > (key === 'mos' ? 5 : 1)) {
        throw new TypeError(`jointStats: row[${i}].${key} must be within its valid range`);
      }
    }
  }
}

/**
 * 计算联合统计。
 * identity 为每条声纹综合值 (2*eres+cam)/3 的均值，sd 为该综合值的总体标准差。
 * @param {Array<{ok:boolean, eres:number, cam:number, mos:number, coverage:number}>} rows
 */
export function jointStats(rows) {
  validateRows(rows);

  const summary = summarizeTakes(rows);
  const total = rows.length;
  let passed = 0;
  let minMos = Infinity;
  let sum = 0;
  const composites = new Array(total);

  for (let i = 0; i < total; i += 1) {
    const row = rows[i];
    if (scoreTake(row).eligible) passed += 1;
    if (row.mos < minMos) minMos = row.mos;
    const composite = (2 * row.eres + row.cam) / 3;
    composites[i] = composite;
    sum += composite;
  }

  const identity = sum / total;
  let squared = 0;
  for (let i = 0; i < total; i += 1) {
    const diff = composites[i] - identity;
    squared += diff * diff;
  }
  const sd = Math.sqrt(squared / total);

  return {
    ...summary,
    passed,
    total,
    minMos,
    identity,
    sd,
  };
}
