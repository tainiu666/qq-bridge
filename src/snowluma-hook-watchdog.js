// SnowLuma 钩子看门狗（hook watchdog）
// 背景：SnowLuma 原生 [Hook] 的“消息上报通道”会静默死亡 —— 心跳/状态还活着（get_status 假报 good=true），
// 但群里的新消息不再作为 [Event] 投递。桥接因此“看着健康、实际哑掉”。
// 检测：get_group_msg_history（读 QQ 客户端本地存储，钩子死时仍可用，已实证）取“他人最新消息时间”，
// 与桥接最近一次真正收到他人消息的时间（lastChatAt）比较；滞后超阈值且连续 N 轮 → 触发。
// 触发：默认自动重启 SnowLuma（autoRestart=true）；可配 autoRestart=false 降为仅告警。
// 合规/设计见 docs/guides/SNOWLUMA-FROZEN.md（L6：程序化启停 SnowLuma 是保守立场的取舍，故做成开关）。
export function createHookWatchdog(opts = {}) {
  const httpUrl = String(opts.httpUrl || 'http://127.0.0.1:3000').replace(/\/+$/, '');
  const accessToken = opts.accessToken || '';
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

  const st = { hits: 0, lastCheckAt: 0, lastQqAt: 0, lastChatAt: 0, lastRestartAt: 0, status: 'unknown', reason: '' };

  async function post(ep, params) {
    const res = await fetchImpl(httpUrl + '/' + ep, {
      method: 'POST',
      headers: Object.assign(
        { 'content-type': 'application/json' },
        accessToken ? { authorization: 'Bearer ' + accessToken } : {}
      ),
      body: JSON.stringify(params || {}),
      signal: AbortSignal.timeout(8000)
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const body = await res.json();
    if (body?.status === 'failed' || (body?.retcode != null && Number(body.retcode) !== 0)) {
      throw new Error('群历史查询失败');
    }
    return body;
  }

  async function newestOtherMsgTime(groupId) {
    const r = await post('get_group_msg_history', { group_id: groupId, count: 5 });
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

  async function checkOnce() {
    st.lastCheckAt = now();
    if (!enabled) { st.status = 'disabled'; return snapshot(); }
    const groups = (getGroupIds() || []).map(String).filter(Boolean);
    if (groups.length === 0) { st.status = 'no-groups'; return snapshot(); }
    let tQq = 0, down = 0;
    for (const g of groups) {
      try { const t = await newestOtherMsgTime(g); if (t > tQq) tQq = t; } catch (e) { down++; }
    }
    if (down === groups.length) { st.status = 'unreachable'; st.hits = 0; return snapshot(); }
    const tChat = Number(getLastChatAt()) || 0;
    st.lastQqAt = tQq; st.lastChatAt = tChat;
    const nowMs = now();
    const active = tQq > 0 && (nowMs - tQq) < activeMs;
    const lag = tQq - tChat;
    if (active && lag > graceMs) {
      st.hits += 1;
      st.reason = '群有新消息(距今 ' + Math.round((nowMs - tQq) / 1000) + 's)但钩子上报滞后 ' + Math.round(lag / 1000) + 's';
      st.status = 'suspect';
      if (st.hits >= consecutiveHits) {
        if (nowMs - st.lastRestartAt < cooldownMs) {
          st.status = 'cooldown';
        } else if (autoRestart && spawnRestart) {
          st.lastRestartAt = nowMs; st.hits = 0; st.status = 'restarting';
          log('[hook-watchdog] 判定钩子静默：' + st.reason + ' → 重启 SnowLuma');
          try { await spawnRestart(); onAlert({ action: 'restart', reason: st.reason }); }
          catch (e) { st.status = 'restart-failed'; log('[hook-watchdog] 重启失败：' + (e && e.message ? e.message : e)); }
        } else {
          st.hits = 0; st.status = 'alert';
          log('[hook-watchdog] 钩子静默（autoRestart 关，仅告警）：' + st.reason);
          onAlert({ action: 'alert', reason: st.reason });
        }
      }
    } else {
      if (st.hits > 0) log('[hook-watchdog] 钩子恢复上报，解除怀疑');
      st.hits = 0; st.reason = ''; st.status = active ? 'healthy' : 'idle';
    }
    return snapshot();
  }

  function snapshot() {
    return {
      enabled, autoRestart, status: st.status, hits: st.hits,
      lastCheckAt: st.lastCheckAt || null,
      lastQqMsgAgoMs: st.lastQqAt ? now() - st.lastQqAt : null,
      lastChatAgoMs: st.lastChatAt ? now() - st.lastChatAt : null,
      lastRestartAt: st.lastRestartAt || null,
      reason: st.reason || null,
      intervalMs, activeMs, graceMs, consecutiveHits, cooldownMs
    };
  }

  let timer = null;
  function start() {
    if (timer || !enabled) return;
    timer = setInterval(() => { checkOnce().catch((e) => log('[hook-watchdog] 检查异常：' + (e && e.message ? e.message : e))); }, intervalMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
  }
  function stop() { if (timer) { clearInterval(timer); timer = null; } }

  return { checkOnce, snapshot, start, stop };
}
