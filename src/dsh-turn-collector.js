// 纯回合收集器：在会话事件流里按 turn 汇总 assistant 文本。
// 不依赖网络、配置、文件或其它模块，便于离线测试与复用。

/** 把 turn 归一成字符串键：live 事件里可能是数字，快照重放里可能是字符串。 */
function turnKeyOf(turn) {
  return String(turn ?? '');
}

/** 只提取 ContentBlock[] 中的 text 块；异常结构按空文本处理。 */
function textOfMessage(message) {
  const content = message?.content;
  if (!Array.isArray(content)) return '';
  let text = '';
  for (const block of content) {
    if (block?.type === 'text' && typeof block.text === 'string') text += block.text;
  }
  return text;
}

/**
 * 稳定事件序号：有限数字与其十进制字符串视为同一序号（7 与 "7"）；
 * 纯空白字符串、非有限数字及其它类型视为无可靠标识，不参与去重。
 */
function seqKeyOf(event) {
  const seq = event?.seq;
  if (typeof seq === 'number') return Number.isFinite(seq) ? String(seq) : null;
  if (typeof seq === 'string') return seq.trim() === '' ? null : seq;
  return null;
}

/** 在会话事件流里收集一次 turn 的 assistant 文本（按 turn 分组）。 */
export function createTurnCollector() {
  // 键一律归一成 String(turn)：调用方 markTurnStarted / markTurnDelivered / 交付游标
  // 都按 String(turn) 比较，所有 set/get/delete/has 必须共用同一个归一函数。
  const turns = new Map(); // String(turn) -> { text, seenSeqs }
  return {
    /** 处理一条 session/event，返回该事件是否终结了一个 turn（此时可取最终文本）。 */
    push(event) {
      if (!event || typeof event !== 'object') return null;
      const type = event.type;
      if (type === 'turn/start') {
        const tk = turnKeyOf(event.data?.turn);
        // 重连快照会重复 turn/start：同 turn 已有进度时保留已收文本与去重记录。
        if (!turns.has(tk)) turns.set(tk, { text: '', seenSeqs: new Set() });
        return null;
      }
      if (type === 'assistant/chunk') {
        // 忽略流式分块：assistant/message 携带同一内容的完整组装文本，
        // 两者都累加会导致回复文本翻倍（曾因此把「收到」发成「收到收到」）。
        return null;
      }
      if (type === 'assistant/message') {
        const t = turns.get(turnKeyOf(event.data?.turn));
        if (!t) return null;
        // 畸形 message（缺 content / content 不是数组）不占去重键，允许同 seq 重放修复。
        if (!Array.isArray(event.data?.message?.content)) return null;
        const seqKey = seqKeyOf(event);
        if (seqKey !== null) {
          // 只按稳定 seq 去重：不同 seq 的同文消息必须保留，不能被内容比较误吞。
          if (t.seenSeqs.has(seqKey)) return null;
          t.seenSeqs.add(seqKey);
        }
        // 无 seq / 不可靠 seq：保留旧行为，直接追加。
        t.text += textOfMessage(event.data?.message);
        return null;
      }
      if (type === 'turn/end') {
        const tk = turnKeyOf(event.data?.turn);
        const t = turns.get(tk);
        // 无论结束事件是否异常，都释放该 turn 的文本与去重记录。
        turns.delete(tk);
        if (!t) return null;
        // 对外结构不变：仍回原始的 event.data.turn，调用方本来就按 String(turn) 归一。
        return { turn: event.data?.turn, reason: event.data?.reason, text: t.text };
      }
      return null;
    },
    has(turn) {
      return turns.has(turnKeyOf(turn));
    },
    /** 当前仍在跟踪（有 start 无 end）的回合数。供调用方判断 collector 是否已成空壳。 */
    size() {
      return turns.size;
    }
  };
}
