import { isMap } from 'node:util/types';

// 会话创建协调器（纯模块）：只负责按槽 + epoch/policy 合并同代并发，
// 并在 await 前后检查过期与已有上下文，防止旧代任务复活旧会话或覆盖新代映射。
// 不依赖 fs / 进程状态 / bridge；权限、持久化与 DSH 调用全部通过回调注入。

/**
 * @param {{ promises?: Map<string, { epoch: unknown, policy: unknown, promise: Promise<string> }> }} [options]
 *   promises 直接复用 bridge 的 sessionPromises Map，reset 处的 clear/delete 语义保持不变。
 */
export function createSessionCreation({ promises = new Map() } = {}) {
  if (!isMap(promises)) throw new TypeError('promises 必须是 Map');

  /** 同槽、同代、同策略的在途任务才允许复用。 */
  function pending(slot, epoch, policy) {
    const entry = promises.get(slot);
    if (!entry || entry.epoch !== epoch || entry.policy !== policy) return null;
    return entry.promise;
  }

  function clear() { promises.clear(); }
  function deleteSlot(slot) { promises.delete(slot); }

  async function ensure(options) {
    const {
      slot, epoch, policy,
      isAllowed = () => true,
      isCurrent = () => true,
      existing: existingOption,
      create,
      commit = async (sessionId) => sessionId,
      discard = async () => {},
      onDiscard = () => {},
      allowedError = () => new Error('当前模式不允许会话'),
      staleError = () => new Error('会话创建期间已重置或权限已变化'),
      discardError = staleError,
    } = options;
    if (typeof create !== 'function') throw new TypeError('create 必须是函数');
    // 只有调用方提供 existing 时才追踪已有上下文；未提供时不误判「被清空」。
    const hasExisting = typeof existingOption === 'function';
    const existing = hasExisting ? existingOption : () => null;
    if (!isAllowed()) throw allowedError();
    if (!isCurrent()) throw staleError();
    const reused = pending(slot, epoch, policy);
    if (reused) return reused;
    const current = hasExisting ? existing() : null;
    if (current) return current;

    const entry = { epoch, policy, promise: null };
    const promise = (async () => {
      // 创建前再查一次：并发窗口里可能刚出现已有上下文，或本代已过期。
      if (!isAllowed()) throw allowedError();
      if (!isCurrent()) throw staleError();
      const before = hasExisting ? existing() : null;
      if (before) return before;

      const sessionId = await create();

      // await 后检查过期：旧代创建出的会话必须丢弃，不能写回状态。
      if (!isAllowed() || !isCurrent()) {
        onDiscard(sessionId, 'stale');
        await discard(sessionId, 'stale');
        throw discardError();
      }
      // 创建期间其他任务已写入当前上下文：丢弃本次新建，复用已有上下文，避免覆盖。
      const concurrent = hasExisting ? existing() : null;
      if (concurrent && concurrent !== sessionId) {
        onDiscard(sessionId, 'existing');
        await discard(sessionId, 'existing');
        // discard 也是 await：期间可能再次 reset/失权或上下文被清掉，必须复核后才可返回。
        if (!isAllowed() || !isCurrent() || existing() !== concurrent) throw staleError();
        return concurrent;
      }

      const result = await commit(sessionId) ?? sessionId;

      // commit 可能包含 await（例如模型设置），返回前再确认本代仍然有效。
      if (!isAllowed() || !isCurrent()) {
        onDiscard(result, 'stale');
        await discard(result, 'stale');
        throw staleError();
      }
      const after = hasExisting ? existing() : result;
      // commit 后当前上下文必须仍是本次结果；被清空或换成别的会话都不能返回旧 id。
      if (after !== result) {
        onDiscard(result, after ? 'existing' : 'cleared');
        await discard(result, after ? 'existing' : 'cleared');
        if (!after || !isAllowed() || !isCurrent() || existing() !== after) throw staleError();
        return after;
      }
      return result;
    })();

    entry.promise = promise;
    promises.set(slot, entry);
    try {
      return await promise;
    } finally {
      // 只清理自己持有的条目：旧代任务绝不能删掉新代 promise。
      if (promises.get(slot) === entry) promises.delete(slot);
    }
  }

  return { promises, ensure, pending, clear, deleteSlot };
}
