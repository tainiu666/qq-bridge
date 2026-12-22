// 离线行为回归：仅使用 Node 内置库与冻结的模拟依赖，不访问真实配置、服务、外网，不发消息。
// 运行：node scripts/test-four-4a.mjs
import assert from 'node:assert/strict';
import { createStickerRuntime } from '../src/sticker-runtime.js';

const MAX_MEDIA_BYTES = 123456;
const MEDIA_FETCH_ALLOW_PORTS = [80, 443, 8080, 8443];

function harness(opts = {}) {
  const state = {
    entries: opts.entries ?? [],
    syncedAt: opts.syncedAt ?? 0
  };
  const calls = {
    bot: [], http: [], log: [], merge: [], resolve: [], sendAddress: [], fetch: [],
    sleep: [], randInt: [], post: [], deliveries: [], mediaBlocked: [], deliveryError: [],
    markUsed: [], scope: [], save: 0, assertSendAllowed: 0
  };
  const cfg = opts.cfg ?? { socialV2: { sticker: { enabled: true, syncTtlMs: 60000, maxListCount: 100 } } };
  const botImpl = opts.botImpl ?? (async (action, params) => ({ status: 'ok', retcode: 0, data: opts.fetched ?? [] }));
  const httpImpl = opts.httpImpl ?? (async () => ({ status: 'ok', retcode: 0, data: [] }));
  const fetchImpl = opts.fetchImpl ?? (async () => ({ buffer: Buffer.from('img-bytes') }));
  const postImpl = opts.postImpl ?? (async (kind, id, segments, options) => {
    if (options?.beforeSubmit) options.beforeSubmit();
    calls.deliveries.push({ kind, id, segments, options });
    return { status: 'sent', messageId: 'm-1' };
  });
  const mediaBlockedImpl = opts.mediaBlocked ?? (() => false);
  const deliveryErrorImpl = opts.deliveryError ?? ((delivery) => new Error('delivery failed: ' + delivery.status));
  const deps = {
    get cfg() { return cfg; },
    getStickerEntries: () => state.entries,
    setStickerEntries: (v) => { state.entries = v; },
    getStickerSyncedAt: () => state.syncedAt,
    setStickerSyncedAt: (v) => { state.syncedAt = v; },
    bot: {
      request: async (action, params) => {
        calls.bot.push({ action, params });
        return botImpl(action, params);
      }
    },
    onebotHttpAction: async (action, params) => {
      calls.http.push({ action, params });
      return httpImpl(action, params);
    },
    log: (...args) => { calls.log.push(args.join(' ')); },
    mergeStickerLibrary: (entries, fetched, mergeOpts) => {
      calls.merge.push({ entries, fetched, mergeOpts });
      const map = new Map(entries.map((e) => [e.id, e]));
      for (const item of fetched) map.set(item.id, item);
      return [...map.values()];
    },
    saveStickerStoreSafe: () => { calls.save++; },
    resolveStickerEntry: (entries, ref) => {
      calls.resolve.push({ entries, ref });
      return entries.find((e) => e.id === ref) ?? entries.find((e) => e.url === ref) ?? { id: String(ref), url: '' };
    },
    sendAddressOfKey: (key) => {
      calls.sendAddress.push(key);
      const [kind, id] = String(key).split(':');
      return [kind, id];
    },
    safeFetchBuffer: async (url, maxBytes, fetchOpts) => {
      calls.fetch.push({ url, maxBytes, fetchOpts });
      return fetchImpl(url, maxBytes, fetchOpts);
    },
    MAX_MEDIA_BYTES,
    MEDIA_FETCH_ALLOW_PORTS,
    sleep: async (ms) => { calls.sleep.push(ms); },
    randInt: (min, max) => { calls.randInt.push({ min, max }); return min; },
    messageTransport: {
      postOneBot: async (kind, id, segments, options) => {
        calls.post.push({ kind, id, segments, options });
        return postImpl(kind, id, segments, options);
      }
    },
    mediaBlocked: (key, kind, audience) => {
      calls.mediaBlocked.push({ key, kind, audience });
      return mediaBlockedImpl(key, kind, audience);
    },
    deliveryError: (delivery) => { calls.deliveryError.push(delivery); return deliveryErrorImpl(delivery); },
    markStickerUsed: (entries, id, kind) => {
      calls.markUsed.push({ entries, id, kind });
      const next = entries.map((e) => (e.id === id ? { ...e, usage: (e.usage ?? 0) + 1 } : e));
      return { entries: next, entry: next.find((e) => e.id === id) };
    },
    stickerForScope: (entry, key) => {
      calls.scope.push({ entry, key });
      return { ...entry, scopedTo: key };
    }
  };
  const runtime = createStickerRuntime(deps);
  const assertSendAllowed = opts.assertSendAllowed ?? (() => { calls.assertSendAllowed++; });
  return { runtime, deps, state, calls, assertSendAllowed };
}

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

const STICKER = { id: 's1', url: 'https://example.invalid/a.png' };

test('createStickerRuntime 导出与原接口一致的两个函数', () => {
  const h = harness();
  assert.equal(typeof h.runtime.syncStickerLibrary, 'function');
  assert.equal(typeof h.runtime.sendStickerV2Now, 'function');
  assert.equal(h.runtime.syncStickerLibrary.name, 'syncStickerLibrary');
  assert.equal(h.runtime.sendStickerV2Now.name, 'sendStickerV2Now');
  assert.equal(h.runtime.sendStickerV2Now.length, 4);
});

test('sync: sticker.enabled === false 直接返回 null 且不请求', async () => {
  const h = harness({ cfg: { socialV2: { sticker: { enabled: false } } } });
  assert.equal(await h.runtime.syncStickerLibrary(true), null);
  assert.equal(h.calls.bot.length, 0);
  assert.equal(h.calls.http.length, 0);
  assert.equal(h.calls.save, 0);
});

test('sync: TTL 内命中缓存返回当前状态，不请求', async () => {
  const h = harness({ entries: [STICKER], syncedAt: Date.now() });
  const res = await h.runtime.syncStickerLibrary();
  assert.equal(res.fromCache, true);
  assert.deepEqual(res.entries, [STICKER]);
  assert.equal(res.syncedAt, h.state.syncedAt);
  assert.equal(h.calls.bot.length, 0);
  assert.equal(h.calls.merge.length, 0);
  assert.equal(h.calls.save, 0);
});

test('sync: 访问器动态读取变化状态（创建后被替换的 entries 可见）', async () => {
  const h = harness({ entries: [], syncedAt: Date.now() });
  const replaced = [{ id: 'later', url: 'https://example.invalid/l.png' }];
  h.state.entries = replaced;
  const res = await h.runtime.syncStickerLibrary();
  assert.equal(res.fromCache, true);
  assert.equal(res.entries, replaced);
});

test('sync: TTL 过期走 WS 同步并写回状态、保存', async () => {
  const fetched = [STICKER, { id: 's2', url: 'https://example.invalid/b.png' }];
  const old = Date.now() - 61000;
  const h = harness({ entries: [{ id: 'old', url: 'u' }], syncedAt: old, fetched });
  const res = await h.runtime.syncStickerLibrary();
  assert.equal(res.fromCache, false);
  assert.equal(res.via, 'ws');
  assert.equal(h.calls.bot.length, 1);
  assert.deepEqual(h.calls.bot[0], { action: 'fetch_custom_face_detail', params: { count: 100 } });
  assert.equal(h.calls.merge.length, 1);
  assert.equal(h.calls.merge[0].mergeOpts.complete, true);
  assert.deepEqual(h.state.entries.map((e) => e.id), ['old', 's1', 's2']);
  assert.ok(h.state.syncedAt > old);
  assert.equal(res.syncedAt, h.state.syncedAt);
  assert.equal(res.entries, h.state.entries);
  assert.equal(h.calls.save, 1);
  assert.ok(h.calls.log.some((line) => line.includes('已同步 QQ 收藏表情 2 个') && line.includes('via ws')));
});

test('sync: force=true 忽略 TTL 强制刷新', async () => {
  const h = harness({ entries: [STICKER], syncedAt: Date.now(), fetched: [STICKER] });
  const res = await h.runtime.syncStickerLibrary(true);
  assert.equal(res.fromCache, false);
  assert.equal(h.calls.bot.length, 1);
  assert.equal(h.calls.save, 1);
});

test('sync: syncTtlMs 非法时回落 60000，负数时为 0', async () => {
  const bad = harness({ cfg: { socialV2: { sticker: { enabled: true, syncTtlMs: 'abc' } } }, syncedAt: Date.now() - 59000 });
  assert.equal((await bad.runtime.syncStickerLibrary()).fromCache, true);
  assert.equal(bad.calls.bot.length, 0);
  bad.state.syncedAt = Date.now() - 61000;
  assert.equal((await bad.runtime.syncStickerLibrary()).fromCache, false);
  assert.equal(bad.calls.bot.length, 1);
  const neg = harness({ cfg: { socialV2: { sticker: { enabled: true, syncTtlMs: -5 } } }, syncedAt: Date.now() });
  const res = await neg.runtime.syncStickerLibrary();
  assert.equal(res.fromCache, false);
  assert.equal(neg.calls.bot.length, 1);
});

test('sync: maxListCount 裁剪到 1..500，缺省为 100', async () => {
  const cases = [[9999, 500], [0, 100], [-5, 1], [undefined, 100], [37, 37]];
  for (const [input, expected] of cases) {
    const cfg = { socialV2: { sticker: { enabled: true, maxListCount: input } } };
    const h = harness({ cfg });
    await h.runtime.syncStickerLibrary(true);
    assert.equal(h.calls.bot[0].params.count, expected, 'maxListCount=' + input);
  }
});

test('sync: merge 的 complete 依据 fetched.length < count', async () => {
  const two = [{ id: 'a', url: 'ua' }, { id: 'b', url: 'ub' }];
  const cfg = { socialV2: { sticker: { enabled: true, maxListCount: 2 } } };
  const h = harness({ cfg, fetched: two });
  await h.runtime.syncStickerLibrary(true);
  assert.equal(h.calls.merge[0].mergeOpts.complete, false);
  const h2 = harness({ cfg, fetched: [two[0]] });
  await h2.runtime.syncStickerLibrary(true);
  assert.equal(h2.calls.merge[0].mergeOpts.complete, true);
});

test('sync: WS 抛错时走 OneBot HTTP 兜底并标记 via http', async () => {
  const h = harness({
    botImpl: async () => { throw new Error('ws down'); },
    httpImpl: async () => ({ status: 'ok', retcode: 0, data: [{ id: 'h1', url: 'u' }] })
  });
  const res = await h.runtime.syncStickerLibrary(true);
  assert.equal(res.via, 'http');
  assert.equal(res.fromCache, false);
  assert.equal(h.calls.bot.length, 1);
  assert.equal(h.calls.http.length, 1);
  assert.deepEqual(h.calls.http[0], { action: 'fetch_custom_face_detail', params: { count: 100 } });
  assert.deepEqual(h.state.entries, [{ id: 'h1', url: 'u' }]);
  assert.ok(h.calls.log.some((line) => line.includes('WS 同步不可用') && line.includes('HTTP 兜底')));
  assert.equal(h.calls.save, 1);
});

test('sync: WS 返回非 ok 或 retcode 非 0 也触发 HTTP 兜底', async () => {
  for (const badResponse of [{ status: 'failed', retcode: 100 }, { status: 'ok', retcode: 7 }, null]) {
    const h = harness({
      botImpl: async () => badResponse,
      httpImpl: async () => ({ status: 'ok', retcode: 0, data: [{ id: 'h2', url: 'u' }] })
    });
    const res = await h.runtime.syncStickerLibrary(true);
    assert.equal(res.via, 'http');
    assert.equal(h.calls.http.length, 1);
    assert.deepEqual(h.state.entries, [{ id: 'h2', url: 'u' }]);
  }
});

test('sync: data 不是数组时放弃同步，不覆盖本地库、不保存', async () => {
  const local = [{ id: 'keep', url: 'uk' }];
  const h = harness({
    entries: local,
    syncedAt: 111,
    botImpl: async () => ({ status: 'ok', retcode: 0, data: { unexpected: true } })
  });
  const res = await h.runtime.syncStickerLibrary(true);
  assert.equal(res, null);
  assert.deepEqual(h.state.entries, local);
  assert.equal(h.state.syncedAt, 111);
  assert.equal(h.calls.merge.length, 0);
  assert.equal(h.calls.save, 0);
  assert.ok(h.calls.log.some((line) => line.includes('返回 data 不是数组')));
});

test('sync: HTTP 兜底返回非数组同样放弃，本地库不变', async () => {
  const local = [{ id: 'keep', url: 'uk' }];
  const h = harness({
    entries: local,
    syncedAt: 222,
    botImpl: async () => { throw new Error('ws down'); },
    httpImpl: async () => ({ status: 'ok', retcode: 0, data: null })
  });
  const res = await h.runtime.syncStickerLibrary(true);
  assert.equal(res, null);
  assert.deepEqual(h.state.entries, local);
  assert.equal(h.state.syncedAt, 222);
  assert.equal(h.calls.http.length, 1);
  assert.equal(h.calls.save, 0);
});

test('sync: WS 与 HTTP 都失败返回 null 且不保存', async () => {
  const local = [{ id: 'keep', url: 'uk' }];
  const h = harness({
    entries: local,
    syncedAt: 333,
    botImpl: async () => { throw new Error('ws down'); },
    httpImpl: async () => { throw new Error('http down'); }
  });
  const res = await h.runtime.syncStickerLibrary(true);
  assert.equal(res, null);
  assert.deepEqual(h.state.entries, local);
  assert.equal(h.state.syncedAt, 333);
  assert.equal(h.calls.save, 0);
  assert.ok(h.calls.log.some((line) => line.includes('同步收藏表情失败') && line.includes('http down')));
});

test('send: 完整发送链路（强制同步、reply/at 裁剪、下载、延迟、投递、统计、保存）', async () => {
  const h = harness({
    entries: [STICKER],
    syncedAt: Date.now(),
    fetched: [STICKER]
  });
  const res = await h.runtime.sendStickerV2Now('group:12345', 's1', { replyToMessageId: ' -42 ', atUserId: ' 123456 ', audience: 'group' }, h.assertSendAllowed);
  // 发送前强制同步：即便 syncedAt 是刚刚，也请求了 WS
  assert.equal(h.calls.bot.length, 1);
  assert.equal(h.calls.save, 2); // sync 保存一次，发送后更新统计再保存一次
  assert.deepEqual(res, { entry: { ...STICKER, usage: 1, scopedTo: 'group:12345' }, messageId: 'm-1' });
  assert.equal(h.calls.fetch.length, 1);
  assert.deepEqual(h.calls.fetch[0], { url: STICKER.url, maxBytes: MAX_MEDIA_BYTES, fetchOpts: { allowPorts: MEDIA_FETCH_ALLOW_PORTS } });
  assert.deepEqual(h.calls.randInt, [{ min: 800, max: 2000 }]);
  assert.deepEqual(h.calls.sleep, [800]);
  assert.equal(h.calls.post.length, 1);
  const posted = h.calls.post[0];
  assert.equal(posted.kind, 'group');
  assert.equal(posted.id, '12345');
  assert.deepEqual(posted.segments, [
    { type: 'reply', data: { id: '-42' } },
    { type: 'at', data: { qq: '123456' } },
    { type: 'image', data: { file: 'base64://' + Buffer.from('img-bytes').toString('base64') } }
  ]);
  assert.equal(posted.options.timeoutMs, 15000);
  assert.deepEqual(posted.options.info, { kind: 'sticker', preview: '[表情包]' });
  assert.equal(typeof posted.options.beforeSubmit, 'function');
  assert.equal(h.calls.assertSendAllowed, 2); // 顶部一次 + beforeSubmit 一次
  assert.deepEqual(h.calls.mediaBlocked, [{ key: 'group:12345', kind: 'sticker', audience: 'group' }]);
  assert.equal(h.calls.markUsed.length, 1);
  assert.deepEqual(h.calls.markUsed[0], { entries: [STICKER], id: 's1', kind: 'sticker' });
  assert.deepEqual(h.state.entries, [{ ...STICKER, usage: 1 }]);
  assert.equal(h.calls.save, 2);
  assert.deepEqual(h.calls.scope, [{ entry: { ...STICKER, usage: 1 }, key: 'group:12345' }]);
});

test('send: replyToMessageId 非零整数校验', async () => {
  for (const bad of ['0', 'abc', '1.5', '-0', '+5', '12 34']) {
    const h = harness({ entries: [STICKER] });
    await assert.rejects(
      h.runtime.sendStickerV2Now('group:1', 's1', { replyToMessageId: bad }, h.assertSendAllowed),
      /replyToMessageId 必须是非零整数/,
      'replyToMessageId=' + JSON.stringify(bad)
    );
    assert.equal(h.calls.fetch.length, 0);
    assert.equal(h.calls.post.length, 0);
    assert.equal(h.calls.save, 1); // 仅强制同步成功保存一次，未进入发送统计
  }
  const h = harness({ entries: [STICKER] });
  await h.runtime.sendStickerV2Now('group:1', 's1', { replyToMessageId: -7 }, h.assertSendAllowed);
  assert.deepEqual(h.calls.post[0].segments[0], { type: 'reply', data: { id: '-7' } });
});

test('send: replyToMessageId 为空白/缺省时不加 reply 段', async () => {
  for (const val of [undefined, null, '', '   ']) {
    const h = harness({ entries: [STICKER] });
    await h.runtime.sendStickerV2Now('group:1', 's1', { replyToMessageId: val }, h.assertSendAllowed);
    assert.deepEqual(h.calls.post[0].segments, [
      { type: 'image', data: { file: 'base64://' + Buffer.from('img-bytes').toString('base64') } }
    ]);
  }
});

test('send: atUserId 必须为纯数字且不能为 all', async () => {
  for (const bad of ['all', 'abc', '12a', '-5', '1.5', 'ALL']) {
    const h = harness({ entries: [STICKER] });
    await assert.rejects(
      h.runtime.sendStickerV2Now('group:1', 's1', { atUserId: bad }, h.assertSendAllowed),
      /atUserId 必须是正整数 QQ 号/,
      'atUserId=' + JSON.stringify(bad)
    );
    assert.equal(h.calls.fetch.length, 0);
    assert.equal(h.calls.post.length, 0);
  }
  const h = harness({ entries: [STICKER] });
  await h.runtime.sendStickerV2Now('group:1', 's1', { atUserId: 778899 }, h.assertSendAllowed);
  assert.deepEqual(h.calls.post[0].segments[0], { type: 'at', data: { qq: '778899' } });
});

test('send: 条目缺少图片地址时报错且不下载不投递', async () => {
  const h = harness({ entries: [{ id: 'nourl', url: '' }] });
  await assert.rejects(
    h.runtime.sendStickerV2Now('private:9', 'nourl', {}, h.assertSendAllowed),
    /表情 nourl 没有可发送的图片地址/
  );
  assert.equal(h.calls.fetch.length, 0);
  assert.equal(h.calls.post.length, 0);
  assert.equal(h.calls.save, 1);
});

test('send: 下载失败时包装真实原因并带条目 id', async () => {
  const h = harness({
    entries: [STICKER],
    fetchImpl: async () => { throw new Error('超过大小上限 123456'); }
  });
  await assert.rejects(
    h.runtime.sendStickerV2Now('private:9', 's1', {}, h.assertSendAllowed),
    /表情 s1 的图片下载失败：超过大小上限 123456/
  );
  assert.equal(h.calls.post.length, 0);
  assert.equal(h.calls.save, 1);
});

test('send: 投递状态非 sent 调用 deliveryError 且不更新统计不保存', async () => {
  const failedDelivery = { status: 'failed', messageId: 'x' };
  const h = harness({
    entries: [STICKER],
    postImpl: async (kind, id, segments, options) => {
      if (options?.beforeSubmit) options.beforeSubmit();
      return failedDelivery;
    }
  });
  await assert.rejects(
    h.runtime.sendStickerV2Now('private:9', 's1', {}, h.assertSendAllowed),
    /delivery failed: failed/
  );
  assert.equal(h.calls.deliveryError.length, 1);
  assert.equal(h.calls.deliveryError[0], failedDelivery);
  assert.equal(h.calls.markUsed.length, 0);
  assert.deepEqual(h.state.entries, [STICKER]);
  assert.equal(h.calls.save, 1);
});

test('send: 顶部 assertSendAllowed 抛错时下载已完成但不投递', async () => {
  let n = 0;
  const h = harness({ entries: [STICKER] });
  const assertSendAllowed = () => { n++; throw new Error('当前禁止发送'); };
  await assert.rejects(
    h.runtime.sendStickerV2Now('private:9', 's1', {}, assertSendAllowed),
    /当前禁止发送/
  );
  assert.equal(n, 1);
  assert.equal(h.calls.fetch.length, 1);
  assert.equal(h.calls.post.length, 0);
  assert.equal(h.calls.markUsed.length, 0);
});

test('send: beforeSubmit 二次 assertSendAllowed 抛错时不投递、不统计', async () => {
  let n = 0;
  const h = harness({ entries: [STICKER] });
  const assertSendAllowed = () => { n++; if (n >= 2) throw new Error('发送许可已失效'); };
  await assert.rejects(
    h.runtime.sendStickerV2Now('private:9', 's1', {}, assertSendAllowed),
    /发送许可已失效/
  );
  assert.equal(n, 2);
  assert.equal(h.calls.post.length, 1);
  assert.equal(h.calls.deliveries.length, 0);
  assert.equal(h.calls.mediaBlocked.length, 0);
  assert.equal(h.calls.markUsed.length, 0);
  assert.equal(h.calls.save, 1);
});

test('send: beforeSubmit 中 mediaBlocked 命中时抛出「表情授权已失效」且不投递', async () => {
  const h = harness({ entries: [STICKER], mediaBlocked: () => true });
  await assert.rejects(
    h.runtime.sendStickerV2Now('group:1', 's1', { audience: 'group' }, h.assertSendAllowed),
    /表情授权已失效/
  );
  assert.deepEqual(h.calls.mediaBlocked, [{ key: 'group:1', kind: 'sticker', audience: 'group' }]);
  assert.equal(h.calls.deliveries.length, 0);
  assert.equal(h.calls.markUsed.length, 0);
  assert.equal(h.calls.save, 1);
});

test('send: 强制同步失败返回 null 时回退使用本地缓存条目', async () => {
  const h = harness({
    entries: [STICKER],
    syncedAt: 444,
    botImpl: async () => { throw new Error('ws down'); },
    httpImpl: async () => ({ status: 'ok', retcode: 0, data: 'bad' })
  });
  const res = await h.runtime.sendStickerV2Now('private:9', 's1', {}, h.assertSendAllowed);
  assert.equal(res.messageId, 'm-1');
  assert.equal(res.entry.id, 's1');
  assert.equal(h.calls.bot.length, 1);
  assert.equal(h.calls.http.length, 1);
  assert.deepEqual(h.calls.resolve[0].entries, [STICKER]); // 同步失败时 resolve 用的是本地缓存条目
  assert.ok(h.calls.log.some((line) => line.includes('返回 data 不是数组')));
});

test('send: 强制同步拿到新条目后 resolve 使用同步后的列表', async () => {
  const fresh = { id: 'fresh', url: 'https://example.invalid/fresh.png' };
  const h = harness({ entries: [], syncedAt: 0, fetched: [fresh] });
  const res = await h.runtime.sendStickerV2Now('private:9', 'fresh', {}, h.assertSendAllowed);
  assert.equal(res.entry.id, 'fresh');
  assert.deepEqual(h.calls.resolve[0].entries, [fresh]);
  assert.equal(h.calls.fetch[0].url, fresh.url);
});

let passed = 0;
let failed = 0;
for (const t of tests) {
  try {
    await t.fn();
    passed++;
    console.log('ok - ' + t.name);
  } catch (error) {
    failed++;
    console.error('not ok - ' + t.name);
    console.error(error?.stack ?? String(error));
  }
}
console.log(`\n${passed} passed, ${failed} failed, ${tests.length} total`);
if (failed > 0) process.exitCode = 1;
