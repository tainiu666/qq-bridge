// 识图 / 认角色 / 认热梗：三个真正能"查得到"的数据库客户端。
//
// 为什么需要：
// 1) 模型看图只能看到"金发、蓝眼、白裙、荆棘冠"，**看不到角色名**——名字只存在于外部
//    数据库里，必须有一张图反查数据库的路（trace.moe 动漫截图检索）。
// 2) 中文名 ↔ 日文名 ↔ 罗马音 ↔ 作品 的对应关系，AniList 的 Character 搜索比通用搜索
//    引擎准得多；萌娘百科补中文圈的角色/梗条目。
// 3) 抖音热梗靠"通用搜索"永远滞后：直接拉热榜接口才是实时事实。
//
// 安全边界：只发 HTTPS 请求到固定公开端点；读取本地文件只用于把图片字节上传到
// trace.moe，且只接受图片扩展名 + 体积上限。
import { stripTags } from './html-text.js';

async function getJson(url, options = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), options.timeoutMs ?? 20000);
  try {
    const res = await fetch(url, { signal: ctrl.signal, ...(options.fetchInit ?? {}) });
    const text = await res.text();
    if (res.status < 200 || res.status >= 300) throw new Error('HTTP ' + res.status + '：' + text.slice(0, 120));
    return JSON.parse(text);
  } finally {
    clearTimeout(timer);
  }
}

async function getText(url, timeoutMs = 20000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    const text = await res.text();
    if (res.status < 200 || res.status >= 300) throw new Error('HTTP ' + res.status);
    return text;
  } finally {
    clearTimeout(timer);
  }
}

// ── 2. 角色名反查（AniList + 萌娘百科） ────────────────────────────────────
const ANILIST_QUERY = `
query ($search: String!) {
  Page(perPage: 8) {
    characters(search: $search) {
      name { full native alternative }
      media(perPage: 3, sort: POPULARITY_DESC) { nodes { title { native romaji english } } }
    }
  }
}
`;

export async function aniListCharacters(name, { maxResults = 6 } = {}) {
  const data = await getJson('https://graphql.anilist.co', {
    timeoutMs: 20000,
    fetchInit: {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ query: ANILIST_QUERY, variables: { search: name } })
    }
  });
  const list = (data && data.data && data.data.Page && data.data.Page.characters) || [];
  // AniList 的 search 是模糊的：查"菲比"会返回五条悟这种完全不相关的结果。
  // 所以这里必须做一次相关性过滤——查询串（或它的一半以上长度）必须真的出现在
  // 角色名 / 日文名 / 别名里，否则丢掉；全被丢掉时返回空，让调用方走萌娘百科。
  const needle = String(name ?? '').toLowerCase().replace(/[\s\-_.]/g, '');
  const relevant = list.filter((c) => {
    const pool = [c.name?.full, c.name?.native, ...(c.name?.alternative ?? [])]
      .filter(Boolean)
      .map((s) => String(s).toLowerCase().replace(/[\s\-_.]/g, ''));
    if (!needle) return false;
    return pool.some((s) => s.includes(needle) || needle.includes(s) || (needle.length >= 2 && s.includes(needle.slice(0, 2))));
  });
  return relevant.slice(0, maxResults).map((c) => ({
    name: c.name && c.name.full ? c.name.full : '',
    native: c.name && c.name.native ? c.name.native : '',
    aliases: (c.name && c.name.alternative ? c.name.alternative : []).slice(0, 4),
    works: ((c.media && c.media.nodes) || []).map((m) => (m.title && (m.title.native || m.title.romaji || m.title.english)) || '').filter(Boolean)
  }));
}

/** 萌娘百科站内搜索：中文圈角色/游戏/梗条目。 */
export async function moegirlSearch(keyword, { maxResults = 5 } = {}) {
  const u = new URL('https://zh.moegirl.org.cn/index.php');
  u.searchParams.set('search', keyword);
  u.searchParams.set('fulltext', '1');
  u.searchParams.set('ns0', '1');
  const html = await getText(u.toString(), 25000);
  const out = [];
  const seen = new Set();
  const re = /<div class="mw-search-result-heading"><a href="([^"]+)" title="([^"]+)"/gi;
  let m;
  while ((m = re.exec(html)) && out.length < maxResults) {
    const title = stripTags(m[2]);
    if (!title || seen.has(title)) continue;
    seen.add(title);
    out.push({ title, url: new URL(m[1], 'https://zh.moegirl.org.cn').toString() });
  }
  return out;
}

/** 抓萌娘百科条目正文前 N 字（模型据此回答"这是谁"）。 */
export async function moegirlPage(title, { maxChars = 1200 } = {}) {
  const wanted = String(title ?? '').trim();
  if (!wanted) throw new Error('条目名不能为空');
  try {
    return await fetchMoegirlPage(wanted, maxChars);
  } catch (error) {
    // 条目名对不上（HTTP 404）在小众/新角色上极常见（2026-10-26 11:21 查「心月狐」就是 404）。
    // 别把 404 当终局答案甩给模型：用萌百自己的搜索找最接近的条目，
    // 抓到正文就回（带 note 说明换了条目），抓不到也把候选标题给它，方便换个叫法再查。
    if (!/HTTP 404/.test(String(error?.message ?? error))) throw error;
    let hits = [];
    try {
      hits = await moegirlSearch(wanted, { maxResults: 5 });
    } catch {
      hits = [];
    }
    for (const hit of hits.slice(0, 3)) {
      try {
        const page = await fetchMoegirlPage(hit.title, maxChars);
        return { ...page, note: `「${wanted}」没有对应条目，已自动改用搜索结果「${hit.title}」` };
      } catch {
        // 这一条也抓不到就试下一条
      }
    }
    const list = hits.map((h) => h.title).join('、');
    throw new Error(
      `萌娘百科没有「${wanted}」条目` +
      (list ? `；相近条目：${list}（可用其中一个标题重试）` : '；搜索也没有结果，换个叫法或改用 web_search')
    );
  }
}

// 真正抓页面那一层（不含兜底，供 moegirlPage 与 404 兜底复用）。
async function fetchMoegirlPage(title, maxChars) {
  const url = 'https://zh.moegirl.org.cn/' + encodeURIComponent(String(title).replace(/\s+/g, '_'));
  const html = await getText(url, 25000);
  const body = html.match(/<div id="mw-content-text"[\s\S]*?(?=<div class="printfooter")/);
  let text = stripTags(body ? body[0] : html);
  // 萌娘百科页面开头固定是一段"需要开启 JavaScript / 欢迎编辑本条目"的模板废话，
  // 对回答"这是谁"没有任何价值，直接切掉。
  const boilerplate = text.indexOf('请检查你的浏览器设置');
  if (boilerplate >= 0) text = text.slice(text.indexOf('。', boilerplate) + 1).trim();
  const welcome = text.indexOf('欢迎正在阅读这个条目');
  if (welcome >= 0) text = text.slice(text.indexOf('。', text.indexOf('祝各位', welcome) >= 0 ? text.indexOf('祝各位', welcome) : welcome) + 1).trim();
  // 有些页面模板是纯英文提示（例如「御城计划:千狐」），于是「标题 - 萌娘百科 万物皆可萌的百科全书」
  // 和 "This site requires JavaScript enabled. Please check your browser settings." 会整段粘在正文前面，
  // 模型读到的第一句就成了站点声明。这里一并切掉。
  const siteTitle = text.indexOf('萌娘百科 万物皆可萌的百科全书');
  if (siteTitle >= 0 && siteTitle < 80) text = text.slice(siteTitle + '萌娘百科 万物皆可萌的百科全书'.length).trim();
  const jsHint = text.indexOf('Please check your browser settings');
  if (jsHint >= 0) text = text.slice(text.indexOf('.', jsHint) + 1).trim();
  return { title, url, text: text.slice(0, maxChars) };
}

/**
 * 认人主入口：先 AniList（中/日/英名互查，最准），再从萌娘百科补中文条目。
 * 两边都空才报"查不到"。
 */
export async function characterLookup(name, { withMoegirl = true } = {}) {
  const clean = String(name ?? '').trim().slice(0, 60);
  if (!clean) throw new Error('角色名不能为空');
  const out = { query: clean, anilist: [], moegirl: [], found: false, status: 'empty', failed: false, partial: false };
  // 记录每个数据源的真实结局：ok=取到响应，error=请求异常，skipped=未启用，不能把 error 混成“无结果”。
  const sources = { anilist: 'pending', moegirl: withMoegirl ? 'pending' : 'skipped' };
  const jobs = [
    aniListCharacters(clean)
      .then((r) => { out.anilist = r; sources.anilist = 'ok'; })
      .catch((e) => { out.anilistError = String(e.message).slice(0, 120); sources.anilist = 'error'; })
  ];
  if (withMoegirl) {
    jobs.push(
      moegirlSearch(clean)
        .then((r) => { out.moegirl = r; sources.moegirl = 'ok'; })
        .catch((e) => { out.moegirlError = String(e.message).slice(0, 120); sources.moegirl = 'error'; })
    );
  }
  await Promise.all(jobs);
  out.found = out.anilist.length > 0 || out.moegirl.length > 0;
  const attempted = Object.keys(sources).filter((k) => sources[k] !== 'skipped');
  const errorCount = attempted.filter((k) => sources[k] === 'error').length;
  // failed=全部尝试的数据源都失败；partial=至少一个失败且至少一个成功；empty=全部成功但确实无结果。
  out.status = errorCount === attempted.length ? 'failed'
    : errorCount > 0 ? 'partial'
    : out.found ? 'found' : 'empty';
  out.failed = out.status === 'failed';
  out.partial = out.status === 'partial';
  const errors = {};
  if (out.anilistError) errors.anilist = out.anilistError;
  if (out.moegirlError) errors.moegirl = out.moegirlError;
  if (Object.keys(errors).length) out.errors = errors;
  // 萌娘百科命中时顺手抓第一条正文——很多中文圈角色/梗只有萌百有，光给标题模型还是答不出"这是谁"。
  if (out.moegirl.length) {
    try {
      const first = out.moegirl[0];
      const page = await moegirlPage(first.title, { maxChars: 500 });
      out.moegirlTop = { title: page.title, url: page.url, text: page.text };
    } catch (error) {
      out.moegirlPageError = String(error.message).slice(0, 120);
    }
  }
  return out;
}

/** 把 characterLookup 状态翻译成给模型看的前置说明：error 型失败不能伪装成“查无此人”。 */
export function characterLookupNotice(result) {
  const status = result?.status || (result?.found ? 'found' : 'empty');
  const errors = result?.errors && typeof result.errors === 'object' ? result.errors : {};
  const detail = Object.keys(errors).join('、');
  if (status === 'failed') {
    return {
      isError: true,
      prefix: `角色查询失败：所有数据源都不可用${detail ? `（${detail}）` : ''}。这是网络或服务故障，不能据此判断角色不存在，可稍后重试。`
    };
  }
  if (status === 'partial') {
    return {
      isError: false,
      prefix: result?.found
        ? `注意：部分数据源不可用，以下结果不完整${detail ? `（${detail}）` : ''}。`
        : `注意：部分数据源不可用${detail ? `（${detail}）` : ''}，尚未命中；这不代表角色不存在，可稍后重试或改用 web_search。`
    };
  }
  if (status === 'empty') {
    return { isError: false, prefix: '启用的数据源都正常返回但均无结果，可确认不是网络故障。' };
  }
  return { isError: false, prefix: '' };
}

// ── 3. 热榜（抖音 / B站 / 百度） ───────────────────────────────────────────
const HOT_SOURCES = {
  // 2026-12-07 验收修复：hot.baiwumm.com 已改成 Next.js 首页（/api/douyin 返回 HTML 404）。
  // 改用抖音自己的免登录 billboard 接口，返回 word_list[].word + hot_value。
  douyin: async () => {
    const d = await getJson('https://www.iesdouyin.com/web/api/v2/hotsearch/billboard/word/');
    return ((d && d.word_list) || []).map((x, i) => ({ rank: i + 1, title: x.word, hot: Number(x.hot_value) || null }));
  },
  bilibili: async () => {
    const d = await getJson('https://api.bilibili.com/x/web-interface/search/square?limit=20');
    const list = (d && d.data && d.data.trending && d.data.trending.list) || [];
    return list.map((x, i) => ({ rank: i + 1, title: x.show_name || x.keyword, hot: x.heat_score ?? null }));
  },
  // 2026-11-11 补微博：原来只有抖音/B站/百度三家，但微博热搜是她判断"当下在吵什么"
  // 最直接的信号。这个接口免登录、返回 data.realtime[]（word + num + label_name），
  // 实测 200 且字段稳定；m.weibo.cn 那条反而会跳到访客系统页，别用。
  weibo: async () => {
    // 注意：不能走通用 getJson —— 微博对没有浏览器 UA + referer 的请求直接 403 Forbidden
    // （2026-11-11 实测：裸 fetch 403，带 Chrome UA + https://weibo.com/ 返回 200 且 51 条）。
    const res = await fetch('https://weibo.com/ajax/side/hotSearch', {
      headers: {
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0 Safari/537.36',
        referer: 'https://weibo.com/'
      },
      signal: AbortSignal.timeout(15000)
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const d = await res.json();
    const list = (d && d.data && d.data.realtime) || [];
    return list
      .filter((x) => x && x.word)
      .slice(0, 30)
      .map((x, i) => ({
        rank: i + 1,
        title: String(x.word),
        hot: Number(x.num) || null,
        ...(x.label_name ? { tag: String(x.label_name) } : {}),
        ...(x.note ? { desc: String(x.note).slice(0, 60) } : {})
      }));
  },
  baidu: async () => {
    // 2026-12-07 验收修复：wise 榜只有 word/url，没有热度（15/15 条 hot 恒 null）。
    // pc 榜的 rankList 带 hotScore（字符串），title 在 query 字段。
    const d = await getJson('https://top.baidu.com/api/board?platform=pc&tab=realtime');
    const card = d && d.data && d.data.cards && d.data.cards[0];
    const items = (card && card.content && card.content[0] && card.content[0].content) || (card && card.content) || [];
    return items.map((x, i) => ({
      rank: i + 1,
      title: x.query || x.word || x.title || '',
      hot: Number(x.hotScore ?? x.hot ?? 0) || null,
      ...(x.desc ? { desc: stripTags(x.desc).slice(0, 60) } : {})
    }));
  }
};

export async function hotList({ platforms = ['douyin', 'bilibili', 'baidu', 'weibo'], limit = 15 } = {}) {
  const wanted = (Array.isArray(platforms) ? platforms : [platforms]).filter((p) => HOT_SOURCES[p]);
  if (!wanted.length) throw new Error('platforms 只支持：' + Object.keys(HOT_SOURCES).join(' / '));
  const out = {};
  await Promise.all(
    wanted.map(async (p) => {
      try {
        const list = await HOT_SOURCES[p]();
        out[p] = list.filter((x) => x.title).slice(0, limit);
      } catch (error) {
        out[p] = { error: String((error && error.message) || error).slice(0, 120) };
      }
    })
  );
  return { at: new Date().toISOString(), platforms: out };
}
