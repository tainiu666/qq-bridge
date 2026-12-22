// 消息投递游标（从 bridge.js 的 delivery-cursors 段抽离）。
// 记录每个会话已交付/在途的回合与事件序号、工具待发送状态以及失败重试队列；
// 重启后据此决定哪些回合可以补发。读写全部通过注入依赖完成，便于隔离测试。

export function createMessageCursors({ file, reverse, readJsonSafe, atomicWriteJson, log }) {
  const deliveryCursors = new Map();
  const deliveryRetryLimit = 20;
  // 启动早期 mux 快照可能先于 refreshMode 到达；此时 currentMode 还是初始值 'chat'，
  // 不能拿它判断是否补发（实际可能是 reserved2，补发会把内部文本当普通回复发出去）。
  const pendingDeliveryReplays = new Map(); // sessionId -> records[]
  const deliveryLocks = new Map(); // sessionId -> Promise：快照补发和实时事件在同一会话内有序处理

  const eventSeq = (value) => {
    if (value === null || value === undefined || value === '') return -1;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : -1;
  };

  /** 同一会话的实时事件和补发共用交付游标。 */
  function runWithDeliveryLock(sessionId, task) {
    const previous = deliveryLocks.get(sessionId) ?? Promise.resolve();
    const run = previous.catch(() => {}).then(task);
    let tail;
    tail = run.catch(() => {}).finally(() => {
      if (deliveryLocks.get(sessionId) === tail) deliveryLocks.delete(sessionId);
    });
    deliveryLocks.set(sessionId, tail);
    return run;
  }

  function loadDeliveryCursors() {
    const raw = readJsonSafe(file, null);
    const sessions = raw?.sessions;
    if (!sessions || typeof sessions !== 'object' || Array.isArray(sessions)) return;
    for (const [sessionId, value] of Object.entries(sessions)) {
      if (!sessionId || !value || typeof value !== 'object') continue;
      const deliveredTurn = typeof value.deliveredTurn === 'string' ? value.deliveredTurn : '';
      const inflightTurn = typeof value.inflightTurn === 'string' ? value.inflightTurn : '';
      const deliveredSeq = eventSeq(value.deliveredSeq);
      const inflightSeq = eventSeq(value.inflightSeq);
      const retryTurns = new Set(Array.isArray(value.retryTurns)
        ? value.retryTurns.filter(turn => typeof turn === 'string' && turn).slice(-deliveryRetryLimit) : []);
      if (deliveredTurn || inflightTurn || deliveredSeq >= 0 || inflightSeq >= 0 || retryTurns.size) {
        const pendingSends = Array.isArray(value.pendingSends) ? value.pendingSends.filter(id => typeof id === 'string') : [];
        deliveryCursors.set(sessionId, { deliveredTurn, deliveredSeq, inflightTurn, inflightSeq, retryTurns,
          sentByTool: Boolean(inflightTurn && value.sentByTool === true), pendingSends });
      }
    }
  }

  function saveDeliveryCursors() {
    const sessions = {};
    for (const [sessionId, value] of deliveryCursors) {
      if (!reverse.has(sessionId)) continue;
      if (!value.deliveredTurn && !value.inflightTurn && value.deliveredSeq < 0 && value.inflightSeq < 0 && !value.retryTurns?.size) continue;
      sessions[sessionId] = {
        ...(value.deliveredTurn ? { deliveredTurn: value.deliveredTurn } : {}),
        ...(value.deliveredSeq >= 0 ? { deliveredSeq: value.deliveredSeq } : {}),
        ...(value.inflightTurn ? { inflightTurn: value.inflightTurn } : {}),
        ...(value.inflightTurn && value.sentByTool ? { sentByTool: true } : {}),
        ...(value.inflightTurn && value.pendingSends?.length ? { pendingSends: value.pendingSends } : {}),
        ...(value.inflightSeq >= 0 ? { inflightSeq: value.inflightSeq } : {}),
        ...(value.retryTurns?.size ? { retryTurns: [...value.retryTurns] } : {})
      };
    }
    try {
      atomicWriteJson(file, { version: 1, sessions });
      return true;
    } catch (error) {
      // 写不进去只影响「极端时可能重复补发一次」，不能影响主链路。
      log?.(`交付游标写入失败（重连补发可能重复一次）：${error?.message ?? error}`);
      return false;
    }
  }

  function markTurnStarted(sessionId, turn, seq) {
    if (!sessionId || !turn) return;
    const value = String(turn);
    const seqValue = eventSeq(seq);
    const current = deliveryCursors.get(sessionId) ?? { deliveredTurn: '', deliveredSeq: -1, inflightTurn: '', inflightSeq: -1 };
    if (current.inflightTurn === value && current.inflightSeq === seqValue) return;
    if (current.inflightTurn !== value) {
      delete current.sentByTool;
      delete current.pendingSends;
    }
    current.inflightTurn = value;
    current.inflightSeq = seqValue;
    deliveryCursors.set(sessionId, current);
    saveDeliveryCursors();
  }

  function markTurnDelivered(sessionId, turn, seq, { advanceAnchor = true } = {}) {
    if (!sessionId || !turn) return;
    const value = String(turn);
    const seqValue = eventSeq(seq);
    const current = deliveryCursors.get(sessionId) ?? { deliveredTurn: '', deliveredSeq: -1, inflightTurn: '', inflightSeq: -1 };
    const currentSeq = eventSeq(current.deliveredSeq);
    const nextSeq = advanceAnchor ? Math.max(currentSeq, seqValue) : currentSeq;
    // 较早的失败回合补发后只清除重试标记，保留已交付水位。
    const advanceTurn = advanceAnchor && (currentSeq < 0 || seqValue >= currentSeq);
    const wasRetry = current.retryTurns?.delete(value);
    const changed = wasRetry || (advanceTurn && current.deliveredTurn !== value)
      || nextSeq !== currentSeq
      || (current.inflightTurn === value);
    if (!changed) return;
    if (advanceTurn) current.deliveredTurn = value;
    current.deliveredSeq = nextSeq;
    if (current.inflightTurn === value) {
      current.inflightTurn = '';
      delete current.sentByTool;
      delete current.pendingSends;
      // 【2026-11-18 修·P2】原来只清 turn、不清 seq：落盘会留下「inflightSeq 有值但 inflightTurn 为空」
      // 的陈旧锚点，在缺 deliveredSeq 的旧游标上会让 replayCompletedTurns 把已交付回合再发一遍。
      current.inflightSeq = -1;
    }
    deliveryCursors.set(sessionId, current);
    saveDeliveryCursors();
  }

  function forgetDeliveryCursor(sessionId) {
    if (!sessionId) return;
    pendingDeliveryReplays.delete(sessionId);
    if (deliveryCursors.delete(sessionId)) saveDeliveryCursors();
  }

  function markTurnForRetry(sessionId, turn) {
    const cursor = deliveryCursors.get(sessionId);
    if (!cursor || !turn) return;
    const failed = cursor.retryTurns ??= new Set();
    failed.add(String(turn));
    if (failed.size > deliveryRetryLimit) failed.delete(failed.values().next().value);
    saveDeliveryCursors();
  }

  loadDeliveryCursors();

  return {
    eventSeq,
    deliveryCursors,
    deliveryLocks,
    pendingDeliveryReplays,
    runWithDeliveryLock,
    saveDeliveryCursors,
    markTurnStarted,
    markTurnDelivered,
    forgetDeliveryCursor,
    markTurnForRetry
  };
}
