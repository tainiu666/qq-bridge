import { AsyncLocalStorage } from 'node:async_hooks';
import { defaultQueueMetrics } from './queue-metrics.js';

/**
 * Keeps one promise tail per canonical conversation key.
 * A batch owns its conversation until it settles. Awaited child sends reuse
 * that slot. Background workers must start outside the batch via runDetached.
 */
export function createMessageSendQueue({ keyOf = key => String(key ?? ''), metrics = defaultQueueMetrics } = {}) {
  const tails = new Map();
  const activeConversation = new AsyncLocalStorage();

  function canonicalKey(key) {
    return String(keyOf(key) ?? '');
  }

  function current(key) {
    const canonical = canonicalKey(key);
    if (owns(canonical)) return Promise.resolve();
    const tail = tails.get(canonical);
    return tail ? tail.then(() => undefined, () => undefined) : Promise.resolve();
  }

  function owns(canonical) {
    const owner = activeConversation.getStore();
    return owner?.active && owner.key === canonical;
  }

  function remember(key, tail) {
    const canonical = canonicalKey(key);
    if (owns(canonical)) return tail;
    tails.set(canonical, tail);
    const removeSettledTail = () => {
      if (tails.get(canonical) === tail) tails.delete(canonical);
    };
    tail.then(removeSettledTail, removeSettledTail);
    return tail;
  }

  function enqueue(key, operation) {
    const canonical = canonicalKey(key);
    if (owns(canonical)) return Promise.resolve().then(operation);
    const handle = metrics.enqueue('message-send');
    const run = () => {
      const execution = metrics.start(handle);
      const owner = { key: canonical, active: true };
      return activeConversation.run(owner, async () => {
        try {
          const value = await operation();
          metrics.finish(execution, 'success');
          return value;
        } catch (error) {
          metrics.finish(execution, 'failure');
          throw error;
        } finally { owner.active = false; }
      });
    };
    const result = current(key).then(run);
    // Keep the queue usable after a rejected transport operation while returning
    // the original rejection to the caller that owns this send.
    remember(key, result.then(() => undefined, () => undefined));
    return result;
  }

  function runDetached(operation) {
    return activeConversation.exit(operation);
  }

  return {
    current,
    remember,
    enqueue,
    runDetached,
    get size() { return tails.size; }
  };
}
