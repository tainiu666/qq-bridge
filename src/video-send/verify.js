import { confirmedMessageId } from '../video-delivery.js';
import { isQqEmptyReceipt } from './receipt.js';

// 第二次提交后只能只读复核。即使历史暂时为空，也绝不再授权提交。
export async function inspectAfterRetry({ read, guard, onQuiet, delay = ms => new Promise(resolve => setTimeout(resolve, ms)), ...context }) {
  async function inspect() {
    guard();
    const rows = await read(context.group, context.started);
    guard();
    return inspectMediaHistory(rows, { ...context, now: Date.now() });
  }
  try {
    await delay(4000);
    let state = await inspect();
    // 复用自动视频本来就要发的结束提示，不另发探测消息。
    if (state === 'waiting' && ((!onQuiet && context.media === 'image') ||
        (onQuiet && await onQuiet(context.media, 'afterRetry')))) {
      await delay(1500);
      state = await inspect();
    }
    if (state === 'possible') return '疑似已送达';
    return state.startsWith('[') ? '暂未见本号媒体' : '历史不足';
  } catch { return '无法读取历史'; }
}

// 群历史可能有延迟、撤回、分页截断。只接受发送前后都有消息的连续区间。
export function inspectMediaHistory(rows, { group, self, started, ended, now, media = "video", priorImages }) {
  if (!Array.isArray(rows) || !rows.length || !self || !started || ended < started || now < ended) return 'unknown';
  const from = Math.floor(started / 1000) - 3;
  const to = Math.floor(ended / 1000) + 2;
  const list = [];
  for (const m of rows) {
    const seq = Number(m?.message_seq), at = Number(m?.time);
    const author = String(m?.user_id ?? m?.sender?.user_id ?? '');
    if (m?.message_type !== 'group' || String(m.group_id) !== String(group)
        || !Number.isSafeInteger(seq) || seq <= 0 || !Number.isSafeInteger(at) || at <= 0
        || at > Math.floor(now / 1000) + 2 || !/^[1-9]\d*$/.test(author)
        || (m.sender?.user_id != null && String(m.sender.user_id) !== author)
        || confirmedMessageId(m) === null) return 'unknown';
    if (author === String(self) && at >= from) {
      if (!Array.isArray(m.message) || !m.message.length) return 'unknown';
      // 仅凭时间和发送人无法把其他媒体认作本次成功。疑似送达也不重发。
      const priorImage = media === 'image' && at <= Math.floor(started / 1000) && priorImages?.has(String(m.message_id));
      if (!priorImage && m.message.some(s => s?.type === media)) return 'possible';
      if (m.message.some(s => !['text', 'at', 'reply', 'face', 'image', 'video'].includes(s?.type))
          || (media === 'image' ? !priorImage && /\[CQ:image\b/i.test(m.raw_message || '') : /\[CQ:video\b/i.test(m.raw_message || ''))) return 'unknown';
    }
    list.push({ seq, at, id: String(m.message_id) });
  }
  list.sort((a, b) => a.seq - b.seq);
  if (list.some((m, i) => i && m.at < list[i - 1].at)) return 'unknown';
  const first = list.findLastIndex(m => m.at < from);
  if (first < 0) return 'unknown';
  for (let i = first + 1; i < list.length; i++) {
    if (list[i].seq !== list[i - 1].seq + 1) return 'unknown';
  }
  const last = list.findIndex(m => m.at >= to);
  if (last <= first) return 'waiting';
  return JSON.stringify(list.slice(first, last + 1));
}

export async function checkGroupMedia({ delivery, media, priorImages, group, self, started, ended, read, guard, onQuiet,
  delay = ms => new Promise(resolve => setTimeout(resolve, ms)), clock = Date.now }) {
  if (!self || !started || !read) return 'unknown';
  // 超时、断线、异步受理可能仍在发送。即使历史暂时为空也不能重试。
  // 「QQ 空回执（缺 sequence）」的判定与 receipt.js 同源：有 wording 的 no message receipt，
  // 或旧网关只带 retcode=100 无文案的形态，都算缺回执，可在覆盖时段后重试一次。
  const missingSequence = isQqEmptyReceipt(delivery);
  let prior;
  try {
    // 自动任务可复用原有的未确认提示。提示本身不是未送达证据，仍需两次独立读取。
    const waits = onQuiet ? [0, 4000, 8000, 4000, 4000, 4000] : [0, 4000, 8000, 20000, 4000, 4000];
    for (const [index, ms] of waits.entries()) {
      if (ms) await delay(prior ? 4000 : ms);
      guard();
      const rows = await read(group, started);
      guard();
      const result = inspectMediaHistory(rows, { media, priorImages, group, self, started, ended, now: clock() });
      if (result === 'possible' || result === 'unknown') return result;
      if (!missingSequence) return 'unknown';
      if (prior) return prior === result ? 'absent' : 'unknown';
      if (result !== 'waiting') prior = result;
      else if (index === 2 && onQuiet) await onQuiet(media);
    }
  } catch { return 'unknown'; }
  return 'unknown';
}