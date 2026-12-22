// SnowLuma 钩子看门狗（hook watchdog）
// 背景：SnowLuma 原生 [Hook] 的“消息上报通道”会静默死亡 —— 心跳/状态还活着（get_status 假报 good=true），
// 但群里的新消息不再作为 [Event] 投递。桥接因此“看着健康、实际哑掉”。
// 检测：get_group_msg_history（读 QQ 客户端本地存储，钩子死时仍可用，已实证）取“他人最新消息时间”，
// 与桥接最近一次真正收到他人消息的时间（lastChatAt）比较；滞后超阈值且连续 N 轮 → 触发。
// 触发：默认自动重启 SnowLuma（autoRestart=true）；可配 autoRestart=false 降为仅告警。
// 合规/设计见 docs/guides/SNOWLUMA-FROZEN.md（L6：程序化启停 SnowLuma 是保守立场的取舍，故做成开关）。

// 纯决策：输入上一轮状态、本轮探测结果和配置，输出下一轮状态与要执行的动作（不发起 IO、不改入参）。
function decidePatrol(prev, probe, c) {
  if (probe.failedGroups >= probe.totalGroups) {
    return { status: 'unreachable', hits: 0, updateTimes: false };
  }
  const active = probe.tQq > 0 && (c.nowMs - probe.tQq) < c.activeMs;
  const lag = probe.tQq - c.tChat;
  const base = { updateTimes: true, lastQqAt: probe.tQq, lastChatAt: c.tChat };
  if (active && lag > c.graceMs) {
    const hits = prev.hits + 1;
    const reason = '群有新消息(距今 ' + Math.round((c.nowMs - probe.tQq) / 1000) + 's)但钩子上报滞后 ' + Math.round(lag / 1000) + 's';
    if (hits < c.consecutiveHits) return Object.assign({}, base, { hits, reason, status: 'suspect' });
    if (c.nowMs - prev.lastRestartAt < c.cooldownMs) return Object.assign({}, base, { hits, reason, status: 'cooldown' });
    if (c.autoRestart && c.canRestart) {
      return Object.assign({}, base, { hits: 0, reason, status: 'restarting', action: 'restart', lastRestartAt: c.nowMs });
    }
    return Object.assign({}, base, { hits: 0, reason, status: 'alert', action: 'alert' });
  }
  return Object.assign({}, base, { hits: 0, reason: '', status: active ? 'healthy' : 'idle', recovered: prev.hits > 0 });
}

export function createHookWatchdog(opts = {}) {
  // httpUrl/accessToken 兼容旧的静态字符串，也支持传取值函数：每轮探测时读取最新配置，端点/token 热切换后立即生效。
  const readHttpUrl = typeof opts.httpUrl === 'function' ? opts.httpUrl : () => opts.httpUrl;
  const readAccessToken = typeof opts.accessToken === 'function' ? opts.accessToken : () => opts.accessToken;
  const getGroupIds = typeof opts.getGroupIds === 'function' ? opts.getGroupIds : () => [];
  const getLastChatAt = typeof opts.getLastChatAt === 'function' ? opts.getLastChatAt : () => 0;
  const getSelfId = typeof opts.getSelfId === 'function' ? opts.getSelfId : () => '';
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  const spawnRestart = typeof opts.spawnRestart === 'function' ? opts.spawnRestart : null;
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const onAlert = typeof opts.onAlert === 'function' ? opts.onAlert : () => {};
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const cfg = opts.cfg || {};

  const intervalMs = Math.max(15000, Number(cfg.intervalMs) || 90000);
  const activeMs = Math.max(30000, Number(cfg.activeMs) || 300000);
  const graceMs = Math.max(30000, Number(cfg.graceMs) || 120000);
  const consecutiveHits = Math.max(1, Number(cfg.consecutiveHits) || 2);
  const cooldownMs = Math.max(60000, Number(cfg.cooldownMs) || 600000);
  const autoRestart = cfg.autoRestart !== false;
  const enabled = cfg.enabled !== false;

  const st = {
    hits: 0, lastCheckAt: 0, lastQqAt: 0, lastChatAt: 0, lastRestartAt: 0, status: 'unknown', reason: '',
    lastCheckDurationMs: null, lastFailedGroups: 0, lastGroupCount: 0
  };

  // 生命周期代号：stop 递增；旧回合的 Promise 晚到时据此丢弃，不再写状态/告警/重启。
  let generation = 0;
  let inFlight = null; // { gen, controller, signal, promise }：并发 checkOnce 合并到同一轮
  let timer = null;

  async function post(ep, params, signal) {
    const httpUrl = String(readHttpUrl() || 'http://127.0.0.1:3000').replace(/\/+$/, '');
    const accessToken = String(readAccessToken() || '');
    const timeout = AbortSignal.timeout(8000);
    const reqSignal = signal && typeof AbortSignal.any === 'function' ? AbortSignal.any([signal, timeout]) : timeout;
    const res = await fetchImpl(httpUrl + '/' + ep, {
      method: 'POST',
      headers: Object.assign(
        { 'content-type': 'application/json' },
        accessToken ? { authorization: 'Bearer ' + accessToken } : {}
      ),
      body: JSON.stringify(params || {}),
      signal: reqSignal
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const body = await res.json();
    if (body?.status === 'failed' || (body?.retcode != null && Number(body.retcode) !== 0)) {
      throw new Error('群历史查询失败');
    }
    return body;
  }

  async function newestOtherMsgTime(groupId, signal) {
    const r = await post('get_group_msg_history', { group_id: groupId, count: 5 }, signal);
    const data = r && r.data;
    const msgs = Array.isArray(data) ? data : data?.messages;
    if (!Array.isArray(msgs)) throw new Error('群历史缺少消息列表');
    const selfId = String(getSelfId() || '');
    let newest = 0;
    for (const m of msgs) {
      const uid = String((m && m.sender && m.sender.user_id != null) ? m.sender.user_id : (m && m.user_id));
      if (selfId && uid === selfId) continue; // 过滤自身消息/回声
      const t = Number(m && m.time) || 0;
      if (t > newest) newest = t;
    }
    return newest * 1000; // 秒 -> 毫秒
  }

  function cancelledError() {
    const e = new Error('hook-watchdog cancelled');
    e.name = 'AbortError';
    return e;
  }

  // 异步探测：只负责取数，不做任何巡检判定与副作用。
  async function probeGroups(groups, signal) {
    let tQq = 0, failedGroups = 0;
    for (const g of groups) {
      if (signal && signal.aborted) throw cancelledError();
      try {
        const t = await newestOtherMsgTime(g, signal);
        if (signal && signal.aborted) throw cancelledError();
        if (t > tQq) tQq = t;
      } catch (e) {
        if (signal && signal.aborted) throw e;
        failedGroups += 1;
      }
    }
    return { tQq, failedGroups, totalGroups: groups.length };
  }

  function recordMetrics(endAt, startedAt, failedGroups, groupCount) {
    st.lastCheckDurationMs = Math.max(0, endAt - startedAt);
    st.lastFailedGroups = failedGroups;
    st.lastGroupCount = groupCount;
  }

  async function runCheck(entry) {
    const startedAt = now();
    st.lastCheckAt = startedAt;
    const current = () => entry.gen === generation && !entry.signal.aborted;
    if (!enabled) { st.status = 'disabled'; recordMetrics(startedAt, startedAt, 0, 0); return snapshot(); }
    const groups = (getGroupIds() || []).map(String).filter(Boolean);
    if (groups.length === 0) { st.status = 'no-groups'; recordMetrics(startedAt, startedAt, 0, 0); return snapshot(); }
    let probe;
    try { probe = await probeGroups(groups, entry.signal); }
    catch (e) { if (!current()) return snapshot(); throw e; }
    if (!current()) return snapshot();
    const nowMs = now();
    const tChat = Number(getLastChatAt()) || 0;
    const d = decidePatrol(st, probe, {
      tChat, nowMs, activeMs, graceMs, consecutiveHits, cooldownMs,
      autoRestart, canRestart: !!spawnRestart
    });
    if (d.updateTimes) {
      st.lastQqAt = d.lastQqAt; st.lastChatAt = d.lastChatAt;
      if (d.reason !== undefined) st.reason = d.reason;
    }
    st.hits = d.hits;
    st.status = d.status;
    if (d.lastRestartAt !== undefined) st.lastRestartAt = d.lastRestartAt;
    recordMetrics(nowMs, startedAt, probe.failedGroups, groups.length);
    if (d.recovered) log('[hook-watchdog] 钩子恢复上报，解除怀疑');
    if (d.action === 'restart') {
      log('[hook-watchdog] 判定钩子静默：' + d.reason + ' → 重启 SnowLuma');
      try {
        await spawnRestart();
        if (!current()) return snapshot();
        onAlert({ action: 'restart', reason: d.reason });
      } catch (e) {
        if (!current()) return snapshot();
        st.status = 'restart-failed';
        log('[hook-watchdog] 重启失败：' + (e && e.message ? e.message : e));
      }
    } else if (d.action === 'alert') {
      log('[hook-watchdog] 钩子静默（autoRestart 关，仅告警）：' + d.reason);
      if (!current()) return snapshot();
      onAlert({ action: 'alert', reason: d.reason });
    }
    return snapshot();
  }

  function checkOnce() {
    if (inFlight) return inFlight.promise; // 并发/定时与手工调用合并为同一轮，避免重复计数与副作用
    const entry = { gen: generation, controller: new AbortController(), signal: null, promise: null };
    entry.signal = entry.controller.signal;
    inFlight = entry;
    entry.promise = runCheck(entry).finally(() => { if (inFlight === entry) inFlight = null; });
    return entry.promise;
  }

  function snapshot() {
    return {
      enabled, autoRestart, status: st.status, hits: st.hits,
      lastCheckAt: st.lastCheckAt || null,
      lastQqMsgAgoMs: st.lastQqAt ? now() - st.lastQqAt : null,
      lastChatAgoMs: st.lastChatAt ? now() - st.lastChatAt : null,
      lastRestartAt: st.lastRestartAt || null,
      reason: st.reason || null,
      lastCheckDurationMs: st.lastCheckDurationMs,
      lastFailedGroups: st.lastFailedGroups,
      lastGroupCount: st.lastGroupCount,
      intervalMs, activeMs, graceMs, consecutiveHits, cooldownMs
    };
  }

  function start() {
    if (timer || !enabled) return;
    timer = setInterval(() => { checkOnce().catch((e) => log('[hook-watchdog] 检查异常：' + (e && e.message ? e.message : e))); }, intervalMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
  }
  function stop() {
    if (timer) { clearInterval(timer); timer = null; }
    generation += 1; // 旧回合立即失效
    const cur = inFlight;
    inFlight = null;
    if (cur) { try { cur.controller.abort(); } catch (e) { /* 已结束的探测忽略 */ } }
  }

  return { checkOnce, snapshot, start, stop };
}
