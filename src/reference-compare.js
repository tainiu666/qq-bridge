/**
 * 参考音对比：纯函数，仅依赖入参，不做任何 IO。
 *
 * 输入每项 {variant,sentence,eres,cam,mos,coverage,ok}：
 *   variant 0 为基准，1 起为候选；sentence 0/1 为筛选句，2/3 为留验句。
 * 打分复用 voice-tune-score.js 的 summarizeTakes。
 */
import { summarizeTakes } from './voice-tune-score.js';

const EPS = 1e-9;
const ALL_SENTENCES = [0, 1, 2, 3];
const TRAIN_SENTENCES = [0, 1];
const VALIDATION_SENTENCES = [2, 3];

function doubleVoiceprint(summary) {
  return (2 * summary.eres + summary.cam) / 3;
}

function collectByVariant(rows) {
  if (!Array.isArray(rows)) throw new TypeError('rows 必须是数组');
  const variants = new Map();
  for (const row of rows) {
    if (row === null || typeof row !== 'object' || Array.isArray(row)) {
      throw new TypeError('试听记录必须是对象');
    }
    const { variant, sentence } = row;
    if (!Number.isInteger(variant) || variant < 0) {
      throw new Error(`variant 非法: ${variant}`);
    }
    if (!Number.isInteger(sentence) || !ALL_SENTENCES.includes(sentence)) {
      throw new Error(`sentence 非法: ${sentence}`);
    }
    if (!variants.has(variant)) variants.set(variant, new Map());
    const sentences = variants.get(variant);
    if (sentences.has(sentence)) {
      throw new Error(`variant ${variant} 的 sentence ${sentence} 重复`);
    }
    sentences.set(sentence, row);
  }
  if (!variants.has(0)) throw new Error('缺少基准 variant 0');
  for (const [variant, sentences] of variants) {
    for (const sentence of ALL_SENTENCES) {
      if (!sentences.has(sentence)) {
        throw new Error(`variant ${variant} 缺少 sentence ${sentence}`);
      }
    }
  }
  return variants;
}

/**
 * 对比参考音与候选音。
 * @param {Array<{variant:number,sentence:number,eres:number,cam:number,mos:number,coverage:number,ok:boolean}>} rows
 * @returns {{selected:number, nominee:number|null, groups:Array<{variant:number, train:object, validation:object, all:object}>}}
 */
export function compareReferences(rows) {
  const variants = collectByVariant(rows);
  const order = [...variants.keys()].sort((a, b) => a - b);
  const groups = order.map((variant) => {
    const sentences = variants.get(variant);
    const pick = (list) => list.map((sentence) => sentences.get(sentence));
    return {
      variant,
      train: summarizeTakes(pick(TRAIN_SENTENCES)),
      validation: summarizeTakes(pick(VALIDATION_SENTENCES)),
      all: summarizeTakes(pick(ALL_SENTENCES)),
    };
  });
  const byVariant = new Map(groups.map((group) => [group.variant, group]));
  const baseline = byVariant.get(0);

  // 前两句：合格、双声纹综合提升、分数提升，取其中分数最高者。
  let nominee = null;
  let bestScore = -Infinity;
  for (const group of groups) {
    if (group.variant === 0) continue;
    const { train } = group;
    if (!train.eligible) continue;
    if (!(doubleVoiceprint(train) > doubleVoiceprint(baseline.train) + EPS)) continue;
    if (!(train.score > baseline.train.score + EPS)) continue;
    const better = train.score > bestScore + EPS
      || (Math.abs(train.score - bestScore) <= EPS && nominee !== null && group.variant < nominee);
    if (better) {
      bestScore = train.score;
      nominee = group.variant;
    }
  }

  // 后两句与四句汇总的门槛；任一未过则保留基准。
  let selected = 0;
  if (nominee !== null) {
    const group = byVariant.get(nominee);
    const validation = group.validation;
    const all = group.all;
    const passed = validation.eligible
      && doubleVoiceprint(validation) >= doubleVoiceprint(baseline.validation) - EPS
      && all.eres >= baseline.all.eres - EPS
      && all.cam >= baseline.all.cam - EPS
      && all.mos >= baseline.all.mos - 0.05 - EPS
      && all.coverage >= baseline.all.coverage - EPS;
    if (passed) selected = nominee;
  }

  return { selected, nominee, groups };
}

export default compareReferences;
