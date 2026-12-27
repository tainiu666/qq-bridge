// 上下文预算提醒的纯函数模块：只读任务字段，不联网、不访问配置。
export const TTL_MS = 10 * 60 * 1000;
export const BASE_DELAY_MS = 5 * 1000;
export const MAX_DELAY_MS = 30 * 1000;

const clampBlocks = (blocks) => {
  const n = Number.isFinite(blocks) ? Math.trunc(blocks) : 1;
  return Math.min(99, Math.max(1, n));
};

const isSeq = (n) => Number.isSafeInteger(n) && n > 0;

/**
 * 计算下一次自动提醒的时间点。
 * - 延迟按 blocks 线性延长（5s * blocks），最多 30s。
 * - attempts>=1、已过 TTL、或状态不是 waiting 时不再自动提醒。
 * - blocks>=3 时标记 final，仅再提醒一次。
 * @returns {{due:number, exhausted:boolean, final:boolean}}
 */
export function reviewBudget(task, now = Date.now()) {
  const t = task && typeof task === 'object' ? task : {};
  const blocks = clampBlocks(t.blocks);
  const anchor = Number.isFinite(t.updatedAt) ? t.updatedAt : t.at;
  const due = (Number.isFinite(anchor) ? anchor : now) + Math.min(BASE_DELAY_MS * blocks, MAX_DELAY_MS);
  const attempts = Number.isFinite(t.attempts) ? t.attempts : 0;
  const expired = !Number.isFinite(t.at) || now - t.at >= TTL_MS;
  const exhausted = attempts >= 1 || expired || t.status !== 'waiting';
  const final = !exhausted && blocks >= 3;
  return { due, exhausted, final };
}

/**
 * 生成简短中文提醒，仅引用序号，不拼接任何原文内容。
 * @returns {string}
 */
export function reviewHint(task) {
  const t = task && typeof task === 'object' ? task : {};
  const blocks = clampBlocks(t.blocks);
  const targetSeq = isSeq(t.targetSeq) ? t.targetSeq : '?';
  const updateSeq = isSeq(t.updateSeq) && isSeq(t.targetSeq) && t.updateSeq > t.targetSeq ? t.updateSeq : '?';
  const parts = [
    `请按 targetSeq=${targetSeq} 与 updateSeq=${updateSeq} 核对上下文，保留仍有效的部分，不要机械重发；`,
    `回执未确认、已答复、拒绝或撤回时都要放弃。`,
  ];
  if (blocks >= 3) parts.push('这是最后一次提醒，禁止循环。');
  return parts.join('');
}
