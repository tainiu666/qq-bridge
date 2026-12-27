// 重启后的待恢复唤醒：桥接就绪后循环调用 resumePendingWake。
// 本模块只做恢复调度，绝不直接向 QQ 发送任何内容；投递全部交给 deps 注入的唤醒入口。

export const WAKE_RECOVERY_REASONS = Object.freeze([
  'anyMessage', 'atMention', 'nameMention', 'followup', 'private', 'poke', 'videoClip',
  'question', 'probability', 'keyword', 'speaker', 'bootstrap',
]);

const REASON_SET = new Set(WAKE_RECOVERY_REASONS);

// 非 delivered 状态统一退避 60 秒再试。
export const WAKE_RECOVERY_BACKOFF_MS = 60000;

// 同一会话的并发保护：恢复投递尚未结算期间不允许再次进入。
const resumingStates = new WeakSet();

function noop() {}

function readNow(deps) {
  const fn = typeof deps?.now === 'function' ? deps.now : () => Date.now();
  let value;
  try { value = Number(fn()); } catch { value = NaN; }
  return Number.isFinite(value) ? value : Date.now();
}

function isValidItem(item) {
  if (!item || typeof item !== 'object') return false;
  if (!REASON_SET.has(item.reason)) return false;
  if (!Number.isSafeInteger(item.seq) || item.seq <= 0) return false;
  if (typeof item.owner !== 'boolean') return false;
  return typeof item.due === 'number' && Number.isFinite(item.due);
}

/**
 * 恢复一条会话的待恢复唤醒，同步返回 boolean：仍存在待恢复任务返回 true。
 *
 * deps = { planWakeRecovery, saveSocialV2State, isConversationBusyV2, sendWakePromptV2, log, now }
 *   - planWakeRecovery(st, now) 返回 { keep, next }：keep 是过滤后的待恢复列表，next 是本轮唯一要投递的条目；异常时本轮不发送；
 *   - 只有投递返回 'delivered' 才移除条目，其余状态（failed/skipped/queued/异常）只把仍存在的同 seq 条目退避 60 秒；
 *   - 主会话在提交消息前会移除已认领项，因此回执时绝不新增条目。
 */
export function resumePendingWake(key, st, deps = {}) {
  if (!st || typeof st !== 'object') return false;
  const d = deps && typeof deps === 'object' ? deps : {};
  const log = typeof d.log === 'function' ? d.log : noop;

  const persist = () => {
    if (typeof d.saveSocialV2State !== 'function') return;
    try { d.saveSocialV2State(key, st); } catch (error) {
      log(`[wake-resume] 保存恢复状态失败 ${key}: ${error?.message ?? error}`);
    }
  };
  const pending = () => Array.isArray(st.restartWakes) && st.restartWakes.length > 0;

  // 1) 先判并发：同一会话已有投递未结算时不再进 plan、不再发送。
  if (resumingStates.has(st)) return true;
  if (typeof d.planWakeRecovery !== 'function') return pending();

  // 2) 计划：只传 (st, now)，不传 key；异常或未命中都不能发送。
  let plan;
  try { plan = d.planWakeRecovery(st, readNow(d)); } catch (error) {
    log(`[wake-resume] 恢复计划失败 ${key}: ${error?.message ?? error}`);
    return pending();
  }
  if (!plan || typeof plan !== 'object' || !Array.isArray(plan.keep)) return pending();

  const prev = Array.isArray(st.restartWakes) ? st.restartWakes : [];
  const keep = plan.keep;
  const changed = keep.length !== prev.length || keep.some((item, i) => ['seq', 'owner', 'reason', 'due'].some(field => item[field] !== prev[i]?.[field]));
  st.restartWakes = keep;
  if (changed) persist();

  const next = plan.next && isValidItem(plan.next) ? plan.next : null;
  if (!next) return keep.length > 0;

  // 3) 与正常调度并发保护：已有待唤醒定时器、限流重试或暂存唤醒原因时本轮不发送。
  if (st.pendingWakeTimer || st.pendingWakeReasons?.length || st.rateLimitRetries?.size > 0) return true;

  // 4) 按 owner/guest 槽判忙：忙则保留，本轮不发送。
  if (typeof d.isConversationBusyV2 === 'function') {
    let busy = true;
    try { busy = Boolean(d.isConversationBusyV2(key, st, next.owner ? 'owner' : 'guest')); }
    catch (error) { log(`[wake-resume] 判忙失败 ${key}: ${error?.message ?? error}`); }
    if (busy) return true;
  }

  const send = d.sendWakePromptV2;
  if (typeof send !== 'function') {
    log(`[wake-resume] 缺少唤醒投递入口 ${key}`);
    return true;
  }

  // 5) 仅派这一个 next；WeakSet 挡住同会话的并发调用。
  resumingStates.add(st);
  const { reason, seq, owner } = next;
  const wakeReason = `${reason}@seq${seq}`;
  let result;
  try {
    result = send(key, wakeReason, { forcedOwner: owner, seq, requireDelivery: true });
  } catch (error) {
    result = Promise.reject(error);
  }
  const settle = (delivered) => {
    const list = Array.isArray(st.restartWakes) ? st.restartWakes : (st.restartWakes = []);
    const index = list.findIndex((item) => item && item.seq === seq);
    if (delivered) {
      if (index >= 0) {
        list.splice(index, 1);
        persist();
      }
      log(`[wake-resume] 恢复唤醒已投递 ${key}（${wakeReason}）`);
    } else if (index >= 0) {
      // 只更新仍存在的同 seq 项；已被主会话认领移除的不再补回。
      list[index].due = readNow(d) + WAKE_RECOVERY_BACKOFF_MS;
      persist();
      log(`[wake-resume] 恢复唤醒未投递 ${key}（${wakeReason}），${WAKE_RECOVERY_BACKOFF_MS / 1000}s 后重试`);
    }
    resumingStates.delete(st);
  };
  Promise.resolve(result).then(
    (status) => { settle(status === 'delivered'); },
    (error) => {
      log(`[wake-resume] 恢复唤醒异常 ${key}（${wakeReason}）: ${error?.message ?? error}`);
      settle(false);
    },
  );
  return true;
}

export default resumePendingWake;
