import { confirmedMessageId } from './video-delivery.js';
import { looksLikeUnknownSendError } from './media-delivery.js';

export function songReceiptPending(body) {
  if (body?.status === 'async' || body?.retcode === 1) return true;
  if (body?.status === 'failed' || (Number.isInteger(body?.retcode) && body.retcode !== 0)) return false;
  return body?.status !== 'ok' || body?.retcode !== 0 || confirmedMessageId(body.data) === null;
}

export function songReviewWarning({ review } = {}) {
  if (review?.ok === false) {
    return '没发出去：这轮自审没跑起来（' + String(review.error || '审核脚本异常').slice(0, 80) + '），无法确认唱得怎么样。';
  }
  if (review && (review.ok !== true || review.pass !== true || !Number.isFinite(review.score) || review.score < (review.minScore ?? 78))) {
    return '没发出去：审核未通过，' + (review.score ?? '未知') + ' 分，' + (review.notes?.[0] || '唱转没成形') + '。';
  }
  return '';
}

// 工具调用和后台唱歌共用分段发送。每首只预留一次额度，只有确认送达才扣除。
export async function sendSongSegments(key, info, {
  reserve, send, assertAllowed, pause = () => new Promise(resolve => setTimeout(resolve, 6000))
}) {
  const segments = info.segments?.length && Array.isArray(info.segments) ? info.segments : [info];
  assertAllowed();
  const finish = reserve(key, segments.length);
  const sent = [];
  let landed = 0;
  let unconfirmed = 0;
  try {
    for (const [i, segment] of segments.entries()) {
      if (i) await pause();
      assertAllowed();
      const row = { index: i + 1, name: segment.name };
      try {
        const result = await send(key, segment.name, {
          label: '[唱歌 ' + (i + 1) + '/' + segments.length + ']', skipBudget: true, beforePosting: assertAllowed
        });
        const id = confirmedMessageId({ message_id: result?.messageId });
        if (id !== null && result?.sendStatus !== 'unconfirmed') {
          landed++;
          sent.push({ ...row, seconds: segment.seconds, messageId: id, detail: result.detail });
          continue;
        }
      } catch (error) {
        assertAllowed();
        if (!looksLikeUnknownSendError(error)) {
          sent.push({ ...row, error: String(error?.message ?? error) });
          continue;
        }
      }
      unconfirmed++;
      sent.push({ ...row, sendStatus: 'unconfirmed', error: 'QQ 回执未确认，请先核对消息，不要重发' });
    }
    return { sent, landed, unconfirmed, cancelled: false };
  } catch (error) {
    // 已交付的分段必须随取消结果返回，避免调用方把整首当作从未发送。
    if (!sent.length) throw error;
    return { sent, landed, unconfirmed, cancelled: true };
  } finally {
    finish(landed > 0);
  }
}

// 独立于 TTS 的串行队列。清空时令在途任务失效，等待当前合成退出再启动下一首。
export function createSingOutbox({ authorized, render, deliver, notify, record, log }) {
  const queue = [];
  const stats = { done: 0, failed: 0, unconfirmed: 0, lastError: '' };
  let generation = 0;
  let running = null;

  async function processJob(job) {
    const allowed = () => job.generation === generation && authorized(job);
    const check = () => {
      if (!allowed()) throw new Error('唱歌任务已失效');
    };
    const start = Date.now();
    const event = { ev: 'sing', key: job.key, source: job.source.slice(0, 80) };
    try {
      check();
      await notify(job.key, '在录了，等我一会…').catch(() => {});
      check();
      const info = await render(job.source);
      check();
      const warning = songReviewWarning(info);
      if (warning) throw new Error(warning);
      const { sent, landed, unconfirmed, cancelled } = await deliver(job.key, info, check);
      Object.assign(event, { segs: sent.length, landed, unconfirmed });
      if (cancelled) {
        record({ ...event, ms: Date.now() - start, cancelled, ok: false });
        return;
      }
      if (unconfirmed) stats.unconfirmed++;
      if (!landed && !unconfirmed) throw new Error(sent[0]?.error || '唱完了但一段都没发出去');
      if (landed) stats.done++;
      log('[sing] 已确认 ' + landed + '/' + sent.length + ' 段，待核对 ' + unconfirmed + ' 段');
      record({ ...event, ms: Date.now() - start, ok: landed === sent.length });
      if (allowed() && unconfirmed) await notify(job.key, '有 ' + unconfirmed + ' 段唱歌回执未确认，请先核对消息。').catch(() => {});
    } catch (error) {
      if (!allowed()) return;
      stats.failed++;
      stats.lastError = String(error?.message || error).slice(0, 160);
      log('[sing] 队列失败 ' + job.key + '：' + stats.lastError);
      record({ ...event, ms: Date.now() - start, ok: false, err: stats.lastError });
      await notify(job.key, '这首没唱成：' + stats.lastError.slice(0, 60)).catch(() => {});
    }
  }

  function drain() {
    if (running) return;
    running = Promise.resolve().then(async () => {
      while (queue.length) await processJob(queue.shift());
    }).finally(() => {
      running = null;
      if (queue.length) drain();
    });
  }

  return {
    enqueue(key, sources, identity) {
      const source = Array.isArray(sources) ? String(sources[0] || '').trim() : '';
      if (!source) return 0;
      queue.push({ ...identity, key, source, generation });
      drain();
      return 1;
    },
    clear() { generation++; queue.length = 0; },
    get busy() { return running !== null; },
    snapshot: () => ({ pending: queue.length, busy: running !== null, ...stats }),
    async idle() { while (running) await running; }
  };
}
