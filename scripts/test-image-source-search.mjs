import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { bridgeHarness } from './audit-bridge-harness.mjs';
import { findCoserAnywhere, lookupImage, selectCoserImage } from '../src/image-lookup.js';
import { runSearchAttempt } from '../src/search-deadline.js';
import { crossCheckXImagePack, lookupXImageSource } from '../src/x-image-source.js';
import { parseYandexImageSources, yandexImageSources } from '../src/image-source-yandex.js';
import { discoverXImagePosts, extractPostIds, makePostImageVerifier, rankImageSourcePages } from '../src/x-image-candidates.js';
import { sameImageSample } from '../src/same-image.js';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+k3ioAAAAASUVORK5CYII=', 'base64');
const noMatch = async () => ({ ok: false, status: 'no_match' });
const scene = { title: { native: '测试动画' }, episode: 1, at: '2:05', similarity: 0.98, anilist: 123 };
const ACCOUNT_CARD = '🎯 鱼鱼找鸡结果\n🌐 平台：Twitter\n👤 名字：测试发布者\n🆔 账号：@real_poster\n🔗 https://x.com/real_poster';

test('bytes alone can produce a real anime result while another engine hangs', async () => {
  const result = await lookupImage('', {
    imageBuffer: PNG, totalBudgetMs: 100, providers: {
      tracemoe: async (buffer) => {
        assert.deepEqual(buffer, PNG);
        return { ok: true, results: [scene] };
      },
      saucenao: async () => new Promise(() => {}),
      baidu: async () => { throw new Error('not reachable'); },
      download: async () => assert.fail('already have bytes')
    }
  });
  assert.equal(result.status, 'matched');
  assert.equal(result.via, 'tracemoe');
  assert.equal(result.verdict.works, '测试动画 第1集');
  assert.equal(result.verdict.name, '');
  assert.equal(result.results[0].at, '2:05');
  assert.equal(result.attempts.find((a) => a.source === 'saucenao').status, 'timeout');
});

test('an illustration-only hit preserves artist, work and original source', async () => {
  const result = await lookupImage('', {
    imageBuffer: PNG, providers: {
      tracemoe: noMatch, baidu: noMatch,
      saucenao: async () => ({ ok: true, confident: true,
        best: { artist: 'Artist', pixivId: '12', similarity: 94, url: 'https://www.pixiv.net/artworks/12' } })
    }
  });
  assert.equal(result.status, 'matched');
  assert.equal(result.verdict.artist, 'Artist');
  assert.equal(result.verdict.works, 'pixiv #12');
  assert.equal(result.verdict.sourceUrl, 'https://www.pixiv.net/artworks/12');
});

test('public image is downloaded once; similar Bing image is never presented as the original', async () => {
  let downloads = 0;
  const url = 'https://images.example/test.png';
  const result = await lookupImage(url, {
    providers: {
      download: async () => { downloads++; return { buffer: PNG }; },
      tracemoe: noMatch, saucenao: noMatch, baidu: noMatch,
      bing: async (input) => {
        assert.equal(input, url);
        return { ok: true, identifiedAs: '无关内容', dups: [{ url: 'https://images.example/different.png' }] };
      }
    }
  });
  assert.equal(downloads, 1);
  assert.equal(result.status, 'clues');
  assert.equal(result.verdict.name, '');
  assert.equal(result.bestImage, '');
});

test('distinguishes input error, an engine returning no match, and all engines unavailable', async () => {
  const bad = await lookupImage('', { imageBuffer: Buffer.from('not an image') });
  assert.equal(bad.status, 'input_error');
  const miss = await lookupImage('', { imageBuffer: PNG, animeOnly: true, providers: { tracemoe: noMatch } });
  assert.equal(miss.status, 'no_match');
  const down = await lookupImage('', { imageBuffer: PNG, animeOnly: true,
    providers: { tracemoe: async () => ({ ok: false, status: 'rate_limited' }) } });
  assert.equal(down.status, 'unavailable');
});

test('named search skips unrelated accounts and images, then skips a dead matching link', async () => {
  const result = await findCoserAnywhere('Alice', {
    providers: {
      users: async () => ({ ok: true, users: [{ handle: 'other', name: 'Bob', bio: 'cosplay' }] }),
      media: async () => assert.fail('unrelated account'),
      bing: async () => ({ ok: true, images: [
        { url: 'https://example.com/unrelated.jpg', title: 'Alicette cosplay' },
        { url: 'https://example.com/large.jpg', title: 'Alice cosplay', w: 1000, h: 1500 },
        { url: 'https://example.com/next.jpg', title: 'Alice cosplay' }
      ] }),
      download: async (url) => {
        if (!url.endsWith('/next.jpg')) throw new Error('expired link');
        return { buffer: PNG };
      }
    }
  });
  assert.equal(result.best.image, 'https://example.com/next.jpg');
  assert.deepEqual(result.imageBuffer, PNG);
  assert.equal(result.candidates.length, 2);
  assert.equal(result.confident, false);
  assert.ok(!result.attempts.some((a) => a.source === 'x-media'));
});

test('overlapping QQ requests share only an exact message, using gateway files without URLs', async () => {
  const input = [];
  const key = 'group:456';
  const h = await bridgeHarness({ globals: {
    runSearchAttempt,
    lookupImage: async (url, { imageBuffer }) => {
      input.push([url, imageBuffer]);
      await delay(20);
      return { ok: true, status: 'matched', verdict: { anime: '测试动画' }, results: [scene] };
    }
  } });
  try {
    h.setMode('reserved2');
    h.bot.getMessage = async (ref) => ({ group_id: ref === 11 ? 999 : 456,
      message: [{ type: 'image', data: { file: 'fixture-' + ref + '.png' } }] });
    const requests = [1, 2, 3].map((n) => h.handleIncoming('group', 456, {
      user_id: 123, self_id: 9999, message_id: 800 + n,
      message: [{ type: 'reply', data: { id: n === 3 ? 11 : 10 } }, { type: 'text', data: { text: '/认图' } }]
    }, h.cfg));
    await Promise.all(requests);
    for (let i = 0; i < 100 && h.calls.sent.length < 3; i++) await delay(10);
    assert.equal(input.length, 1);
    assert.equal(input[0][0], '');
    assert.ok(Buffer.isBuffer(input[0][1]));
    assert.deepEqual(h.calls.images, ['fixture-10.png']);
    assert.ok(h.calls.sent.some((m) => m.text.includes('测试动画')));
    assert.ok(h.calls.sent.some((m) => m.text.includes('没有可反查的图片')));
  } finally { await h.close(); }
});

test('find command sends validated bytes directly; next stays in the same candidate list', async () => {
  const first = { image: 'https://example.com/first.jpg', source: 'bing' };
  const next = { image: 'https://example.com/next.jpg', source: 'x',
    handle: 'real_poster', displayName: '测试发布者', verifiedSource: true };
  const h = await bridgeHarness({ globals: {
    findCoserAnywhere: async () => ({ ok: true, best: first, imageBuffer: PNG, candidates: [first, next], ms: 1, attempts: [] }),
    selectCoserImage: (candidates, opts) => selectCoserImage(candidates, { ...opts, download: async () => ({ buffer: PNG }) })
  }, config: { sendDelayMs: 0 } });
  try {
    h.setMode('reserved2');
    const incoming = (text, id) => h.handleIncoming('group', 456, {
      user_id: 123, self_id: 9999, message_id: id, message: [{ type: 'text', data: { text } }]
    }, h.cfg);
    await incoming('/找鸡 Alice', 101);
    for (let i = 0; i < 100 && h.calls.sent.length < 3; i++) await delay(10);
    assert.equal(h.calls.sent[1].text[0].type, 'image');
    assert.match(h.calls.sent[2].text, /未核实/);
    await delay(20);
    await incoming('换一张', 102);
    for (let i = 0; i < 100 && h.calls.sent.length < 5; i++) await delay(10);
    assert.equal(h.calls.sent[3].text[0].type, 'image');
    assert.equal(h.calls.sent[4].text, ACCOUNT_CARD);
    assert.equal(h.calls.prompts.length, 0);
  } finally { await h.close(); }
});

test('X lookup reports the verified publisher of a same-image post and leaves other links as clues', async () => {
  const result = await lookupXImageSource(PNG, {
    providers: {
      vision: async () => ({ ok: true, pages: [
        { url: 'https://twitter.com/old_name/status/123456789012345678/photo/1', fullMatches: ['https://pbs.twimg.com/media/test.jpg'] },
        { url: 'https://x.com/visual_only/status/223456789012345678', partialMatches: ['https://pbs.twimg.com/media/test2.jpg'] },
        { url: 'https://x.com.evil.example/fake/status/323456789012345678', fullMatches: ['fake'] }
      ] }),
      yandex: noMatch,
      saucenao: noMatch,
      baidu: async () => ({ ok: true, guess: '@Lookalike', sources: [{ url: 'https://x.com/Lookalike' }] })
    },
    verifyImage: () => async (postId) => postId === '123456789012345678'
      ? { postId, handle: 'current_name', displayName: '公开昵称' } : null
  });
  assert.equal(result.status, 'matched');
  assert.deepEqual(result.accounts.map((a) => a.handle), ['current_name']);
  assert.deepEqual(result.candidates.map((a) => a.handle), ['visual_only']);
  assert.equal(result.accounts[0].postUrl, 'https://x.com/current_name/status/123456789012345678');
  assert.equal(result.accounts[0].displayName, '公开昵称');
});

test('even a high-scoring indexed X post remains a candidate if its photo does not match', async () => {
  const result = await lookupXImageSource(PNG, {
    providers: { vision: noMatch, baidu: noMatch, yandex: noMatch, saucenao: async () => ({ ok: true, results: [
      { url: 'https://www.pixiv.net/artworks/123', links: ['https://x.com/reposter/status/223456789012345678'], similarity: 97 }
    ] }) },
    verifyImage: () => async () => null,
    discoverPosts: async () => []
  });
  assert.equal(result.status, 'clues');
  assert.equal(result.accounts.length, 0);
  assert.equal(result.candidates.length, 1);
});

test('replying to a forwarded image pack looks up the requested image, including nested packs', async () => {
  const image = (file) => ({ type: 'image', data: { file } });
  const forward = (id) => ({ type: 'forward', data: { id } });
  const results = [];
  const h = await bridgeHarness({
    config: { sendDelayMs: 0 },
    fixtures: { forward: {
      pack: { messages: [{ message: [image('pic-first.png')] }, { message: [forward('nested')] }] },
      nested: { messages: [{ message: [image('pic-second.png'), image('pic-third.png')] }, { message: [forward('pack')] }] },
      foreign: { messages: [{ message: [image('private.png')] }] }
    } },
    globals: {
      runSearchAttempt,
      lookupXImageSource: async (buffer) => {
        results.push(buffer);
        return { status: 'matched', accounts: [{ handle: 'real_poster', displayName: '测试发布者',
          postUrl: 'https://x.com/real_poster/status/123456789' }] };
      }
    }
  });
  try {
    h.setMode('reserved2');
    h.bot.getMessage = async (ref) => ({ group_id: ref === 20 ? 456 : 999, message: [forward(ref === 20 ? 'pack' : 'foreign')] });
    const invoke = (cmd, ref, msgId) => h.handleIncoming('group', 456, {
      user_id: 123, self_id: 9999, message_id: msgId,
      message: [{ type: 'reply', data: { id: ref } }, { type: 'text', data: { text: cmd } }]
    }, h.cfg);
    await invoke('/找账号 第3张', 20, 401);
    for (let i = 0; i < 100 && !h.calls.sent.length; i++) await delay(10);
    assert.deepEqual(h.calls.images, ['pic-third.png']);
    assert.equal(results.length, 1);
    assert.equal(h.calls.sent[0].text, ACCOUNT_CARD);
    await invoke('/找鸡', 21, 402);
    for (let i = 0; i < 100 && h.calls.sent.length < 2; i++) await delay(10);
    assert.ok(!h.calls.raw.some((r) => r.params.id === 'foreign'));
    assert.equal(results.length, 1);
    assert.match(h.calls.sent[1].text, /没有可反查的图片/);
  } finally {
    await h.close();
  }
});

test('Yandex sources come from image result cards; source-page embeds are only candidates', async () => {
  const article = 'https://example.org/public-story';
  const state = {
    initialState: {
      cbirPreview: { cbirId: 'fixture' },
      cbirSites: { sites: [{ url: article, title: 'Public cosplay convention photo article',
        originalImage: { url: 'https://pbs.twimg.com/media/fixture.jpg' } }] },
      cbirSimilar: { sites: [{ url: 'https://x.com/other/status/223456789' }] }
    }
  };
  const html = '<div data-state="' + JSON.stringify(state).replaceAll('"', '&quot;') + '"></div>';
  const collected = parseYandexImageSources(html);
  assert.deepEqual(collected.pages.map((p) => p.url), [article]);
  const ids = await discoverXImagePosts(collected.pages, {
    deadline: Date.now() + 1000,
    search: async () => ({ results: Array.from({ length: 15 }, (_, i) => ({ url: 'https://example.com/search-hit-' + i })) }),
    readPage: async (url) => url === article
      ? '<a href="https://twitter.com/embed/status/123456789"></a>' +
        '<a href="https://twitter.com.evil.example/bogus/status/323456789"></a>'
      : ''
  });
  assert.deepEqual(ids, ['123456789']);
  assert.deepEqual(extractPostIds('https://platform.twitter.com/embed/Tweet.html?id=423456789'), ['423456789']);
  assert.deepEqual(extractPostIds('<twitter-widget data-tweet-id="523456789"></twitter-widget>'), ['523456789']);
  assert.deepEqual(extractPostIds('https%3A%2F%2Fx.com%2Fsomebody%2Fstatus%2F623456789'), ['623456789']);
});

test('a page with verified pixels outranks a visually similar page even if the latter uses the X image CDN', async () => {
  const pages = [
    { url: 'https://example.org/lookalike', imageUrl: 'https://pbs.twimg.com/media/similar.jpg' },
    { url: 'https://example.org/exact', imageUrl: 'https://cdn.example.org/confirmed.jpg' }
  ];
  const ranked = await rankImageSourcePages(PNG, pages, {
    deadline: Date.now() + 1000,
    download: async (url) => ({ buffer: url.endsWith('/confirmed.jpg') ? PNG : Buffer.from('different') }),
    matches: async (image) => PNG.equals(image)
  });
  assert.deepEqual(ranked.map((p) => [p.url, p.imageMatch]), [[pages[1].url, true], [pages[0].url, false]]);
});

test('a repost link becomes a published result only when the post contains the same complete image', async () => {
  const check = (input) => makePostImageVerifier(input, {
    readPost: async (postId) => ({ postId, handle: postId === '123456789' ? 'actual' : 'other',
      postUrl: 'https://x.com/actual/status/' + postId, images: ['https://pbs.twimg.com/media/' + postId + '.jpg'] }),
    download: async (url) => ({ buffer: url.includes('123456789') ? PNG : Buffer.from('some other photo') }),
    sample: async () => null
  });
  const result = await lookupXImageSource(PNG, {
    providers: { vision: noMatch, baidu: noMatch, saucenao: noMatch,
      yandex: async () => ({ ok: true, pages: [{ url: 'https://example.org/note' }] }) },
    discoverPosts: async () => ['223456789', '123456789'],
    verifyImage: check
  });
  assert.equal(result.status, 'matched');
  assert.deepEqual(result.accounts.map((p) => p.handle), ['actual']);
  assert.equal(result.accounts[0].evidence, '已比对 X 帖子的原图');
});

test('whole-image comparison tolerates small encoding changes and rejects different compositions', () => {
  const image = Buffer.from(Array.from({ length: 64 * 64 * 3 }, (_, i) => Math.floor(i / (64 * 3)) * 3));
  const encodedAgain = Buffer.from(image.map((pixel) => pixel + 4));
  assert.ok(sameImageSample(image, encodedAgain));
  assert.ok(!sameImageSample(image, Buffer.from(encodedAgain).reverse()));
  assert.ok(!sameImageSample(Buffer.alloc(image.length), Buffer.alloc(image.length)));
});

test('whole-image comparison tolerates paired narrow borders without accepting a different picture', () => {
  const size = 64;
  const image = Buffer.from(Array.from({ length: size * size * 3 }, (_, i) => {
    const x = Math.floor(i / 3) % size;
    const y = Math.floor(i / (size * 3));
    return 48 + x * 2 + y;
  }));
  const framed = Buffer.alloc(image.length);
  for (let y = 5; y < size - 5; y++) {
    const src = Math.round((y - 5) * 63 / 53) * size * 3;
    image.copy(framed, y * size * 3, src, src + size * 3);
  }
  assert.ok(sameImageSample(image, framed));
  assert.ok(!sameImageSample(Buffer.from(image).reverse(), framed));
});

test('a same-pack post can recover a second photo but its account is not copied to an unrelated photo', async () => {
  const post = { postId: '123456789', handle: 'poster', matched: true };
  const unrelated = Buffer.from('unrelated input');
  const results = await crossCheckXImagePack([
    { index: 2, buffer: PNG }, { index: 3, buffer: unrelated }
  ], [
    { index: 1, status: 'matched', accounts: [post] },
    { index: 2, status: 'no_match', accounts: [] },
    { index: 3, status: 'no_match', accounts: [] }
  ], {
    verifyImage: (input) => async (id) => input === PNG && id === post.postId ? post : null
  });
  assert.equal(results[1].status, 'matched');
  assert.equal(results[1].accounts[0].handle, 'poster');
  assert.equal(results[2].status, 'no_match');
});

test('quoted posts are independently checked and verified matches are listed oldest first', async () => {
  const newer = '323456789', older = '123456789', unrelated = '223456789';
  const calls = [];
  const result = await lookupXImageSource(PNG, {
    providers: { vision: noMatch, baidu: noMatch, saucenao: noMatch, yandex: async () => ({
      ok: true, pages: [{ url: 'https://x.com/repost/status/' + newer }]
    }) },
    verifyImage: () => async (id) => {
      calls.push(id);
      if (id === newer) return { handle: 'repost', postId: id, relatedPostIds: [older, unrelated] };
      if (id === older) return { handle: 'early_publisher', postId: id };
      return null;
    }
  });
  assert.deepEqual(calls, [newer, older, unrelated]);
  assert.deepEqual(result.accounts.map((account) => account.handle), ['early_publisher', 'repost']);
});

test('Yandex uses its alternate host for an outage and stops on an explicit rate limit', async () => {
  const html = '<div data-state="' + JSON.stringify({ initialState: {
    cbirPreview: { cbirId: 'id' }, cbirSites: { sites: [{ url: 'https://example.com/source' }] }
  } }).replaceAll('"', '&quot;') + '"></div>';
  const hosts = [];
  const result = await yandexImageSources(PNG, { fetcher: async (url) => {
    hosts.push(url.hostname);
    if (url.hostname === 'yandex.ru') return new Response('', { status: 503 });
    if (url.pathname.endsWith('/touch/search')) return Response.json({ blocks: [{ params: {
      cbirId: 'id', originalImageUrl: 'https://cdn.example.com/p.png'
    } }] });
    return new Response(html);
  } });
  assert.equal(result.pages[0].url, 'https://example.com/source');
  assert.deepEqual(hosts, ['yandex.ru', 'yandex.com', 'yandex.com']);
  const limited = [];
  const noRetry = await yandexImageSources(PNG, { fetcher: async (url) => {
    limited.push(url.hostname);
    return new Response('', { status: 429 });
  } });
  assert.equal(noRetry.status, 'rate_limited');
  assert.deepEqual(limited, ['yandex.ru']);
});

test('reposted identical QQ bytes can reuse a confirmed X result in the same room', async () => {
  let calls = 0;
  const h = await bridgeHarness({ config: { sendDelayMs: 0 }, globals: {
    runSearchAttempt,
    lookupXImageSource: async () => {
      calls++;
      return { status: 'matched', accounts: [{ handle: 'real_poster', displayName: '测试发布者', matched: true }] };
    }
  } });
  try {
    h.setMode('reserved2');
    for (let i = 1; i <= 2; i++) {
      await h.handleIncoming('group', 456, { user_id: 123, self_id: 9999, message_id: 800 + i,
        message: [{ type: 'image', data: { file: 'copy-' + i + '.png' } },
          { type: 'text', data: { text: '/找账号' } }] }, h.cfg);
      for (let j = 0; j < 100 && h.calls.sent.length < i; j++) await delay(10);
    }
    assert.equal(h.calls.sent.length, 2);
    assert.equal(calls, 1);
  } finally { await h.close(); }
});
