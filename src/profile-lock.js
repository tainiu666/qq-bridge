import path from 'node:path';

// 同一 profile 目录的串行队列：Chromium 单实例锁不允许并发占用同一个 user-data-dir。
// 返回 release；等待超时返回 null，且作废本次排队票、不破坏当前持有者。
const profileChains = new Map();

function lockKey(dir) {
  const raw = String(dir || '');
  if (!raw) return '';
  try {
    const resolved = path.resolve(raw);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  } catch {
    return raw;
  }
}

export async function acquireProfile(dir, timeoutMs = 15000) {
  const key = lockKey(dir);
  if (!key) return () => {};
  const prev = profileChains.get(key) || Promise.resolve();
  let done;
  const mine = new Promise((resolve) => { done = resolve; });
  const chained = prev.then(() => mine);
  profileChains.set(key, chained);
  void chained.then(() => {
    if (profileChains.get(key) === chained) profileChains.delete(key);
  });
  let timer;
  const acquired = await Promise.race([
    prev.then(() => true),
    new Promise((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs); }),
  ]);
  clearTimeout(timer);
  if (!acquired) {
    // 作废这张排队票，保留前一请求的排他权。
    done();
    return null;
  }
  return done;
}
