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
import fs from 'node:fs';
import path from 'node:path';

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp']);
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

// trace.moe 免费额度 100 次/24h（按滚动 24 小时算）。额度打空后每张图都回 402，
// 原来每张图都抛一次错、桥接每张图都记一条「自动反查失败」——刷屏且毫无用处。
// 这里把「额度耗尽」落盘成冷却窗口：窗口内直接短路，不发请求、不产生一条日志；
// 冷却到期自动放行，用户不用重启桥接。
const QUOTA_FILE = new URL('../state/trace-moe-quota.json', import.meta.url);
const QUOTA_COOLDOWN_MS = 3 * 3600e3;
function quotaCooldownRemainMs() {
  try {
    const raw = JSON.parse(fs.readFileSync(QUOTA_FILE, 'utf8'));
    const until = Number(raw && raw.until) || 0;
    return until > Date.now() ? until - Date.now() : 0;
  } catch { return 0; }
}
function markQuotaCooldown(reason) {
  try {
    fs.mkdirSync(new URL('.', QUOTA_FILE), { recursive: true });
    fs.writeFileSync(QUOTA_FILE, JSON.stringify({ until: Date.now() + QUOTA_COOLDOWN_MS, reason: String(reason || '').slice(0, 120), at: new Date().toISOString() }));
  } catch {}
}

function stripTags(html) {
  return String(html ?? '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, ' ')
    .trim();
}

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

// ── 1. 以图搜图（动漫截图 → 作品/集数/时间） ──────────────────────────────
//
// trace.moe：免费、不要 key，配额 100 次/天。只对**动画截图**有效
// （同人插画、AI 图、三次元照片会给出低相似度或误报，所以把 similarity 一起返回，
// 低于 0.85 一律标 low，让模型自己判断要不要采信）。
export async function imageLookup({ url, filePath, buffer, name: nameHint, maxResults = 3 } = {}) {
  const coolingMs = quotaCooldownRemainMs();
  if (coolingMs > 0) {
    const mins = Math.ceil(coolingMs / 60000);
    throw new Error(`额度冷却中（trace.moe 免费 100 次/24h 已用完），约 ${mins} 分钟后自动恢复；先直接看图描述特征 + character_lookup/moegirl_page 反推`);
  }
  let blob;
  let name = 'image.png';
  if (filePath) {
    const ext = path.extname(String(filePath)).toLowerCase();
    if (!IMAGE_EXTS.has(ext)) throw new Error('只接受图片文件（' + [...IMAGE_EXTS].join('/') + '），收到：' + (ext || '(无扩展名)'));
    const stat = fs.statSync(filePath);
    if (stat.size > MAX_UPLOAD_BYTES) throw new Error('图片太大（' + (stat.size / 1048576).toFixed(1) + ' MB > 10 MB）');
    blob = new Blob([fs.readFileSync(filePath)]);
    name = path.basename(filePath);
  } else if (buffer) {
    // 桥接内部直接拿到消息里的图片字节（已经下载/抽帧过），不必再走磁盘。
    const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
    if (!buf.length) throw new Error('图片字节为空');
    if (buf.length > MAX_UPLOAD_BYTES) throw new Error('图片太大（' + (buf.length / 1048576).toFixed(1) + ' MB > 10 MB）');
    blob = new Blob([buf]);
    name = nameHint || 'image.png';
  } else if (url) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 20000);
    try {
      const res = await fetch(url, { signal: ctrl.signal });
      if (!res.ok) throw new Error('下载图片失败 HTTP ' + res.status);
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > MAX_UPLOAD_BYTES) throw new Error('图片超过 10 MB');
      blob = new Blob([buf]);
    } finally {
      clearTimeout(timer);
    }
  } else {
    throw new Error('需要 url 或 filePath（先用 qq_save_message_image 存成本地文件，再传 filePath）');
  }

  const form = new FormData();
  form.append('image', blob, name);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 30000);
  let data;
  try {
    const res = await fetch('https://api.trace.moe/search?anilistInfo&cutBorders', { method: 'POST', body: form, signal: ctrl.signal });
    data = await res.json();
    if (!res.ok) {
      const body = JSON.stringify(data);
      if (res.status === 402 || /quota/i.test(body)) {
        markQuotaCooldown('HTTP ' + res.status + ' ' + body.slice(0, 80));
        throw new Error('额度已用完（trace.moe 100 次/24h），已进入 3 小时冷却；先直接看图描述特征 + character_lookup/moegirl_page 反推，恢复后自动可用');
      }
      throw new Error('trace.moe HTTP ' + res.status + '：' + body.slice(0, 140));
    }
  } finally {
    clearTimeout(timer);
  }
  if (data && data.error) throw new Error('trace.moe：' + data.error);
  const quota = { quota: data.quota, usedToday: data.quotaUsed };
  const results = (data.result ?? []).slice(0, maxResults).map((r) => {
    const t = (r.anilist && r.anilist.title) || {};
    const sim = r.similarity ?? 0;
    return {
      similarity: Math.round(sim * 1000) / 1000,
      confidence: sim >= 0.85 ? 'high' : sim >= 0.7 ? 'medium' : 'low',
      title: { native: t.native, romaji: t.romaji, chinese: t.chinese, english: t.english },
      episode: r.episode ?? null,
      characters: (() => {
        try {
          const an = r.anilist || {};
          const edges = (an.characters && (an.characters.edges || an.characters.nodes)) || [];
          const names = [];
          for (const e of edges) {
            const n = (e && e.node && e.node.name) || (e && e.name) || null;
            const full = n && (n.full || n.native);
            if (full && !names.includes(full)) names.push(full);
          }
          return names.slice(0, 6);
        } catch { return []; }
      })(),
      at: typeof r.from === 'number' ? Math.floor(r.from / 60) + ':' + String(Math.floor(r.from % 60)).padStart(2, '0') : null,
      isAdult: r.anilist ? r.anilist.isAdult : null
    };
  });
  return {
    quota,
    results,
    note: results.length
      ? '只对动画截图可靠；similarity<0.85 时不要当成事实，宁可说"看着像…"并让群友确认；characters 是该帧所在作品的角色名单，不一定是画中人'
      : '没有匹配到动画截图（可能是插画/真人/AI 图），改用文字描述 + character_lookup / moegirl_search'
  };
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
  const body = html.match(/<div id="mw-content-text"[\s\S]*?<div class="printfooter"/);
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
  const out = { query: clean, anilist: [], moegirl: [], found: false };
  const jobs = [
    aniListCharacters(clean)
      .then((r) => { out.anilist = r; })
      .catch((e) => { out.anilistError = String(e.message).slice(0, 120); })
  ];
  if (withMoegirl) {
    jobs.push(
      moegirlSearch(clean)
        .then((r) => { out.moegirl = r; })
        .catch((e) => { out.moegirlError = String(e.message).slice(0, 120); })
    );
  }
  await Promise.all(jobs);
  out.found = out.anilist.length > 0 || out.moegirl.length > 0;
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

// ── 3. 热榜（抖音 / B站 / 百度） ───────────────────────────────────────────
const HOT_SOURCES = {
  douyin: async () => {
    const d = await getJson('https://hot.baiwumm.com/api/douyin');
    return ((d && d.data) || []).map((x, i) => ({ rank: i + 1, title: x.title, hot: x.hot ?? x.hotValue ?? null }));
  },
  bilibili: async () => {
    const d = await getJson('https://api.bilibili.com/x/web-interface/search/square?limit=20');
    const list = (d && d.data && d.data.trending && d.data.trending.list) || [];
    return list.map((x, i) => ({ rank: i + 1, title: x.show_name || x.keyword, hot: x.heat_score ?? null }));
  },
  baidu: async () => {
    const d = await getJson('https://top.baidu.com/api/board?platform=wise&tab=realtime');
    const card = d && d.data && d.data.cards && d.data.cards[0];
    const items = (card && card.content && card.content[0] && card.content[0].content) || (card && card.content) || [];
    return items.map((x, i) => ({
      rank: i + 1,
      title: x.word || x.query || x.title || '',
      hot: x.hotScore ?? x.hot ?? null,
      ...(x.desc ? { desc: stripTags(x.desc).slice(0, 60) } : {})
    }));
  }
};

export async function hotList({ platforms = ['douyin', 'bilibili', 'baidu'], limit = 15 } = {}) {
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
