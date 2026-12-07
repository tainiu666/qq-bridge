import { looksLikeImageBuffer } from './safe-fetch.js';
import { baiduImageUpload, googleVisionWebDetection, saucenaoSearch } from './reverse-engines.js';
import { runSearchAttempt } from './search-deadline.js';
import { httpRequest } from './http-client.js';
import { yandexImageSources } from './image-source-yandex.js';
import { discoverXImagePosts, makeImageMatcher, makePostImageVerifier, rankImageSourcePages } from './x-image-candidates.js';

function xPost(link) {
  try {
    const url = new URL(link);
    if (url.protocol !== 'https:' || url.port || url.username || url.password) return null;
    if (!/^(?:(?:www|mobile)\.)?(?:x\.com|twitter\.com)$/i.test(url.hostname)) return null;
    const match = /^\/([A-Za-z0-9_]{1,15})\/status\/(\d{8,25})(?:\/(?:photo|video)\/\d+)?\/?$/i.exec(url.pathname);
    if (!match || /^(i|intent|share|home)$/i.test(match[1])) return null;
    return { handle: match[1], postId: match[2], postUrl: 'https://x.com/' + match[1] + '/status/' + match[2] };
  } catch { return null; }
}

export async function readXPostAuthor(post, { timeoutMs = 2500 } = {}) {
  const endpoint = 'https://publish.twitter.com/oembed?omit_script=true&url=' +
    encodeURIComponent('https://twitter.com/' + post.handle + '/status/' + post.postId);
  const response = await httpRequest(endpoint, { timeoutMs, accept: 'application/json', curlFallback: false });
  if (!response.ok) return { ok: false, error: response.error || 'X 帖子无法核验' };
  try {
    const data = JSON.parse(response.body);
    const author = new URL(data.author_url);
    const name = /^\/([A-Za-z0-9_]{1,15})\/?$/.exec(author.pathname);
    if (!name || !/^(?:www\.)?(?:twitter\.com|x\.com)$/i.test(author.hostname) ||
      author.protocol !== 'https:' || xPost(data.url)?.postId !== post.postId) {
      return { ok: false, error: 'X 没返回可核对的发布账号' };
    }
    return { ok: true, handle: name[1], displayName: typeof data.author_name === 'string' ? data.author_name : '' };
  } catch {
    return { ok: false, error: 'X 发布账号解析失败' };
  }
}

// A post's publisher may be a reposter. Never infer the identity of the person
// in the photo from a page title, a visually similar image, or an @mention.
export async function lookupXImageSource(buffer, {
  timeoutMs = 23000, providers = {}, discoverPosts = discoverXImagePosts,
  rankPages = rankImageSourcePages, verifyImage = makePostImageVerifier
} = {}) {
  if (!Buffer.isBuffer(buffer) || buffer.length > 10 * 1024 * 1024 || !looksLikeImageBuffer(buffer)) {
    return { status: 'input_error', accounts: [], candidates: [], error: '需要 10 MB 内的 PNG、JPEG、GIF 或 WebP 图片' };
  }
  const started = Date.now();
  const deadline = started + timeoutMs;
  const engines = { vision: googleVisionWebDetection, saucenao: saucenaoSearch, baidu: baiduImageUpload,
    yandex: yandexImageSources, ...providers };
  // 【2026-11-25 放宽腿级上限】实测 yandex 首页就要 12.1s（curl）、SauceNAO 上传搜索常超过 10s，
  // 原来 10s / 12.5s 的闸让这两条腿全砍在自己家里——日志里的 saucenao:timeout / yandex:timeout
  // 有一半是自我超时，不是站点死了。现在给到 14s / 14.5s / 16s，总闸仍是 timeoutMs（默认 23s）。
  const legCap = (source) => (source === 'yandex' ? 16000 : source === 'baidu' ? 14500 : 14000);
  const reports = await Promise.all(Object.entries(engines).map(([source, run]) =>
    runSearchAttempt(source, Math.min(deadline, started + legCap(source)), (remaining) =>
      run(buffer, { timeoutMs: remaining }))));
  const [vision, sauce, baidu, yandex] = ['vision', 'saucenao', 'baidu', 'yandex'].map((name) =>
    reports.find((r) => r.attempt.source === name)?.result);
  const posts = new Map();
  const add = (url, evidence, priority) => {
    const post = xPost(url);
    if (!post) return;
    const prev = posts.get(post.postId);
    if (!prev || priority > prev.priority) posts.set(post.postId, { ...post, evidence, priority, matched: false });
  };
  if (vision?.ok) {
    for (const page of vision.pages || []) {
      if (page.fullMatches?.length || page.partialMatches?.length) {
        add(page.url, page.fullMatches?.length ? '网页索引匹配到同图' : '网页索引仅匹配到局部', page.fullMatches?.length ? 4 : 1);
      }
    }
  }
  if (sauce?.ok) {
    for (const hit of sauce.results || (sauce.best ? [sauce.best] : [])) {
      // A link on an indexed image card is still only a lead. A post
      // must contain the same photo before we can report its publisher.
      for (const url of [hit.url, ...(hit.links || [])]) {
        const similarity = Number(hit.similarity);
        add(url, similarity >= 90 ? 'SauceNAO 图像匹配 ' + similarity + '%' : 'SauceNAO 相似图', similarity >= 90 ? 3 : 1);
      }
    }
  }
  if (baidu?.ok) {
    for (const page of baidu.sources || []) add(page.url, '百度识图来源候选', 1);
  }
  if (yandex?.ok) {
    for (const page of yandex.pages || []) add(page.url, 'Yandex 同图来源候选', 2);
  }
  const attempts = reports.map((r) => r.attempt);
  const matches = makeImageMatcher(buffer);
  const checkPost = verifyImage(buffer, { matches });
  const checkedIds = new Set();
  const linkedIds = new Set();
  const verifyBatch = async (ids) => {
    if (!ids.length || deadline - Date.now() < 800) return false;
    const start = Date.now();
    const hits = await Promise.all(ids.map(async (id) => {
      checkedIds.add(id);
      return checkPost(id, Math.min(deadline, start + 4200)).catch(() => null);
    }));
    const matching = hits.filter((p, i) => p?.postId === ids[i] && /^[A-Za-z0-9_]{1,15}$/.test(p?.handle || ''));
    attempts.push({ source: 'x-post-image', ok: matching.length > 0, status: matching.length ? 'match' : 'no_match',
      ms: Date.now() - start, error: '' });
    for (const { handle, displayName, postId, relatedPostIds } of matching) {
      posts.set(postId, { handle, displayName, postId, postUrl: 'https://x.com/' + handle + '/status/' + postId,
        matched: true, evidence: '已比对 X 帖子的原图' });
      for (const id of relatedPostIds || []) if (typeof id === 'string' && /^\d{8,25}$/.test(id)) linkedIds.add(id);
    }
    return matching.length > 0;
  };
  const direct = [...posts.values()].sort((a, b) => b.priority - a.priority).map((p) => p.postId);
  const directHit = await verifyBatch(direct.slice(0, 4));
  if (!directHit && deadline - Date.now() > 1500) {
    const pages = [...(yandex?.pages || []), ...(baidu?.sources || []), ...(vision?.pages || [])];
    let discovered = [];
    const discoveryDeadline = deadline - 4800;
    if (pages.length && discoveryDeadline - Date.now() > 1700) {
      const discovery = await runSearchAttempt('source-discovery', discoveryDeadline, async () => {
        const ranked = await rankPages(buffer, pages, { matches, deadline: Math.min(discoveryDeadline - 800, Date.now() + 1800) });
        const ids = await discoverPosts(ranked, { deadline: discoveryDeadline });
        return { ok: ids.length > 0, status: ids.length ? 'match' : 'no_match', ids };
      });
      attempts.push(discovery.attempt);
      discovered = discovery.result?.ids || [];
    }
    const ids = [...new Set([...discovered, ...direct])].filter((id) => !checkedIds.has(id)).slice(0, 16);
    for (let i = 0; i < ids.length && deadline - Date.now() > 800; i += 4) {
      const hit = await verifyBatch(ids.slice(i, i + 4).filter((id) => !checkedIds.has(id)));
      if (hit) {
        await verifyBatch([...linkedIds].filter((id) => !checkedIds.has(id)).slice(0, 4));
        if (deadline - Date.now() < 2600) break;
      }
    }
  }
  await verifyBatch([...linkedIds].filter((id) => !checkedIds.has(id)).slice(0, 4));
  const accounts = [...posts.values()].filter((p) => p.matched)
    .sort((a, b) => BigInt(a.postId) < BigInt(b.postId) ? -1 : 1).slice(0, 4);
  const candidates = [...posts.values()].filter((p) => !p.matched).sort((a, b) => b.priority - a.priority)
    .slice(0, 4).map(({ priority, ...p }) => p);
  const searched = attempts.some((a) => a.ok || a.status === 'no_match');
  const status = accounts.length ? 'matched' : candidates.length ? 'clues' : searched ? 'no_match' : 'unavailable';
  return { status, accounts, candidates, attempts, totalMs: Date.now() - started };
}

// Photos in one forwarded pack can come from the same X post. Re-use the
// discovered post IDs, but require an independent image match for every photo.
export async function crossCheckXImagePack(frames, results, {
  deadline = Date.now() + 4000, verifyImage = makePostImageVerifier
} = {}) {
  if (results.length < 2) return results;
  const ids = [...new Set(results.flatMap((r) => (r.accounts || [])
    .filter((a) => a.matched === true && /^\d{8,25}$/.test(a.postId || '')).map((a) => a.postId)))].slice(0, 3);
  if (!ids.length) return results;
  return Promise.all(results.map(async (result) => {
    if (result.accounts?.length) return result;
    const buffer = frames.find((frame) => frame.index === result.index)?.buffer;
    if (!buffer || Date.now() >= deadline) return result;
    const check = verifyImage(buffer);
    const verified = await Promise.all(ids.map((id) => check(id, deadline).catch(() => null)));
    const accounts = verified.flatMap((post, i) => {
      if (!post || post.postId !== ids[i] || !/^[A-Za-z0-9_]{1,15}$/.test(post.handle || '')) return [];
      const { handle, displayName, postId } = post;
      return [{ handle, displayName, postId, postUrl: 'https://x.com/' + handle + '/status/' + postId,
        matched: true, evidence: '已在同一图包的 X 帖子中比对原图' }];
    });
    return accounts.length ? { ...result, status: 'matched', accounts, error: '',
      candidates: (result.candidates || []).filter((candidate) => !accounts.some((a) => a.postId === candidate.postId)) } : result;
  }));
}
