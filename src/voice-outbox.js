/**
 * 串行出站队列（2026-12-08；2026-12-09 加持久化、恢复与发送点守卫）。
 *
 * 语音条不能和正文抢时间：正文发完立即返回，语音在后台一条一条补。
 * 串行（并发恒为 1）是硬要求 —— 8G 卡上两条语音同时拉模型只会互相踩显存，
 * 所以这里不做并发参数，连插队的可能都不留。
 *
 * 业务动作全部依赖注入，所以 scripts/test-voice-chain.mjs 能用假 synthesize/send
 * 把「上限、串行、失败不中断、计数、空转」这些边界真的跑一遍。
 *
 * 持久化（store）是可选的：不传就是纯内存队列，行为与 12-08 版一致。
 * 传了之后，任务在排队 / 合成 / 发送三个阶段落盘，恢复规则：
 *   - queued / synthesizing：还没发出去，可以补发（仍需 canResume 复核授权）；
 *   - sending：已经进了发送调用、回执未知 —— 归为 unconfirmed 终态并去重，绝不补发；
 *   - sent / unconfirmed / failed / dropped：终态，只留 id 去重，**不留语音正文**。
 *
 * 两条硬规则（都是踩过的坑）：
 *   1. 发送前必须先把 sending 原子落盘，写不进去就不发送；
 *   2. 合成完成后、真正调 send 之前，必须确认这条任务还在队列记录里
 *      （工作区清空会 clear() 掉记录）。否则就是「已经不属于任何一代、却还把语音发出去」，
 *      而记录早被删了，落盘里查不到 —— 既没持久化又发了消息。
 *      beforeSend 再在 OneBot 调用点前复核一次账号/会话授权。
 */

/** 已经发完（或明确放弃）的终态：只留 id 去重，不再保留正文。 */
const TERMINAL_STATUS = new Set(['sent', 'unconfirmed', 'failed', 'dropped']);
/** 终态 + 发送中：恢复时一律不补发。 */
const NO_RESEND_STATUS = new Set(['sent', 'unconfirmed', 'failed', 'dropped', 'sending']);

/** 终态记录只留这么多条用于去重，不能无限长。 */
const TERMINAL_LIMIT = 200;

const RESTORE_BATCH_SIZE = 50;

/**
 * 恢复计划（纯函数，无 IO）：
 *   resume   —— 可以补发的任务（queued / synthesizing，且授权复核通过）
 *   dedupe   —— 不能补发、只留作去重的任务（sending/sent/unconfirmed/failed/dropped）
 *   dropped  —— 明确丢弃的（账号变了、跨代、授权复核不通过、数据不可用）
 * canResume(job) 由桥接注入：再确认「当前还是同一个机器人账号、同一个会话绑定、
 * 当前模式仍允许发」，任何一项不成立就返回 false。
 * 逐条顺序：先按状态分类（终态不需要正文），再要求 id/key/text 齐全。
 */
export function planVoiceRecovery(records, { canResume = null, account = null } = {}) {
  const resume = [];
  const dedupe = [];
  const dropped = [];
  for (const raw of Array.isArray(records) ? records : []) {
    if (!raw || typeof raw !== 'object') { dropped.push({ reason: '无效记录' }); continue; }
    const id = String(raw.id ?? '');
    const key = String(raw.key ?? '');
    const status = String(raw.status ?? 'queued');
    if (!id) { dropped.push({ id, key, reason: '记录没有 id' }); continue; }
    if (NO_RESEND_STATUS.has(status)) {
      // 终态记录不要求正文（发送完成后的正文不持久化）
      dedupe.push({ ...raw, id, key, status });
      continue;
    }
    if (!['queued', 'synthesizing'].includes(status)) {
      dropped.push({ id, key, reason: '未知任务状态' });
      continue;
    }
    const text = String(raw.text ?? '').trim();
    if (!key || !text) { dropped.push({ id, key, reason: '记录不完整' }); continue; }
    const job = { ...raw, id, text, key, status };
    // 账号绑定：任务入队时记的是当时的机器人账号；恢复时账号对不上就绝不发。
    if (job.account != null && account != null && String(job.account) !== String(account)) {
      dropped.push({ id, key, reason: '机器人账号已变化' });
      continue;
    }
    if (typeof canResume === 'function') {
      let ok = false;
      try { ok = canResume(job) === true; } catch { ok = false; }
      if (!ok) { dropped.push({ id, key, reason: '会话绑定或授权已失效' }); continue; }
    }
    resume.push(job);
  }
  return { resume, dedupe, dropped };
}

export function createVoiceOutbox({
  synthesize,
  send,
  log = () => {},
  stat = () => {},
  onIdle = () => {},
  after = () => {},
  maxPerEnqueue = 2,
  restoreBatch = RESTORE_BATCH_SIZE,
  store = null,
  canResume = null,
  beforeSend = null,
  now = () => Date.now(),
  makeId = null
} = {}) {
  if (typeof synthesize !== 'function' || typeof send !== 'function') {
    throw new Error('createVoiceOutbox 需要 synthesize 与 send 两个依赖');
  }
  const queue = [];
  const stats = {
    queued: 0, done: 0, unconfirmed: 0, failed: 0, skipped: 0,
    lastError: '', lastAt: 0, lastKey: '', recovered: 0, dropped: 0, overflow: 0
  };
  // 持久化记录：id → 记录。queue 里放的就是同一批对象，状态改动直接落在这上面。
  const records = new Map();
  let activeJob = null;
  let seq = 0;
  let busy = false;
  const restoreBacklog = [];

  const newId = () => {
    if (typeof makeId === 'function') {
      try {
        const made = makeId();
        if (made) return String(made);
      } catch {}
    }
    seq += 1;
    return 'v-' + now().toString(36) + '-' + seq.toString(36);
  };

  /**
   * 这条任务此刻还算「我们自己的活」吗？
   * clear() 会整表删除记录：合成完成后如果记录已经不在（或换了对象），就绝不发送。
   */
  const isLive = (job) => !!job && records.get(job.id) === job;

  /**
   * 只把能 JSON 化的字段写盘；meta 里可能有函数/循环引用，写不了就丢弃它。
   * 终态（已发/未确认/失败/放弃）一律不带 text —— 发送完成的语音正文没有落盘价值，
   * 留在文件里只是把聊天内容长期存到磁盘上。
   */
  function snapshot() {
    const out = [];
    for (const rec of records.values()) {
      const terminal = TERMINAL_STATUS.has(rec.status);
      const row = {
        id: rec.id,
        key: rec.key,
        at: rec.at,
        status: rec.status,
        account: rec.account ?? null,
        workspaceEpoch: rec.workspaceEpoch ?? null,
        binding: rec.binding ?? null,
        sessionId: rec.sessionId ?? null
      };
      if (!terminal) {
        row.text = rec.text;
        row.profile = rec.profile ?? null;
        row.lang = rec.lang ?? null;
        try { JSON.stringify(rec.meta); row.meta = rec.meta ?? null; } catch { row.meta = null; }
      }
      out.push(row);
    }
    return out;
  }

  /** @returns {boolean} 是否真的写成功。没有 store 时永远算成功（纯内存模式）。 */
  function persist() {
    if (!store || typeof store.write !== 'function') return true;
    try { return store.write(snapshot()) !== false; } catch { return false; }
  }

  function pruneTerminal() {
    let terminal = 0;
    for (const rec of records.values()) if (TERMINAL_STATUS.has(rec.status)) terminal += 1;
    if (terminal <= TERMINAL_LIMIT) return;
    for (const [id, rec] of records) {
      if (terminal <= TERMINAL_LIMIT) break;
      if (TERMINAL_STATUS.has(rec.status)) {
        records.delete(id);
        terminal -= 1;
      }
    }
  }

  function finish(rec, status) {
    rec.status = status;
    rec.updatedAt = now();
    pruneTerminal();
    persist();
  }

  const batchLimit = (asked) => {
    const wanted = Number(asked);
    if (Number.isFinite(wanted) && wanted >= 1) return Math.floor(wanted);
    const fallback = Number(restoreBatch);
    return Number.isFinite(fallback) && fallback >= 1 ? Math.floor(fallback) : RESTORE_BATCH_SIZE;
  };

  function pullRestoreBatch(limit) {
    let placed = 0;
    while (restoreBacklog.length && placed < limit) {
      const rec = restoreBacklog.shift();
      placed += 1;
      if (records.get(rec.id) !== rec) continue;
      queue.push(rec);
    }
    return placed;
  }

  function enqueue(key, items, meta = {}) {
    const incoming = Array.isArray(items) ? items : [];
    const list = incoming.slice(0, maxPerEnqueue);
    if (!list.length) return 0;
    const overCount = incoming.length - list.length;
    if (overCount > 0) {
      stats.overflow += overCount;
      log('[voice] 本条消息有 ' + overCount + ' 条语音超出每条上限 ' + maxPerEnqueue + '，未入队（' + key + '）');
    }
    let added = 0;
    for (const it of list) {
      // 必须 trim 后判空：只写空格的标记（"   "）合成时会抛「text 不能为空」，
      // 而它不该占一个队列位置、更不该触发一次冷启动。
      const text = String(typeof it === 'string' ? it : (it?.text ?? '')).trim();
      if (!text) continue;
      const rec = {
        id: newId(),
        key,
        text,
        profile: typeof it === 'object' && it ? it.profile : undefined,
        lang: typeof it === 'object' && it ? it.lang : undefined,
        meta,
        at: now(),
        status: 'queued',
        account: meta && meta.account != null ? String(meta.account) : null,
        // 持久化身份：会话绑定 + 工作区代际，都来自 state 文件，跨进程稳定
        workspaceEpoch: meta && meta.workspaceEpoch != null ? Number(meta.workspaceEpoch) : null,
        binding: meta && meta.binding != null ? String(meta.binding) : null,
        sessionId: meta && meta.sessionId ? String(meta.sessionId) : null
      };
      records.set(rec.id, rec);
      if (restoreBacklog.length) restoreBacklog.push(rec);
      else queue.push(rec);
      stats.queued += 1;
      added += 1;
    }
    if (!added) return 0;
    persist();
    log('[voice] 语音入队 ' + key + ' ' + added + ' 条（待发 ' + queue.length + '）');
    // 返回「本次真正入队的条数」：drain 是同步起步的，返回 queue.length 会被
    // 已出队的第一条吃掉一个数（测试逮到过这个错觉）。
    void drain();
    return added;
  }

  /**
   * 重启后恢复：把落盘记录按 planVoiceRecovery 的结论重排。
   * 只补发 queued/synthesizing；sending 归为 unconfirmed 终态（回执未知，不补发）。
   * 按 id 幂等：已经在本进程记录里的 id 直接跳过，重复调用不会重复入队。
   * @returns {{resume:number,deferred:number,dedupe:number,dropped:number,skipped:number,total:number}}
   */
  function restore(persisted, opts = {}) {
    const plan = planVoiceRecovery(persisted, {
      canResume: opts.canResume || canResume,
      account: opts.account ?? null
    });
    let skipped = 0;
    let deduped = 0;
    let droppedNow = 0;
    for (const job of plan.dedupe) {
      if (records.has(job.id)) { skipped += 1; continue; }
      // 「发送中」跨重启 = 我们不知道 OneBot 到底发没发出去：记成未确认终态去重。
      const status = job.status === 'sending' ? 'unconfirmed' : job.status;
      records.set(job.id, {
        id: job.id, key: job.key, status, at: Number(job.at) || now(),
        account: job.account ?? null, workspaceEpoch: job.workspaceEpoch ?? null,
        binding: job.binding ?? null, sessionId: job.sessionId ?? null,
        updatedAt: now()
      });
      deduped += 1;
    }
    for (const job of plan.dropped) {
      if (!job.id) { droppedNow += 1; continue; }
      if (records.has(job.id)) { skipped += 1; continue; }
      records.set(job.id, { id: job.id, key: job.key, status: 'failed', at: Number(job.at) || now(), updatedAt: now(), reason: job.reason });
      droppedNow += 1;
    }
    let accepted = 0;
    for (const job of plan.resume) {
      if (records.has(job.id)) { skipped += 1; continue; }
      const rec = { ...job, status: 'queued', at: Number(job.at) || now() };
      records.set(rec.id, rec);
      restoreBacklog.push(rec);
      accepted += 1;
    }
    const resumed = accepted && !busy ? pullRestoreBatch(batchLimit(opts.batchSize)) : 0;
    const deferred = accepted - resumed;
    stats.recovered += accepted;
    stats.dropped += droppedNow;
    stats.skipped += skipped;
    pruneTerminal();
    persist();
    if (accepted) {
      log('[voice] 恢复 ' + accepted + ' 条未发出的语音（本批 ' + resumed + '，待续 ' + deferred + '，去重 ' + deduped + '，丢弃 ' + droppedNow + '，跳过重复 ' + skipped + '）');
      void drain();
    } else if (deduped || droppedNow) {
      log('[voice] 恢复检查：没有可补发的语音（去重 ' + deduped + '，丢弃 ' + droppedNow + '）');
    }
    return {
      resume: resumed, deferred, dedupe: deduped, dropped: droppedNow, skipped,
      total: plan.resume.length + plan.dedupe.length + plan.dropped.length
    };
  }

  /**
   * 工作区被清空时调用：队列与记录一起作废，旧代任务不许跨代发。
   * 正在合成的那条不会被强制打断，但 drain 在合成返回后会看到记录已不在（isLive=false），
   * 于是丢掉它、不发送 —— 这就是「合成期间 clear」的正确结局。
   */
  function clear(reason = '工作区已清空') {
    const dropped = queue.length + restoreBacklog.length;
    queue.length = 0;
    restoreBacklog.length = 0;
    records.clear();
    persist();
    if (dropped || activeJob) log('[voice] 丢弃 ' + dropped + ' 条待发语音、' + (activeJob ? 1 : 0) + ' 条合成中的语音（' + reason + '）');
    return dropped;
  }

  async function drain() {
    if (busy) return; // 同一时刻只有一次 drain 在跑，重复调用直接返回
    busy = true;
    try {
      while (queue.length || restoreBacklog.length) {
        if (!queue.length) {
          pullRestoreBatch(batchLimit());
          if (!queue.length) break;
        }
        const job = queue.shift();
        activeJob = job;
        const t0 = Date.now();
        try {
          // 合成中也落盘：如果崩在这一步，恢复时还能补发（没发出去就没有重复风险）。
          job.status = 'synthesizing';
          persist();
          const made = await synthesize(job.text, {
            convKey: job.key,
            profileOverride: job.profile,
            langOverride: job.lang,
            ...job.meta
          });
          // 【2026-12-09 修复】合成期间工作区被清空：记录整表没了，这条不属于任何一代。
          // 此时绝不能发送 —— 否则就是「发送了、但落盘里查不到这条」。
          if (!isLive(job)) {
            stats.skipped += 1;
            log('[voice] 合成完成时队列已作废，丢弃这条语音（' + job.key + '）');
            continue;
          }
          // 硬规则：发送前必须先把 sending 原子落盘。写不进去就绝不调用 send ——
          // 否则崩在发送与落盘之间，重启后会再发一条。
          job.status = 'sending';
          job.sendingAt = now();
          if (!persist()) {
            job.status = 'failed';
            job.updatedAt = now();
            stats.failed += 1;
            stats.lastError = '发送前持久化失败，未发送';
            stats.lastAt = Date.now();
            log('[voice] ⚠ 发送前持久化失败，已放弃发送 ' + job.key + '：' + job.text.slice(0, 20));
            stat({ ev: 'send', key: job.key, chars: job.text.length, profile: job.profile || null, ms: Date.now() - t0, ok: false, err: stats.lastError });
            persist();
            continue;
          }
          // 落盘期间也可能被 clear()（工作区清空）：同样不许发。
          if (!isLive(job)) {
            stats.skipped += 1;
            log('[voice] 发送前发现队列已作废，丢弃这条语音（' + job.key + '）');
            continue;
          }
          // 最后一道授权复核：就贴在 send 调用前面，账号/会话绑定/当前模式任一变化都不发。
          if (typeof beforeSend === 'function') {
            let allowed = false;
            try { allowed = beforeSend(job) === true; } catch { allowed = false; }
            if (!allowed) {
              job.status = 'dropped';
              job.updatedAt = now();
              stats.skipped += 1;
              persist();
              log('[voice] 发送前复核未通过（账号或会话已变化），丢弃这条语音（' + job.key + '）');
              stat({ ev: 'send', key: job.key, chars: job.text.length, profile: job.profile || null, ms: Date.now() - t0, ok: false, skipped: true, err: '授权已失效' });
              continue;
            }
          }
          const receipt = await send(job.key, made.path, job);
          const unconfirmed = receipt?.sendStatus === 'unconfirmed';
          if (unconfirmed) {
            stats.unconfirmed += 1;
            finish(job, 'unconfirmed');
          } else {
            // 先记成已发，再跑 after：after 抛错不能把已发出去的语音记成失败。
            stats.done += 1;
            finish(job, 'sent');
            try { after(job, made); } catch {}
          }
          stats.lastAt = Date.now();
          stats.lastKey = job.key;
          const ms = Date.now() - t0;
          if (made.degraded) log('[voice] ⚠ 降级为 edge 通用音色（' + String(made.degraded.reason || made.degraded).slice(0, 80) + '）：' + job.key);
          log('[voice] ' + (unconfirmed ? '队列发送回执未确认 ' : '队列发送完成 ') + job.key + ' ' + (ms / 1000).toFixed(1) + 's' + (made.cached ? '（缓存命中）' : ''));
          stat({
            ev: 'send', key: job.key, chars: job.text.length,
            profile: job.profile || null, lang: job.lang || null,
            cached: !!made.cached,
            degraded: made.degraded ? String(made.degraded.reason || made.degraded).slice(0, 100) : null,
            ms, ok: !unconfirmed, sendStatus: unconfirmed ? 'unconfirmed' : 'sent'
          });
        } catch (error) {
          stats.failed += 1;
          stats.lastError = String(error?.message || error).slice(0, 160);
          stats.lastAt = Date.now();
          finish(job, 'failed');
          log('[voice] 队列发送失败 ' + job.key + '：' + stats.lastError);
          stat({ ev: 'send', key: job.key, chars: job.text.length, profile: job.profile || null, ms: Date.now() - t0, ok: false, err: stats.lastError });
        } finally {
          if (activeJob === job) activeJob = null;
        }
      }
    } finally {
      busy = false;
      try { onIdle(); } catch {}
    }
  }

  return {
    enqueue,
    drain,
    restore,
    clear,
    stats,
    persistence: !!store,
    size: () => queue.length + restoreBacklog.length,
    backlog: () => restoreBacklog.length,
    isBusy: () => busy,
    records: () => [...records.values()]
  };
}
