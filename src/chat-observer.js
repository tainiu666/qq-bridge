import { createChatLatency } from './chat-latency.js';

// 只在本进程聚合，跨重启不推算耗时。无明确回复目标的群消息不能猜成已回答。
const latency = createChatLatency({ ttlMs: 60 * 60 * 1000 });
const latestPrivate = new WeakMap();
export const chatLatency = {
  mark(key, seq, stage, state) {
    if (!Number.isSafeInteger(seq) || seq < 1) return;
    if (stage === 'dispatched' && state && key.startsWith('private:')) {
      latestPrivate.set(state, seq);
    }
    latency.mark(key, seq, stage);
  },
  target(key, audience, getState) {
    if (audience?.seq) return audience.seq;
    if (!key.startsWith('private:')) return null;
    return audience?.targetSeq ?? latestPrivate.get(getState?.(key));
  },
  summary: latency.summary
};
