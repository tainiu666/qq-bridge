// 中文搜索引擎（搜狗 / 百度）HTML 结果解析。
//
// 为什么需要它：桥接原来的联网搜索只有两条路——DeepSeek 服务端联网搜索（需要 API key）
// 和 Bing（RSS/HTML）。实测 Bing 对中文多词查询会**按单字切词**，搜「菲比 鸣潮 角色」
// 返回的是「菲（有机化合物）」「菲（汉语汉字）」这种完全无关的结果，模型据此永远认不出
// 人名/角色名/热梗。搜狗和百度对整句中文的处理明显更好，所以这里补两条中文引擎，
// 由 web-search.js 的 auto 链在 DeepSeek 不可用时优先使用。
//
// 安全边界与 web-search.js 一致：只发 GET 到公开 https 端点，响应体限量，结果只当候选。
import { safeFetch } from './safe-fetch.js';


function decodeEntities(text) {
  return String(text ?? '')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function stripTags(html) {
  return decodeEntities(String(html ?? '').replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

/** 从搜索结果页里按 <h3> 标题块提取 {title,url,snippet}。 */
export function parseH3Results(html, { base, maxResults = 8, snippetRe } = {}) {
  const out = [];
  const seen = new Set();
  const re = /<h3[^>]*>([\s\S]{0,1200}?)<\/h3>/gi;
  let m;
  while ((m = re.exec(html)) && out.length < maxResults) {
    const block = m[1];
    const a = block.match(/<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
    if (!a) continue;
    let href = decodeEntities(a[1]).trim();
    const title = stripTags(a[2]).slice(0, 200);
    if (!title) continue;
    if (!/^https?:/i.test(href)) {
      if (!base) continue;
      href = new URL(href, base).toString();
    }
    let key = href.replace(/#.*$/, '');
    if (seen.has(key)) continue;
    seen.add(key);
    const after = html.slice(m.index + m[0].length, m.index + m[0].length + 3000);
    let snippet = '';
    if (snippetRe) {
      const s = after.match(snippetRe);
      if (s) snippet = stripTags(s[1]).slice(0, 400);
    }
    if (!snippet) {
      const m2 = after.match(/class="[^"]*(?:abstract|str_info|text-layout|fz-mid|content-right|summary)[^"]*"[^>]*>([\s\S]{0,900})/i);
      if (m2) snippet = stripTags(m2[1]).slice(0, 400);
    }
    out.push({ title, url: key, ...(snippet ? { snippet } : {}) });
  }
  return out;
}

/** 搜狗网页搜索。 */
export async function sogouSearch(query, { maxResults = 8 } = {}) {
  const u = new URL('https://www.sogou.com/web');
  u.searchParams.set('query', query);
  const res = await safeFetch(u.toString(), 900000);
  if (res.statusCode < 200 || res.statusCode >= 300) throw new Error('搜狗 HTTP ' + res.statusCode);
  return parseH3Results(res.body, { base: 'https://www.sogou.com', maxResults });
}

/** 百度网页搜索（href 是百度跳转链接，safeFetch 会跟到真实页面）。 */
export async function baiduSearch(query, { maxResults = 8 } = {}) {
  const u = new URL('https://www.baidu.com/s');
  u.searchParams.set('wd', query);
  u.searchParams.set('rn', String(Math.min(20, Math.max(10, maxResults))));
  const res = await safeFetch(u.toString(), 1200000);
  if (res.statusCode < 200 || res.statusCode >= 300) throw new Error('百度 HTTP ' + res.statusCode);
  return parseH3Results(res.body, { base: 'https://www.baidu.com', maxResults });
}

/**
 * 多引擎中文搜索：搜狗 + 百度并发，合并去重。
 * 用「双引擎都空」才失败，单个引擎挂了不影响整体。
 */
export async function cnMultiSearch(query, { maxResults = 8 } = {}) {
  const jobs = [sogouSearch(query, { maxResults }), baiduSearch(query, { maxResults })];
  const settled = await Promise.allSettled(jobs);
  const merged = [];
  const seen = new Set();
  const errors = [];
  for (const s of settled) {
    if (s.status === 'rejected') { errors.push(String(s.reason?.message ?? s.reason).slice(0, 120)); continue; }
    for (const item of s.value) {
      const key = item.title.replace(/\s+/g, '');
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(item);
    }
  }
  if (!merged.length) throw new Error('中文引擎无结果' + (errors.length ? '（' + errors.join('；') + '）' : ''));
  return merged.slice(0, maxResults);
}
