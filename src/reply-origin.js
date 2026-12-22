// DSH emits the initiating user/message after turn/start. Its source.rpcId
// is the outer session/prompt RPC ID, not the queue item or message ID.

// 【跨重启保留 2026-11-17】origin 原来只活在内存里：桥接一重启（含 DSH 重连后的快照回放），
// submitted 就是空的，apply() 找不到投递来源 → origin=null → 收尾转发、发送工具、重连补发
// 三处一起判「未确认来自 QQ」，正文被静默丢掉（2026-11-17 19:45:07 群里那条就是这么没的）。
// 现在把「在途轮 origin」与「最近完成的轮 origin」导出成可落盘结构，由 bridge 去抖写
// state/reply-origins.json，启动时 hydrate 回来；restore() 负责把快照重放结果与落盘记录合并。
//
// 安全语义不变：只有**确实由桥接投递**（register 命中 rpcId）或**落盘里同 turnId 的记录**
// 才算 QQ 来源；桌面手打轮、silent 轮、rejected 投递一律不落盘也不放行。

const ORIGIN_FIELDS = ['sessionId', 'rpcId', 'silent', 'wakeReason', 'at', 'farewell', 'wakeFollowup'];
const DEFAULT_RECENT_PER_SESSION = 20;
// 待处理投递的落盘窗口：覆盖「桥接已投递 prompt、但 turn 还没开始就重启」这段空窗。
const DEFAULT_PENDING_TTL_MS = 15 * 60 * 1000;
const DEFAULT_PENDING_LIMIT = 32;

/** origin 只留白名单字段：绝不落 agentToken，也绝不落正文。 */
function pickOrigin(origin, expectedSessionId) {
  if (!origin || typeof origin !== 'object') return null;
  if (typeof origin.sessionId !== 'string' || !origin.sessionId) return null;
  if (expectedSessionId !== undefined && origin.sessionId !== expectedSessionId) return null;
  if (origin.rejected) return null;
  const out = {};
  for (const field of ORIGIN_FIELDS) {
    if (origin[field] !== undefined) out[field] = origin[field];
  }
  return out;
}

function turnIdOf(value) {
  return value === null || value === undefined || value === '' ? '' : String(value);
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isSessionId(value) {
  return typeof value === 'string' && value.length > 0;
}

export function createReplyOriginTracker(options = {}) {
  const submitted = new Map();
  const active = new Map();
  // sessionId -> [{ turn, origin, at }]：最近完成的轮，供重启后「重连补发」认回来源。
  const recent = new Map();
  // sessionId -> { turn, origin }：启动时从落盘文件水合的在途轮，快照重放没拿到 origin 时兜底。
  const hydrated = new Map();
  const recentPerSession = Number.isFinite(options.recentPerSession) && options.recentPerSession > 0
    ? Math.floor(options.recentPerSession)
    : DEFAULT_RECENT_PER_SESSION;
  const pendingTtlMs = Number.isFinite(options.pendingTtlMs) && options.pendingTtlMs > 0
    ? Math.floor(options.pendingTtlMs)
    : DEFAULT_PENDING_TTL_MS;
  const pendingLimit = Number.isFinite(options.pendingLimit) && options.pendingLimit > 0
    ? Math.floor(options.pendingLimit)
    : DEFAULT_PENDING_LIMIT;
  const onPersist = typeof options.onPersist === 'function' ? options.onPersist : null;
  // 重放深度：快照回放里的 turn/end 绝不能销毁落盘证据，否则 recordSessionSnapshot 先跑一遍
  // 就把证据吃掉，后面的补发判定永远读不到（2026-11-17 实测：A 类回合因此漏补）。
  let replayDepth = 0;

  function touch() {
    if (!onPersist) return;
    try {
      onPersist();
    } catch {
      // 落盘失败只丢「跨重启恢复」这一层，绝不影响主链路。
    }
  }

  function rememberRecent(sessionId, turn) {
    const origin = pickOrigin(turn?.origin, sessionId);
    const id = turnIdOf(turn?.id);
    if (!isSessionId(sessionId) || !id || !origin) return;
    let list = recent.get(sessionId);
    if (!list) {
      list = [];
      recent.set(sessionId, list);
    }
    const index = list.findIndex((item) => item.turn === id);
    if (index >= 0) list.splice(index, 1);
    list.push({ turn: id, origin, at: Number(origin.at) || Date.now() });
    if (list.length > recentPerSession) list.splice(0, list.length - recentPerSession);
  }

  function evidenceKey(origin) {
    return [
      origin.sessionId,
      origin.rpcId || '',
      Boolean(origin.silent),
      origin.wakeReason || '',
      Boolean(origin.farewell),
      Boolean(origin.wakeFollowup)
    ].join('\u0000');
  }

  function storedEvidence(sessionId, turnId) {
    const candidates = [];
    const saved = hydrated.get(sessionId);
    if (saved?.turn === turnId) {
      const origin = pickOrigin(saved.origin, sessionId);
      if (origin) candidates.push(origin);
    }
    const list = recent.get(sessionId);
    if (list) {
      for (const item of list) {
        if (item?.turn !== turnId) continue;
        const origin = pickOrigin(item.origin, sessionId);
        if (origin) candidates.push(origin);
      }
    }
    if (!candidates.length) return { origin: null, conflict: false };
    const key = evidenceKey(candidates[0]);
    for (let i = 1; i < candidates.length; i++) {
      if (evidenceKey(candidates[i]) !== key) return { origin: null, conflict: true };
    }
    return { origin: candidates[0], conflict: false };
  }

  function pendingIsFresh(delivery) {
    const at = Number(delivery?.at);
    return Number.isFinite(at) && at > 0 && at >= Date.now() - pendingTtlMs;
  }

  function revokeRpc(rpcId) {
    let changed = false;
    if (submitted.delete(rpcId)) changed = true;
    for (const [sessionId, record] of [...hydrated]) {
      if (record?.origin?.rpcId === rpcId) {
        hydrated.delete(sessionId);
        changed = true;
      }
    }
    for (const [sessionId, list] of [...recent]) {
      const kept = list.filter((item) => item?.origin?.rpcId !== rpcId);
      if (kept.length === list.length) continue;
      if (kept.length) recent.set(sessionId, kept);
      else recent.delete(sessionId);
      changed = true;
    }
    for (const turn of active.values()) {
      if (turn?.origin?.rpcId === rpcId) {
        turn.origin = null;
        turn.blocked = true;
        changed = true;
      }
    }
    return changed;
  }

  function submitMatchesTurn(delivery, sessionId, turnId) {
    if (!delivery || delivery.sessionId !== sessionId) return false;
    const bound = turnIdOf(delivery.turn);
    return !bound || bound === turnId;
  }

  function apply(sessionId, turn, event) {
    const source = event.data?.source;
    if (event.type !== 'user/message' || source?.kind !== 'user') return;
    const stored = storedEvidence(sessionId, turn.id);
    const previous = stored.origin;
    const sameStoredInput = source.rpcId && previous?.rpcId === source.rpcId;
    // Older state recorded the initiating turn but not its RPC id. This evidence
    // applies only to the first input after an observed start, never to a steer.
    const legacyInput = previous && !previous.rpcId && !turn.startedInput && !turn.truncated;
    const submittedDelivery = isSessionId(source.rpcId) ? submitted.get(source.rpcId) : null;
    let delivery = null;
    let conflict = stored.conflict;
    if (submittedDelivery) {
      if (!pendingIsFresh(submittedDelivery)) {
        if (submittedDelivery.sessionId === sessionId) submitted.delete(source.rpcId);
      } else if (submittedDelivery.rejected
        || submittedDelivery.sessionId !== sessionId
        || !submitMatchesTurn(submittedDelivery, sessionId, turn.id)) {
        conflict = true;
      } else delivery = submittedDelivery;
    }
    if (conflict) delivery = null;
    else if (!delivery && (sameStoredInput || legacyInput)) delivery = previous;
    if (!delivery || delivery.sessionId !== sessionId || (turn.startedInput && delivery.silent)) {
      // An external steer can mix desktop input into a QQ round. Once mixed,
      // another bridge input must never re-enable forwarding in that round.
      turn.blocked = true;
      turn.origin = null;
      if (hydrated.get(sessionId)?.turn === turn.id) hydrated.delete(sessionId);
      const list = recent.get(sessionId);
      if (list?.some(item => item.turn === turn.id)) {
        recent.set(sessionId, list.filter(item => item.turn !== turn.id));
      }
      for (const [rpcId, item] of [...submitted]) {
        if (item?.sessionId === sessionId && turnIdOf(item.turn) === turn.id) submitted.delete(rpcId);
      }
      touch();
    } else if (!turn.startedInput && !turn.blocked) {
      if (submittedDelivery === delivery && !turnIdOf(delivery.turn)) delivery.turn = turn.id;
      turn.origin = delivery;
      touch();
    }
    turn.startedInput = true;
  }

  function observe(sessionId, event, turns) {
    if (event.type === 'turn/start') {
      const id = event.data?.turn;
      if (id != null) turns.set(sessionId, { id: String(id), startedInput: false, origin: null, recovered: false });
    }
    const turn = turns.get(sessionId);
    if (!turn) return null;
    apply(sessionId, turn, event);
    if (event.type !== 'turn/end' || turn.id !== String(event.data?.turn)) return null;
    turns.delete(sessionId);
    if (turn.origin?.rejected) turn.origin = null;
    rememberRecent(sessionId, turn);
    // 这一轮已经收尾，落盘里的在途记录作废（否则下一轮重启会拿旧 origin 兜底）。
    // 但重放期间不能删：证据要留给补发判定，删不删由 bridge 决策后 consume() 说了算。
    if (replayDepth === 0 && hydrated.get(sessionId)?.turn === turn.id) hydrated.delete(sessionId);
    touch();
    return turn;
  }

  return {
    register(rpcId, delivery) {
      if (!isSessionId(rpcId) || !isPlainObject(delivery) || !isSessionId(delivery.sessionId)) return;
      const existing = submitted.get(rpcId);
      if (existing && existing.sessionId !== delivery.sessionId) {
        // 同一个 requestId 被不同会话复用：两边都不能再据此放行。
        if (revokeRpc(rpcId)) touch();
        return;
      }
      const at = Number(delivery.at);
      const entry = { ...delivery, rpcId, at: Number.isFinite(at) && at > 0 ? at : Date.now() };
      if (existing?.turn) entry.turn = existing.turn;
      submitted.set(rpcId, entry);
      // Retain evidence for websocket reconnects, bounded even on a busy bridge.
      if (submitted.size > 4096) submitted.delete(submitted.keys().next().value);
      // 【B 的前提】投递一发生就落盘：否则「已投递、turn 还没开始就重启」这一段没有任何痕迹，
      // 重启后快照里的 user/message(rpcId) 认不出是桥接投的，那一轮就只能丢。
      touch();
    },
    reject(rpcId) {
      if (!isSessionId(rpcId)) return;
      if (revokeRpc(rpcId)) touch();
    },
    observe(sessionId, event) { return observe(sessionId, event, active); },
    current(sessionId) {
      return pickOrigin(active.get(sessionId)?.origin, sessionId);
    },
    forget(sessionId) {
      if (!isSessionId(sessionId)) return;
      let changed = false;
      if (active.delete(sessionId)) changed = true;
      if (hydrated.delete(sessionId)) changed = true;
      if (recent.delete(sessionId)) changed = true;
      for (const [rpcId, delivery] of [...submitted]) {
        if (delivery?.sessionId === sessionId) {
          submitted.delete(rpcId);
          changed = true;
        }
      }
      if (changed) touch();
    },
    disconnect() {
      for (const [sid, turn] of active) {
        const origin = pickOrigin(turn.origin);
        if (origin) hydrated.set(sid, { turn: turn.id, startedInput: turn.startedInput, origin });
      }
      active.clear();
    },
    /**
     * 快照重放：completed 里缺 origin 的轮，用落盘证据补回（重启后 submitted 是空的）。
     * 回落顺序 recent（已收尾的轮）→ hydrated（重启前已开始、重启期间才结束的轮）。
     * 回放中的结束事件保留落盘来源直到交付确认。观察到桌面插话时立即撤销该轮来源。
     */
    snapshot(sessionId, records) {
      const turns = new Map();
      const completed = new Map();
      const blocked = new Set();
      const saved = hydrated.get(sessionId);
      const savedOrigin = saved && storedEvidence(sessionId, saved.turn).origin;
      const events = (Array.isArray(records) ? records : [])
        .map(entry => entry?.type === 'event' ? entry.event : entry).filter(Boolean);
      // A truncated prefix may contain only unnumbered input/tool events.
      // A different numbered turn or an explicit start supersedes the saved one.
      const firstNumbered = events.find(event => event.data?.turn != null);
      if (savedOrigin && (!firstNumbered || (firstNumbered.type !== 'turn/start' && turnIdOf(firstNumbered.data.turn) === saved.turn))) {
        turns.set(sessionId, { id: saved.turn, origin: savedOrigin, startedInput: true, recovered: true });
      }
      replayDepth++;
      try {
        // 快照被截到回合中段时可能没有 turn/start；先暂存无轮次标记的输入，
        // 等同段出现带 turn 的帧后再把它们按同会话、同轮、同 rpcId 归位（不猜内容）。
        let pendingInputs = [];
        for (const event of events) {
          if (event.type === 'turn/start') {
            pendingInputs = [];
          } else if (!turns.has(sessionId)) {
            const turnId = turnIdOf(event.data?.turn);
            if (event.type === 'user/message' && !turnId) {
              pendingInputs.push(event);
              continue;
            }
            if (!turnId) continue;
            turns.set(sessionId, { id: turnId, startedInput: false, origin: null, recovered: false });
            const synthetic = turns.get(sessionId);
            synthetic.truncated = true;
            for (const input of pendingInputs) apply(sessionId, synthetic, input);
            pendingInputs = [];
          }
          const ended = observe(sessionId, event, turns);
          if (ended) {
            completed.set(ended.id, ended.origin);
            if (ended.blocked) blocked.add(ended.id);
          }
        }
      } finally {
        replayDepth--;
      }
      for (const [turnId, origin] of completed) {
        if (origin || blocked.has(turnId)) continue;
        const stored = storedEvidence(sessionId, turnId);
        if (stored.conflict) {
          blocked.add(turnId);
          continue;
        }
        if (stored.origin) completed.set(turnId, stored.origin);
      }
      return { completed, open: turns.get(sessionId) };
    },
    /**
     * 合并语义：重放拿到 origin 就以重放为准；重放为 null 且 turnId 与落盘在途记录一致，
     * 才用落盘 origin 兜底（turnId 不一致一律以重放为准，防止旧轮的 origin 错扣到新轮）。
     * 返回被认回来源的 turnId（空串表示没恢复），供 bridge 打日志。
     */
    restore(sessionId, open, allowSaved = true) {
      // 【2026-11-18 修·P0】快照窗口起点落在回合中途时 open 是 undefined（FOLLOW_SNAPSHOT_MESSAGES
      // 截断 / hasMore=true 就会命中）。原来这里先 delete 再 return：落盘的 hydrated 在途来源不回填，
      // 紧接的 live turn/end 便判「来源丢失」，整段正文留在 DSH 不发 —— 与 11-17 事故同型。
      // 现在没有 open 时用落盘记录兜底；turnId 对不上才认输（防止旧轮来源错扣到新轮）。
      if (!open) {
        const kept = hydrated.get(sessionId);
        const keptOrigin = kept && storedEvidence(sessionId, kept.turn).origin;
        if (allowSaved && keptOrigin) {
          active.set(sessionId, { ...kept, id: kept.turn, origin: keptOrigin, recovered: true });
          return kept.turn || '';
        }
        active.delete(sessionId);
        return '';
      }
      active.delete(sessionId);
      const merged = { ...open };
      const openOrigin = pickOrigin(merged.origin, sessionId);
      if (merged.origin != null && !openOrigin) {
        merged.blocked = true;
        merged.origin = null;
      } else if (openOrigin) {
        merged.origin = openOrigin;
      }
      let recoveredTurn = '';
      let pruned = false;
      const id = turnIdOf(merged.id);
      const persisted = hydrated.get(sessionId);
      if (persisted && id && persisted.turn !== id) {
        hydrated.delete(sessionId);
        pruned = true;
      }
      if (!merged.origin && !merged.blocked) {
        const stored = storedEvidence(sessionId, id);
        if (stored.conflict) {
          merged.blocked = true;
          merged.origin = null;
        } else if (stored.origin) {
          merged.origin = stored.origin;
          const sameTurn = hydrated.get(sessionId);
          merged.startedInput ||= sameTurn?.turn === id ? Boolean(sameTurn.startedInput) : true;
          merged.recovered = true;
          recoveredTurn = id;
        }
      }
      if (merged.blocked && id) {
        if (hydrated.get(sessionId)?.turn === id) {
          hydrated.delete(sessionId);
          pruned = true;
        }
        const list = recent.get(sessionId);
        if (list) {
          const kept = list.filter((item) => item.turn !== id);
          if (kept.length !== list.length) {
            if (kept.length) recent.set(sessionId, kept);
            else recent.delete(sessionId);
            pruned = true;
          }
        }
        for (const [rpcId, delivery] of [...submitted]) {
          if (delivery?.sessionId === sessionId && turnIdOf(delivery.turn) === id) {
            submitted.delete(rpcId);
            pruned = true;
          }
        }
      }
      if (pruned) touch();
      active.set(sessionId, merged);
      return recoveredTurn;
    },
    /**
     * 消费掉一条落盘证据：该轮已经补发成功 / 明确跳过 / live 收尾过了。
     * turnId 不一致就不动（防止把别的轮的证据顺手删掉）。
     */
    consume(sessionId, turnId) {
      if (!isSessionId(sessionId)) return false;
      const id = turnIdOf(turnId);
      if (!id) return false;
      let changed = false;
      if (hydrated.get(sessionId)?.turn === id) {
        hydrated.delete(sessionId);
        changed = true;
      }
      if (active.get(sessionId)?.id === id) {
        active.delete(sessionId);
        changed = true;
      }
      const list = recent.get(sessionId);
      if (list) {
        const kept = list.filter((item) => item.turn !== id);
        if (kept.length !== list.length) {
          if (kept.length) recent.set(sessionId, kept);
          else recent.delete(sessionId);
          changed = true;
        }
      }
      for (const [rpcId, delivery] of [...submitted]) {
        if (delivery?.sessionId === sessionId && turnIdOf(delivery.turn) === id) {
          submitted.delete(rpcId);
          changed = true;
        }
      }
      if (changed) touch();
      return changed;
    },
    /** 启动水合：把落盘的 open/recent 装回来。字段不合法的一律丢弃（损坏文件只降级不崩）。 */
    hydrate(state) {
      const openMap = isPlainObject(state?.open) ? state.open : {};
      for (const [sessionId, record] of Object.entries(openMap)) {
        if (!isSessionId(sessionId) || !isPlainObject(record)) continue;
        const origin = pickOrigin(record.origin, sessionId);
        const turn = turnIdOf(record.turn);
        if (!origin || !turn) continue;
        hydrated.set(sessionId, { turn, origin, startedInput: record.startedInput !== false });
        if (!active.has(sessionId)) {
          active.set(sessionId, {
            id: turn,
            startedInput: record.startedInput !== false,
            origin,
            recovered: false
          });
        }
      }
      const recentMap = isPlainObject(state?.recent) ? state.recent : {};
      for (const [sessionId, list] of Object.entries(recentMap)) {
        if (!isSessionId(sessionId) || !Array.isArray(list)) continue;
        const byTurn = new Map();
        const conflicts = new Set();
        for (const item of list) {
          const origin = pickOrigin(item?.origin, sessionId);
          const turn = turnIdOf(item?.turn);
          if (!origin || !turn || conflicts.has(turn)) continue;
          const at = Number(item?.at) || Number(origin.at) || 0;
          const previous = byTurn.get(turn);
          if (previous && evidenceKey(previous.origin) !== evidenceKey(origin)) {
            byTurn.delete(turn);
            conflicts.add(turn);
            continue;
          }
          byTurn.set(turn, { turn, origin, at: previous ? Math.max(previous.at, at) : at });
        }
        if (byTurn.size) recent.set(sessionId, [...byTurn.values()].slice(-recentPerSession));
      }
      // 【B】把落盘的待处理投递灌回 submitted：重启后快照重放 user/message 时 rpcId 就能命中，
      // apply() 自己会把它变成 origin（rpcId 是桥接生成的 uuid，桌面输入天然命中不了）。
      const pendingList = Array.isArray(state?.pending) ? state.pending : [];
      const pendingCutoff = Date.now() - pendingTtlMs;
      const pendingConflicts = new Set();
      for (const item of pendingList) {
        const rpcId = typeof item?.rpcId === 'string' ? item.rpcId : '';
        const sessionId = typeof item?.sessionId === 'string' ? item.sessionId : '';
        const at = Number(item?.at) || 0;
        let turn = '';
        if (item?.turn != null && item.turn !== '') {
          turn = turnIdOf(item.turn);
          if (!turn) continue;
        }
        if (!rpcId || !sessionId || pendingConflicts.has(rpcId) || at < pendingCutoff || item?.rejected === true) continue;
        const existing = submitted.get(rpcId);
        if (existing) {
          if (existing.sessionId !== sessionId || (turn && existing.turn && existing.turn !== turn)) {
            submitted.delete(rpcId);
            pendingConflicts.add(rpcId);
          }
          continue;
        }
        const entry = {
          rpcId,
          sessionId,
          at,
          silent: Boolean(item.silent),
          wakeReason: typeof item.wakeReason === 'string' ? item.wakeReason : '',
          farewell: Boolean(item.farewell),
          wakeFollowup: Boolean(item.wakeFollowup)
        };
        if (turn) entry.turn = turn;
        submitted.set(rpcId, entry);
      }
    },
    /** 落盘视图：只出白名单字段，open 只含仍有 origin 的在途轮。 */
    exportState() {
      const open = {};
      for (const [sessionId, turn] of active) {
        if (!isSessionId(sessionId)) continue;
        const origin = pickOrigin(turn?.origin, sessionId);
        const id = turnIdOf(turn?.id);
        if (!origin || !id) continue;
        open[sessionId] = { turn: id, startedInput: Boolean(turn.startedInput), origin };
      }
      // 【证据保活·C】restore(undefined) 会把 active 清掉，若这时就把 open 从文件里删了，
      // 连着重启两次时第一次救回的轮会在第二次重启丢光。所以未 consume 的 hydrated 记录
      // 继续导出，直到它被补发/跳过消费掉或 TTL 过期。
      for (const [sessionId, record] of hydrated) {
        if (!isSessionId(sessionId) || open[sessionId]) continue;
        const origin = pickOrigin(record?.origin, sessionId);
        const id = turnIdOf(record?.turn);
        if (!origin || !id) continue;
        open[sessionId] = { turn: id, startedInput: record.startedInput !== false, origin };
      }
      const recentOut = {};
      for (const [sessionId, list] of recent) {
        if (!isSessionId(sessionId) || !Array.isArray(list) || !list.length) continue;
        const items = [];
        for (const item of list) {
          const origin = pickOrigin(item?.origin, sessionId);
          const turn = turnIdOf(item?.turn);
          if (!origin || !turn) continue;
          items.push({ turn, at: item.at, origin });
        }
        if (items.length) recentOut[sessionId] = items;
      }
      // 【B】待处理投递：只留 TTL 内、未被 reject 的最近几条（每次投递一条，通常个位数）。
      const pending = [];
      const cutoff = Date.now() - pendingTtlMs;
      const candidates = [];
      for (const [rpcId, delivery] of submitted) {
        if (!rpcId || !delivery || delivery.rejected) continue;
        const at = Number(delivery.at) || 0;
        if (!delivery.sessionId || at < cutoff) continue;
        candidates.push({ rpcId, delivery, at });
      }
      candidates.sort((a, b) => b.at - a.at);
      for (const { rpcId, delivery, at } of candidates.slice(0, pendingLimit)) {
        const item = {
          rpcId,
          sessionId: delivery.sessionId,
          at,
          silent: Boolean(delivery.silent),
          wakeReason: typeof delivery.wakeReason === 'string' ? delivery.wakeReason : '',
          farewell: Boolean(delivery.farewell),
          wakeFollowup: Boolean(delivery.wakeFollowup)
        };
        const turn = turnIdOf(delivery.turn);
        if (turn) item.turn = turn;
        pending.push(item);
      }
      return { open, recent: recentOut, pending };
    }
  };
}
