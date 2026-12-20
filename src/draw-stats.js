import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { isCloudDrawing, temporaryCloudFailure } from './draw-gate.js';

const LOCAL = new Set(['mcp__comfy__comfy_draw', 'mcp__comfy__comfy_repair_hands']);
const channels = tool => LOCAL.has(tool) ? 'local' : isCloudDrawing(tool) ? 'cloud' : null;

// 统计状态白名单（含后续新增的 timeout_reconciled / identity / cloud_qa）。
// 注意：判定闸门的可发状态仍只有 PASS/WARN/NEED_EYES/FAIL，这里只是统计口径。
export const DRAW_STATUSES = Object.freeze([
  'PASS', 'WARN', 'NEED_EYES', 'unchecked', 'technical', 'low_saturation', 'timeout',
  'timeout_reconciled', 'qa_fail', 'qa_unknown', 'fidelity', 'offline', 'oom', 'error',
  'identity', 'cloud_qa',
]);
const DRAW_STATUS_SET = new Set(DRAW_STATUSES);

const FAILURE_CAUSES = Object.freeze({
  low_saturation: '低饱和', technical: '技术自检', qa_fail: '总检未过', qa_unknown: '总检无结果',
  fidelity: '保真', timeout: '超时', timeout_reconciled: '超时', offline: '连接', oom: '显存不足',
  identity: '身份一致性', cloud_qa: '云端质检', unchecked: '未自检', error: '其他',
});

// Never persist arbitrary tool output from successful calls (paths, prompts, preview).
export function drawResultFields(tool, text, elapsedMs) {
  if (!channels(tool)) return {};
  const draw = { elapsedMs };
  if (LOCAL.has(tool) && typeof text === 'string') {
    const line = text.match(/^DRAW (.+)$/m)?.[1] || '';
    for (const [, key, value] of line.matchAll(/(?:^| )(\w+)=([^ ]+)/g)) {
      if (/^(tries|seed|checkMs|queueMs|executionMs|qaMs|totalMs|colorRetry|steps|loras)$/.test(key)
          && /^\d{1,16}$/.test(value)) draw[key] = Number(value);
      if (key === 'scores' && /^(?:\d{1,3}(?:\.\d)?|-)(?:\/(?:\d{1,3}(?:\.\d)?|-)){0,2}$/.test(value)) draw.scores = value;
      if (key === 'size' && /^\d{1,5}x\d{1,5}$/.test(value)) draw.size = value;
      if (key === 'style' && /^(standard|monochrome|soft|low_key)$/.test(value)) draw.style = value;
      if (key === 'engine' && /^(flow|hq2|hand)$/.test(value)) draw.engine = value;
      if (key === 'base' && /^(illustrious|qwen21)$/.test(value)) draw.base = value;
      if (key === 'status' && DRAW_STATUS_SET.has(value)) draw.status = value;
    }
  }
  return { draw };
}

export function summarizeDraws(events) {
  const pending = new Map();
  const rows = { local: [], cloud: [] };
  for (const item of events) {
    const channel = channels(item?.tool);
    const at = Date.parse(item?.ts || item?.time);
    if (!channel || !Number.isFinite(at)) continue;
    const key = JSON.stringify([item.sessionId, item.key, item.tool]);
    if (item.type === 'call') {
      // Historical rows have no call IDs. Do not invent timings for overlapping calls.
      const prev = pending.get(key);
      pending.set(key, { at: prev ? null : at, count: (prev?.count || 0) + 1 });
      continue;
    }
    if (item.type !== 'result' || typeof item.ok !== 'boolean') continue;
    const start = pending.get(key);
    if (start && --start.count === 0) pending.delete(key);
    const ms = item.draw?.elapsedMs ?? (start?.at != null ? at - start.at : null);
    const status = item.draw?.status;
    const cause = item.ok ? null : channel === 'cloud' ? (temporaryCloudFailure(item.error) ? '云端临时不可用' : '其他')
      : (Object.hasOwn(FAILURE_CAUSES, status) ? FAILURE_CAUSES[status] : undefined)
        || (/饱和度 [\d.]+，检查是否/.test(item.error) ? '低饱和' : '其他');
    rows[channel].push({ at, ms, cause, status });
  }
  return Object.entries(rows).map(([channel, all]) => {
    const recent = all.slice(-50);
    const times = recent.map(x => x.ms).filter(t => Number.isFinite(t) && t >= 0 && t <= 3600000).sort((a,b) => a-b);
    const failed = recent.filter(x => x.cause);
    const failures = Object.create(null);
    for (const { cause } of failed) failures[cause] = (failures[cause] || 0) + 1;
    return { channel, total: recent.length, ok: recent.length - failed.length, failures,
      needsReview: recent.filter(x => x.status === 'NEED_EYES').length,
      lastFailure: failed.at(-1)?.at, timed: times.length,
      meanMs: times.length ? Math.round(times.reduce((a,b) => a+b, 0) / times.length) : null,
      p95Ms: times[Math.ceil(times.length * .95) - 1] ?? null };
  });
}

export async function readDrawStats(root) {
  const file = path.join(root, 'state', 'tool-calls.jsonl');
  const logs = await Promise.all([file + '.1', file].map(p => readFile(p, 'utf8').catch(() => '')));
  const events = [];
  for (const log of logs) {
    for (const line of log.split('\n')) {
      if (!/comfy_draw|comfy_repair_hands|generate_images?|edit_image/.test(line)) continue;
      try { events.push(JSON.parse(line)); } catch { /* incomplete tail */ }
    }
  }
  return summarizeDraws(events);
}
