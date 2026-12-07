import { httpRequest } from './http-client.js';
import { safeFetchBuffer, safeFetchRawBuffer } from './safe-fetch.js';
import { webSearch } from './web-search.js';
import { runSearchAttempt } from './search-deadline.js';
import { decodeImageSample, sameImageSample } from './same-image.js';

export function extractPostIds(text) {
  const content = String(text || '').replace(/\\u002f|\\\//gi, '/').replace(/&amp;/gi, '&')
    .replace(/https?%3a%2f%2f[^\s"'<>]{1,700}/gi, (url) => {
      try { return decodeURIComponent(url); } catch { return url; }
    });
  const ids = [...content.matchAll(/(?:https?:)?\/\/(?:(?:www|mobile)\.)?(?:x\.com|twitter\.com)\/(?:[A-Za-z0-9_]+\/status|i\/web\/status|embed\/status)\/(\d{8,25})(?!\d)/gi)]
    .map((m) => m[1]);
  for (const m of content.matchAll(/https?:\/\/platform\.twitter\.com\/embed\/Tweet\.html\?[^"'<>\s]{0,500}?\bid=(\d{8,25})(?!\d)/gi)) ids.push(m[1]);
  for (const m of content.matchAll(/<(?:twitter-widget|blockquote\b[^>]{0,200}\btwitter-tweet\b)[^>]{0,400}>/gi)) {
    const id = /\bdata-(?:tweet|post)-id=["'](\d{8,25})["']/i.exec(m[0])?.[1];
    if (id) ids.push(id);
  }
  return [...new Set(ids)];
}

export async function readPublicXPost(postId, { timeoutMs = 4200 } = {}) {
  if (!/^\d{8,25}$/.test(postId)) return null;
  const url = 'https://cdn.syndication.twimg.com/tweet-result?id=' + postId + '&lang=en&token=a';
  const response = await httpRequest(url, { timeoutMs, accept: 'application/json', curlFallback: false });
  if (!response.ok) return null;
  try {
    const data = JSON.parse(response.body);
    const handle = data.user?.screen_name;
    if (!/^[A-Za-z0-9_]{1,15}$/.test(handle || '') || String(data.id_str || '') !== postId) return null;
    const images = (data.mediaDetails || []).filter((m) => m?.type === 'photo').flatMap((m) => {
      try {
        const image = new URL(m.media_url_https);
        return image.origin === 'https://pbs.twimg.com' && /^\/media\/[A-Za-z0-9_.-]+$/.test(image.pathname) ? [image.href] : [];
      } catch { return []; }
    }).slice(0, 4);
    const linked = [data.quoted_tweet?.id_str, data.retweeted_tweet?.id_str,
      ...(data.entities?.urls || []).flatMap((item) => extractPostIds(item?.expanded_url)),
      ...extractPostIds(data.text)];
    const relatedPostIds = [...new Set(linked.filter((id) => typeof id === 'string' && /^\d{8,25}$/.test(id) && id !== postId))].slice(0, 4);
    return { handle, displayName: typeof data.user.name === 'string' ? data.user.name : '',
      postId, postUrl: 'https://x.com/' + handle + '/status/' + postId, images, relatedPostIds };
  } catch { return null; }
}

const titleText = (title) => String(title || '').normalize('NFKC').replace(/<[^>]+>/g, ' ').replace(/[\u0000-\u001f]/g, ' ')
  .replace(/([\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}])\s+(?=[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}])/gu, '$1')
  .replace(/\bon (?:Instagram|Pinterest|Twitter|X)\b/gi, ' ').replace(/[\s_]+/g, ' ').trim().slice(0, 140);
const spam = /hentai|nudebird|bunkr\.|cool18\.|bi-girl\.net|doujin88|pin(?:terest|img)\.|[エえ]ロ\s*画|色情|裸照/i;
const articleHint = /\bnews\b|magazine|新聞|｜|Crunchyroll|Kotaku|写真|インタビュー/i;
const hostOf = (url) => { try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; } };

function searchQueries(pages) {
  const seen = new Set();
  const promising = pages.flatMap((p) => {
    const rawTitle = String(p.title || '');
    const title = titleText(rawTitle);
    const desc = titleText(p.description);
    const domain = hostOf(p.url);
    return [
      { terms: desc, score: articleHint.test(desc) ? 9 : 0 },
      { terms: title, score: (articleHint.test(title) ? 4 : 0) + (domain ? 1 : 3) },
      { terms: title.replace(/[()\[\]"“”«»!?！？:：]/g, ' ').replace(/\s+/g, ' ').slice(0, 105),
        score: /\bon (?:Instagram|Twitter|X)\b/i.test(rawTitle) ? 14 : 0 }
    ].filter((q) => q.terms.length >= 15 && q.score > 0 && !spam.test(q.terms))
      .map((q) => ({ ...q, imageMatch: p.imageMatch === true }));
  }).sort((a, b) => b.score - a.score);
  const selected = [];
  function take(priorities, limit) {
    let added = 0;
    for (const { terms } of priorities) {
      const key = terms.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
      if (!key || seen.has(key)) continue;
      seen.add(key);
      selected.push(terms);
      if (++added >= limit) break;
    }
  }
  // An article can quote the exact image without retaining the original
  // caption. Reserve space for useful captions as well as matched pages.
  take(promising, 3);
  take(promising.filter((q) => q.imageMatch), 2);
  if (selected.length < 5) take(promising, 5 - selected.length);
  return selected;
}

export function parseYahooResultLinks(html) {
  const records = new Map();
  for (const m of html.matchAll(/\bhref="(https?:\/\/[^"]{8,700})"/gi)) {
    const link = m[1].replace(/&amp;|&#38;/gi, '&');
    const host = hostOf(link);
    if (!host || /(?:^|\.)(?:yahoo\.co\.jp|yimg\.jp|google\.com|gstatic\.com)$/.test(host)) continue;
    if (spam.test(link) || /\.(?:png|gif|jpg|webp|css|js)(?:\?|$)/i.test(link)) continue;
    if (extractPostIds(link).length) records.set(link, { url: link, direct: true });
    else if (!records.has(link) && new URL(link).pathname.length > 2) records.set(link, { url: link, direct: false });
  }
  return [...records.values()].sort((a, b) => Number(b.direct) - Number(a.direct)).slice(0, 6);
}

async function searchSourceTitles(query, options) {
  if (/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(query) || !/\p{Script=Han}/u.test(query)) {
    const r = await httpRequest('https://search.yahoo.co.jp/search?p=' + encodeURIComponent(query), {
      timeoutMs: Math.min(options.config.timeoutMs, 4100), acceptLanguage: 'ja,en;q=0.8', curlFallback: false
    });
    const results = r.ok && parseYahooResultLinks(r.body);
    if (results?.length) return { results };
  }
  return webSearch(query, options);
}

async function defaultPage(url) {
  const fetched = await safeFetchRawBuffer(url, 1800000);
  return fetched.buffer.toString('utf8');
}

// Source pages and text search only discover posts to check. Neither a name
// nor an embed on a scraped article is enough to attribute the input image.
const sourcePriority = (page) => Number(page.imageMatch === true) * 4 + Number(hostOf(page.imageUrl) === 'pbs.twimg.com');

export async function rankImageSourcePages(input, pages, {
  deadline, download = safeFetchBuffer, matches = makeImageMatcher(input)
} = {}) {
  if (Date.now() >= deadline) return pages;
  const ranked = [...pages].sort((a, b) => sourcePriority(b) - sourcePriority(a));
  const urls = [...new Set(ranked.map((page) => page.imageUrl)
    .filter((url) => /^https:\/\//i.test(url || '') && !spam.test(url)))].slice(0, 6);
  const matched = new Set(await Promise.all(urls.map(async (url) => {
    const { result } = await runSearchAttempt('source-image', deadline, async () => {
      const { buffer } = await download(url, 5 * 1024 * 1024);
      return { ok: await matches(buffer) };
    });
    return result?.ok ? url : null;
  })));
  return ranked.map((p) => ({ ...p, imageMatch: matched.has(p.imageUrl) }))
    .sort((a, b) => sourcePriority(b) - sourcePriority(a));
}

export async function discoverXImagePosts(pages, { deadline, search = searchSourceTitles, readPage = defaultPage } = {}) {
  const searchUntil = Math.min(deadline, Date.now() + 4750);
  const queries = searchQueries(pages);
  const searched = await Promise.all(queries.map((query) => runSearchAttempt('source-search', searchUntil, async (timeoutMs) => {
    const r = await search(query, { config: { timeoutMs, maxResults: 4 } });
    return { ok: Boolean(r.results?.length), pages: r.results || [] };
  })));
  const found = searched.flatMap((s) => s.result?.pages || []);
  const linkedPages = (list) => [...new Set(list.map((p) => p.url))].filter((url) => {
    if (typeof url !== 'string' || spam.test(url)) return false;
    const host = hostOf(url);
    return host && !/^(?:x\.com|twitter\.com|pbs\.twimg\.com)$/.test(host);
  });
  // Keep slots for pages actually returned by reverse image search. The
  // larger set of keyword results must not crowd out image-linked sources.
  const rankedImages = [...pages].sort((a, b) => sourcePriority(b) - sourcePriority(a));
  const urls = [...new Set([...linkedPages(rankedImages).slice(0, 6), ...linkedPages(found).slice(0, 7)])];
  const fetched = await Promise.all(urls.map((url) => runSearchAttempt('source-page', deadline, async () => {
    const html = await readPage(url);
    return { ok: true, ids: extractPostIds(html).slice(0, 12) };
  })));
  const ids = new Set(rankedImages.flatMap((p) => extractPostIds(p.url)));
  const direct = [...new Set(found.flatMap((p) => extractPostIds(p.url)))];
  for (const id of direct.slice(0, 4)) ids.add(id);
  const exactSourceUrls = new Set(rankedImages.filter((p) => p.imageMatch).map((p) => p.url));
  const fromExact = new Set();
  fetched.forEach((r, i) => {
    if (exactSourceUrls.has(urls[i])) for (const id of r.result?.ids || []) fromExact.add(id);
  });
  for (const id of [...fromExact].slice(0, 6)) ids.add(id);
  for (const r of fetched) for (const id of r.result?.ids || []) ids.add(id);
  for (const id of direct) ids.add(id);
  return [...ids].slice(0, 16);
}

export function makeImageMatcher(input, sample = decodeImageSample) {
  let original;
  return async (buffer) => {
    if (!Buffer.isBuffer(buffer)) return false;
    if (input.equals(buffer)) return true;
    original ||= sample(input);
    return sameImageSample(await original, await sample(buffer));
  };
}

export function makePostImageVerifier(input, {
  readPost = readPublicXPost, download = safeFetchBuffer, sample = decodeImageSample,
  matches = makeImageMatcher(input, sample)
} = {}) {
  return async (id, deadline) => {
    const checked = await runSearchAttempt('x-post-image', deadline, async (timeoutMs) => {
      const post = await readPost(id, { timeoutMs: Math.min(timeoutMs, 3600) });
      if (!post?.images?.length) return { ok: false };
      for (const url of post.images) {
        if (Date.now() >= deadline) break;
        try {
          const { buffer } = await download(url, 10 * 1024 * 1024);
          if (await matches(buffer)) return { ok: true, post };
        } catch { /* a broken CDN variant doesn't hide the post's other photos */ }
      }
      return { ok: false, status: 'no_match' };
    });
    return checked.result?.ok ? checked.result.post : null;
  };
}
