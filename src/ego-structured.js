// ego(lite) 页面内联结构化数据读取器。
// 设计要点：
//   1) 只读：ego 打开页面后，用 page.evaluate 在页面里挖内联 JSON（window 全局 / <script id="RENDER_DATA"> / ld+json / DOM 兜底），
//      结构化字段在页面内就地抽取，只把小结果过 CDP 回传，避免把几百 KB 原始 JSON 拖回 Node。
//   2) 抖音实测：window.SSR_RENDER_DATA 与 <script id="RENDER_DATA">(URL 编码 JSON) 只装 app 配置/功能开关，
//      不含 aweme 详情；详情由页面 XHR /aweme/v1/web/aweme/detail/ 取回。所以 getDouyinStructured 走三段式：
//      内联 -> page.fetch 详情接口（复用页面 cookie）-> <video> DOM 兜底。
import { spawn as _spawn } from 'node:child_process';

import { findEgoExe } from './ego-executable.js';
export { findEgoExe as findEgoExeLocal };

const DEFAULT_GLOBALS = [
  'SSR_RENDER_DATA',
  '_SSR_HYDRATED_DATA',
  '__INITIAL_STATE__',
  '__INITIAL_SSR_STATE__',
  '__NEXT_DATA__',
  '__NUXT__',
  '__APOLLO_STATE__',
  '__playinfo__',
];
const DEFAULT_SCRIPT_IDS = ['RENDER_DATA'];

/** 把脚本喂给 ego-browser nodejs，合并 stdout+stderr 后找标记行（ego 的 console.log 有时走 stderr）。 */
function runEgo(exe, script, timeoutMs) {
  return new Promise((resolve) => {
    let child;
    try {
      child = _spawn(exe, ['nodejs'], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (e) {
      resolve({ ok: false, out: '', err: '启动 ego-browser 失败：' + (e && e.message ? e.message : e), code: -1 });
      return;
    }
    let out = '';
    let err = '';
    let settled = false;
    const finish = (v) => { if (settled) return; settled = true; clearTimeout(timer); resolve(v); };
    const timer = setTimeout(() => {
      try { child.kill(); } catch (e) {}
      finish({ ok: false, out, err: 'ego 超时（' + timeoutMs + 'ms）', code: -2 });
    }, timeoutMs);
    child.stdout.on('data', (c) => { out += c; if (out.length > 4000000) out = out.slice(-4000000); });
    child.stderr.on('data', (c) => { err += c; if (err.length > 2000000) err = err.slice(-2000000); });
    child.on('error', (e) => finish({ ok: false, out, err: String(e && e.message ? e.message : e), code: -3 }));
    child.on('close', (code) => finish({ ok: code === 0, out, err, code }));
    try { child.stdin.write(script); child.stdin.end(); } catch (e) {}
  });
}

/* ------------------------------------------------------------------ *
 * 页面内读取器：会被 String() 成源码塞进 page.evaluate，因此
 * 不能引用外部变量，也不能用反引号模板字符串（会被拼装层破坏）。
 * ------------------------------------------------------------------ */
function inPageRead(args) {
  args = args || {};
  var out = {
    ok: true,
    href: String(location.href),
    title: String(document.title || ''),
    sources: [],
    dom: {},
    scan: { candidates: [], interesting: {}, nodes: 0 },
    notes: [],
  };
  var maxBytes = Number(args.maxBytes) > 0 ? Number(args.maxBytes) : 2000000;
  var full = !!args.full;
  var globalNames = (args.globals && args.globals.length) ? args.globals : ['SSR_RENDER_DATA', '__INITIAL_STATE__', '__NEXT_DATA__', '__NUXT__', '__playinfo__'];
  var scriptIds = (args.scriptIds && args.scriptIds.length) ? args.scriptIds : ['RENDER_DATA'];
  var maxNodes = Number(args.maxNodes) > 0 ? Number(args.maxNodes) : 80000;
  var maxDepth = Number(args.maxDepth) > 0 ? Number(args.maxDepth) : 24;

  var parse = function (s) {
    if (typeof s !== 'string' || !s) return null;
    try { return JSON.parse(decodeURIComponent(s)); } catch (e) {}
    try { return JSON.parse(s); } catch (e) {}
    return null;
  };
  var jsonLen = function (v) { try { return JSON.stringify(v).length; } catch (e) { return -1; } };

  var roots = [];
  var push = function (name, kind, value) {
    var item = { name: name, kind: kind, bytes: -1, parsed: false, truncated: false };
    if (typeof value === 'string') {
      item.bytes = value.length;
      item.truncated = value.length > maxBytes;
      if (full) item.data = item.truncated ? value.slice(0, maxBytes) : value;
    } else if (value && typeof value === 'object') {
      var n = jsonLen(value);
      item.bytes = n;
      item.parsed = true;
      item.truncated = n < 0 || n > maxBytes;
      if (full && !item.truncated) item.data = value;
      roots.push({ name: name, value: value });
    } else {
      item.bytes = 0;
    }
    out.sources.push(item);
    return item;
  };

  // 1) window 全局
  for (var i = 0; i < globalNames.length; i++) {
    var gn = globalNames[i];
    var gv;
    try { gv = window[gn]; } catch (e) { out.notes.push(gn + ' 读取异常: ' + (e && e.message)); continue; }
    if (gv === undefined || gv === null || typeof gv === 'function') continue;
    // window.RENDER_DATA 会命中同 id 的 <script> 元素（循环引用），必须跳过、改读 script 文本
    if (typeof gv === 'object' && gv.nodeType === 1) {
      out.notes.push(gn + ' 命中的是同 id 的 DOM 元素而不是数据，已跳过（改读 script 文本）');
      continue;
    }
    if (typeof gv === 'string') {
      var pv = parse(gv);
      if (pv) { out.notes.push(gn + ' 是字符串，已解码成对象'); push(gn, 'global-string', pv); }
      else push(gn, 'global-string', gv);
    } else {
      push(gn, 'global', gv);
    }
  }

  // 2) <script id="RENDER_DATA">（URL 编码 JSON）
  for (var j = 0; j < scriptIds.length; j++) {
    var el = document.getElementById(scriptIds[j]);
    if (!el) continue;
    var txt = String(el.textContent || '').trim();
    if (!txt) continue;
    var parsed = parse(txt);
    push('script#' + scriptIds[j], 'script-tag', parsed || txt);
    if (!parsed) out.notes.push('script#' + scriptIds[j] + ' 解码失败（' + txt.length + ' 字节）');
  }

  // 3) ld+json
  var lds = document.querySelectorAll('script[type="application/ld+json"]');
  for (var k = 0; k < lds.length && k < 6; k++) {
    var lt = String(lds[k].textContent || '').trim();
    if (!lt) continue;
    var lp = parse(lt);
    push('ld+json#' + k, 'ld+json', lp || lt);
  }

  // 4) DOM 兜底
  var vids = document.querySelectorAll('video');
  var vlist = [];
  for (var m = 0; m < vids.length && m < 4; m++) {
    var vs = String(vids[m].currentSrc || vids[m].src || '');
    if (vs && vs.indexOf('blob:') !== 0 && vs.indexOf('data:') !== 0) vlist.push(vs);
  }
  var metaOf = function (sel) {
    var e2 = document.querySelector(sel);
    return e2 ? String(e2.getAttribute('content') || '') : '';
  };
  var canon = document.querySelector('link[rel="canonical"]');
  out.dom = {
    videoSrc: vlist,
    ogTitle: metaOf('meta[property="og:title"]'),
    ogImage: metaOf('meta[property="og:image"]'),
    ogVideo: metaOf('meta[property="og:video"]'),
    canonical: canon ? String(canon.href || '') : '',
  };

  // 5) 深扫：找像「内容详情」的对象，顺手统计关键字段名
  var KEY_RE = /^(aweme_id|desc|digg_count|comment_count|share_count|collect_count|play_count|play_addr|download_addr|cover|statistics|author|music|duration|create_time|aweme_type|bvid|aid|cid|stat|view|like|danmaku|pic|pubdate|owner|title)$/;
  var interesting = {};
  var candidates = [];
  var seen = new Set();
  var nodes = 0;
  var pickKeys = ['aweme_id', 'desc', 'title', 'digg_count', 'comment_count', 'share_count', 'collect_count', 'play_count', 'bvid', 'aid', 'cid', 'duration', 'create_time', 'aweme_type'];

  for (var r = 0; r < roots.length; r++) {
    var q = [{ o: roots[r].value, p: roots[r].name, d: 0 }];
    while (q.length && nodes < maxNodes) {
      var cur = q.shift();
      nodes++;
      var o = cur.o;
      if (!o || typeof o !== 'object' || cur.d > maxDepth) continue;
      if (seen.has(o)) continue;
      seen.add(o);
      var ks = Object.keys(o);
      var hitNames = [];
      for (var x = 0; x < ks.length; x++) {
        var kk = ks[x];
        if (KEY_RE.test(kk)) hitNames.push(kk);
        var vv = o[kk];
        if (vv && typeof vv === 'object') q.push({ o: vv, p: cur.p + '.' + kk, d: cur.d + 1 });
      }
      for (var y = 0; y < hitNames.length; y++) interesting[hitNames[y]] = (interesting[hitNames[y]] || 0) + 1;

      var score = 0;
      if (o.aweme_id !== undefined) score += 5;
      if (o.digg_count !== undefined) score += 4;
      if (o.bvid !== undefined || o.aid !== undefined) score += 4;
      if (o.statistics) score += 3;
      if (o.video) score += 3;
      if (o.desc !== undefined || o.title !== undefined) score += 1;
      if (score >= 4 && candidates.length < 8) {
        var slim = { path: cur.p, depth: cur.d, score: score, keys: ks.slice(0, 24), values: {} };
        for (var z = 0; z < pickKeys.length; z++) {
          var pk = pickKeys[z];
          var pvv = o[pk];
          if (pvv !== undefined && (typeof pvv === 'string' || typeof pvv === 'number' || typeof pvv === 'boolean')) slim.values[pk] = pvv;
        }
        if (o.video && o.video.play_addr && o.video.play_addr.url_list) slim.play_addr = String(o.video.play_addr.url_list[0] || '');
        if (o.video && o.video.cover && o.video.cover.url_list) slim.cover = String(o.video.cover.url_list[0] || '');
        if (o.statistics) {
          slim.statistics = {
            digg_count: o.statistics.digg_count,
            comment_count: o.statistics.comment_count,
            share_count: o.statistics.share_count,
            collect_count: o.statistics.collect_count,
            play_count: o.statistics.play_count,
          };
        }
        if (o.author) slim.author = { nickname: o.author.nickname, unique_id: o.author.unique_id };
        candidates.push(slim);
      }
    }
  }
  candidates.sort(function (a, b) { return b.score - a.score; });
  out.scan.candidates = candidates;
  out.scan.nodes = nodes;
  var ik = Object.keys(interesting).sort(function (a, b) { return interesting[b] - interesting[a]; }).slice(0, 30);
  out.scan.interesting = {};
  for (var w = 0; w < ik.length; w++) out.scan.interesting[ik[w]] = interesting[ik[w]];
  return out;
}

/* ------------------------------------------------------------------ *
 * ego 脚本拼装
 * ------------------------------------------------------------------ */
const READER_SRC = String(inPageRead);

function buildEgoScript(o) {
  const lines = [];
  lines.push('const __M = ' + JSON.stringify(o.marker) + ';');
  lines.push('const __T0 = Date.now();');
  lines.push('try {');
  lines.push('  const task = await taskSpace(' + JSON.stringify(o.spaceName) + ');');
  lines.push('  const page = task.page("p1");');
  lines.push('  const __T = { goto: 0, wait: 0, inline: 0, detail: 0 };');
  lines.push('  let gotoErr = "";');
  lines.push('  let __tg = Date.now();');
  lines.push('  try { await page.goto(' + JSON.stringify(o.url) + ', { timeout: ' + o.timeoutMs + ' }); } catch (e) { gotoErr = e && e.message ? e.message : String(e); }');
  lines.push('  __T.goto = Date.now() - __tg;');
  lines.push('  try { await page.waitForTimeout(' + o.waitMs + '); } catch (e) {}');
  lines.push('  __T.wait = ' + o.waitMs + ';');
  lines.push('  let inline = null;');
  lines.push('  let inlineErr = "";');
  lines.push('  let __ti = Date.now();');
  lines.push('  try {');
  lines.push('    inline = await page.evaluate(' + READER_SRC + ', ' + JSON.stringify(o.readerArgs) + ');');
  lines.push('  } catch (e) { inlineErr = e && e.message ? e.message : String(e); }');
  lines.push('  __T.inline = Date.now() - __ti;');
  if (o.detailUrl) {
    lines.push('  let detail = null;');
    lines.push('  let detailErr = "";');
    lines.push('  let __td = Date.now();');
    lines.push('  try {');
    lines.push('    const __r = await page.fetch(' + JSON.stringify(o.detailUrl) + ', { timeout: ' + o.apiTimeoutMs + ' });');
    lines.push('    let __j = null;');
    lines.push('    try { __j = JSON.parse(__r.body); } catch (e) { detailErr = "parse:" + (e && e.message ? e.message : String(e)); }');
    lines.push('    if (__j) detail = { httpStatus: __r.status, status_code: __j.status_code, aweme_detail: __j.aweme_detail || null, filter_detail: __j.filter_detail || null };');
    lines.push('  } catch (e) { detailErr = e && e.message ? e.message : String(e); }');
    lines.push('  __T.detail = Date.now() - __td;');
  } else {
    lines.push('  const detail = null;');
    lines.push('  const detailErr = "";');
  }
  lines.push('  let pageUrl = "";');
  lines.push('  try { pageUrl = String(await page.url()); } catch (e) {}');
  lines.push('  console.log(__M + JSON.stringify({ ok: true, gotoErr: gotoErr, inline: inline, inlineErr: inlineErr, detail: detail, detailErr: detailErr, pageUrl: pageUrl, timings: __T, elapsedMs: Date.now() - __T0 }));');
  lines.push('  await task.finish({ keep: [] });');
  lines.push('} catch (e) {');
  lines.push('  console.log(__M + JSON.stringify({ ok: false, fatal: String(e && e.message ? e.message : e), elapsedMs: Date.now() - __T0 }));');
  lines.push('}');
  return lines.join('\n');
}

async function runEgoScript(script, timeoutMs) {
  const exe = findEgoExe();
  if (!exe) return { ok: false, error: '找不到 ego-browser.exe（ego lite 未安装或安装路径变了）' };
  const marker = '__EGO_STRUCTURED__';
  const r = await runEgo(exe, script, timeoutMs);
  // 关键：ego 的 console.log 有时走 stderr，必须合并后再找标记行
  const merged = String(r.out || '') + '\n' + String(r.err || '');
  const line = merged.split('\n').reverse().find((l) => l.indexOf(marker) >= 0);
  if (!line) {
    return {
      ok: false,
      error: 'ego 无有效输出（' + String(r.err || r.out || '').slice(-240).replace(/\s+/g, ' ') + '）',
      rawTail: merged.slice(-600),
    };
  }
  try {
    return JSON.parse(line.slice(line.indexOf(marker) + marker.length));
  } catch (e) {
    return { ok: false, error: 'ego 输出解析失败：' + (e && e.message ? e.message : e) };
  }
}

function normOpts(opts) {
  opts = opts || {};
  const rawWait = opts.waitMs === undefined ? 2500 : Number(opts.waitMs);
  const timeoutMs = Math.max(10000, Math.min(180000, Number(opts.timeoutMs) || 45000));
  const waitMs = Math.max(0, Math.min(20000, Number.isFinite(rawWait) ? rawWait : 2500));
  return { timeoutMs, waitMs, opts };
}

/* ------------------------------------------------------------------ *
 * 公开 API 1：通用内联 JSON 读取
 * ------------------------------------------------------------------ */
/**
 * 用 ego 打开 url，把页面里的内联结构化数据全部挖出来。
 * @param {string} url
 * @param {object} [opts]
 *   - timeoutMs   导航超时（默认 45000）
 *   - waitMs      导航后静置等待（默认 2500）
 *   - full        true 则把解析后的完整 payload 一起返回（默认 false，只给元信息+抽取结果）
 *   - maxBytes    单源最大字节（默认 2000000），超了标记 truncated 不返回 data
 *   - globals     替换要探测的 window 全局名
 *   - scriptIds   要探测的 <script id="..."> 名（默认 ['RENDER_DATA']）
 *   - maxNodes / maxDepth  深扫预算
 */
export async function readInlineJson(url, opts) {
  const target = String(url || '').trim();
  if (!target) return { ok: false, error: '缺少 url', sources: [] };
  const { timeoutMs, waitMs, opts: o } = normOpts(opts);
  const marker = '__EGO_STRUCTURED__';
  const script = buildEgoScript({
    marker,
    spaceName: 'ego-structured-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7),
    url: target,
    timeoutMs,
    waitMs,
    apiTimeoutMs: 0,
    detailUrl: '',
    readerArgs: {
      full: !!o.full,
      maxBytes: Number(o.maxBytes) || 2000000,
      globals: Array.isArray(o.globals) && o.globals.length ? o.globals : DEFAULT_GLOBALS,
      scriptIds: Array.isArray(o.scriptIds) && o.scriptIds.length ? o.scriptIds : DEFAULT_SCRIPT_IDS,
      maxNodes: Number(o.maxNodes) || 80000,
      maxDepth: Number(o.maxDepth) || 24,
    },
  });
  const payload = await runEgoScript(script, timeoutMs + waitMs + 30000);
  if (!payload || !payload.ok) {
    return {
      ok: false,
      backend: 'ego',
      url: target,
      error: (payload && (payload.fatal || payload.error)) || 'ego 执行失败',
      elapsedMs: payload && payload.elapsedMs,
      sources: [],
    };
  }
  const inline = payload.inline || {};
  return {
    ok: !!(inline && inline.ok),
    backend: 'ego',
    url: target,
    finalUrl: payload.pageUrl || inline.href || target,
    title: inline.title || '',
    elapsedMs: payload.elapsedMs,
    timings: payload.timings || {},
    gotoErr: payload.gotoErr || '',
    inlineErr: payload.inlineErr || '',
    sources: Array.isArray(inline.sources) ? inline.sources : [],
    dom: inline.dom || {},
    scan: inline.scan || { candidates: [], interesting: {}, nodes: 0 },
    notes: inline.notes || [],
  };
}

/* ------------------------------------------------------------------ *
 * 抖音：字段抽取
 * ------------------------------------------------------------------ */
function urlList(o) {
  if (!o) return [];
  if (Array.isArray(o)) return o.filter((x) => typeof x === 'string' && x);
  if (Array.isArray(o.url_list)) return o.url_list.filter((x) => typeof x === 'string' && x);
  if (typeof o.url === 'string') return [o.url];
  return [];
}

function douyinAwemeId(url) {
  const s = String(url || '');
  const m = s.match(/\/video\/(\d{6,})/) || s.match(/[?&]modal_id=(\d{6,})/) || s.match(/[?&]aweme_id=(\d{6,})/);
  return m ? m[1] : '';
}

function douyinDetailUrl(awemeId) {
  const qs = [
    'device_platform=webapp',
    'aid=6383',
    'channel=channel_pc_web',
    'aweme_id=' + encodeURIComponent(awemeId),
    'request_source=600',
    'origin_type=video_page',
    'pc_client_type=1',
    'version_code=190500',
    'version_name=19.5.0',
    'cookie_enabled=true',
    'platform=PC',
    'browser_language=zh-CN',
    'browser_platform=Win32',
  ].join('&');
  return 'https://www.douyin.com/aweme/v1/web/aweme/detail/?' + qs;
}

/** 把 aweme_detail 拍平成常用字段。 */
export function extractDouyinDetail(ad) {
  ad = ad || {};
  const v = ad.video || {};
  const st = ad.statistics || {};
  const au = ad.author || {};
  const mu = ad.music || {};
  const bitRates = Array.isArray(v.bit_rate)
    ? v.bit_rate
        .map((b) => ({
          gear: b.gear_name || '',
          quality: b.quality_type,
          bit_rate: b.bit_rate,
          width: b.play_addr && b.play_addr.width,
          height: b.play_addr && b.play_addr.height,
          data_size: b.play_addr && b.play_addr.data_size,
          urls: urlList(b.play_addr),
        }))
        .filter((b) => b.urls.length)
        .sort((a, b) => (b.bit_rate || 0) - (a.bit_rate || 0))
    : [];
  const images = Array.isArray(ad.images) ? ad.images.map((im) => urlList(im)).filter((l) => l.length) : [];
  const tags = Array.isArray(ad.text_extra) ? ad.text_extra.map((t) => t && t.hashtag_name).filter(Boolean) : [];
  return {
    aweme_id: ad.aweme_id ? String(ad.aweme_id) : '',
    desc: String(ad.desc || ''),
    create_time: ad.create_time,
    create_time_text: ad.create_time ? new Date(Number(ad.create_time) * 1000).toISOString() : '',
    aweme_type: ad.aweme_type,
    tags,
    author: {
      nickname: String(au.nickname || ''),
      unique_id: String(au.unique_id || ''),
      short_id: String(au.short_id || ''),
      sec_uid: String(au.sec_uid || ''),
      uid: au.uid ? String(au.uid) : '',
      follower_count: au.follower_count,
      signature: String(au.signature || '').slice(0, 200),
      avatar: urlList(au.avatar_thumb || au.avatar_larger)[0] || '',
    },
    stats: {
      digg_count: st.digg_count,
      comment_count: st.comment_count,
      share_count: st.share_count,
      collect_count: st.collect_count,
      play_count: st.play_count,
      download_count: st.download_count,
    },
    music: {
      title: String(mu.title || ''),
      author: String(mu.author || ''),
      play_url: urlList(mu.play_url)[0] || '',
    },
    video: {
      duration_ms: v.duration,
      width: v.width,
      height: v.height,
      ratio: v.ratio,
      cover: urlList(v.cover || v.origin_cover || v.dynamic_cover)[0] || '',
      play_addr: urlList(v.play_addr)[0] || '',
      play_addr_list: urlList(v.play_addr),
      play_addr_uri: (v.play_addr && v.play_addr.uri) || '',
      download_addr: urlList(v.download_addr)[0] || '',
      data_size: v.play_addr && v.play_addr.data_size,
      bit_rates: bitRates,
    },
    images,
  };
}

/* ------------------------------------------------------------------ *
 * 公开 API 2：抖音结构化读取（内联 -> 详情接口 -> DOM 兜底）
 * ------------------------------------------------------------------ */
/**
 * @param {string} url 抖音视频链接，如 https://www.douyin.com/video/<id>
 * @param {object} [opts]
 *   - detailApi  是否允许走 page.fetch 详情接口兜底（默认 true）
 *   - fullInline 是否把内联源完整数据一起带回（默认 false）
 *   - awemeId    手动指定 aweme id
 *   - 其余同 readInlineJson
 */
export async function getDouyinStructured(url, opts) {
  const target = String(url || '').trim();
  if (!target) return { ok: false, error: '缺少 url' };
  const { timeoutMs, waitMs, opts: o } = normOpts(opts);
  const awemeId = String(o.awemeId || '').trim() || douyinAwemeId(target);
  const allowApi = o.detailApi !== false;
  const marker = '__EGO_STRUCTURED__';
  const apiTimeoutMs = Math.max(5000, Math.min(30000, Number(o.apiTimeoutMs) || 15000));
  const script = buildEgoScript({
    marker,
    spaceName: 'ego-douyin-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7),
    url: target,
    timeoutMs,
    waitMs,
    apiTimeoutMs,
    detailUrl: allowApi && awemeId ? douyinDetailUrl(awemeId) : '',
    readerArgs: {
      full: !!o.fullInline,
      maxBytes: Number(o.maxBytes) || 2000000,
      globals: DEFAULT_GLOBALS,
      scriptIds: DEFAULT_SCRIPT_IDS,
      maxNodes: 80000,
      maxDepth: 24,
    },
  });
  const payload = await runEgoScript(script, timeoutMs + waitMs + apiTimeoutMs + 30000);
  if (!payload || !payload.ok) {
    return {
      ok: false,
      backend: 'ego',
      url: target,
      aweme_id: awemeId,
      error: (payload && (payload.fatal || payload.error)) || 'ego 执行失败',
      elapsedMs: payload && payload.elapsedMs,
    };
  }

  const inline = payload.inline || {};
  const detail = payload.detail || null;
  const ad = detail && detail.aweme_detail ? detail.aweme_detail : null;
  const sourcesUsed = [];
  const notes = (inline.notes || []).slice();

  let structured = null;
  if (ad) {
    structured = extractDouyinDetail(ad);
    sourcesUsed.push('detail_api');
  } else {
    const cands = (inline.scan && inline.scan.candidates) || [];
    const hit = cands.find((c) => c.values && c.values.aweme_id) || cands[0];
    if (hit) {
      structured = extractDouyinDetail({
        aweme_id: hit.values && hit.values.aweme_id,
        desc: hit.values && (hit.values.desc || hit.values.title),
        create_time: hit.values && hit.values.create_time,
        aweme_type: hit.values && hit.values.aweme_type,
        statistics: hit.statistics || {},
        video: hit.play_addr || hit.cover
          ? {
              play_addr: { url_list: hit.play_addr ? [hit.play_addr] : [] },
              cover: { url_list: hit.cover ? [hit.cover] : [] },
            }
          : {},
        author: hit.author || {},
      });
      sourcesUsed.push('inline:' + hit.path);
    }
  }

  const domVideo = (inline.dom && inline.dom.videoSrc && inline.dom.videoSrc[0]) || '';
  if (!structured) structured = extractDouyinDetail({ aweme_id: awemeId });
  if (!structured.video.play_addr && domVideo) {
    structured.video.play_addr = domVideo;
    structured.video.play_addr_list = [domVideo];
    sourcesUsed.push('dom:video');
  }
  if (!structured.desc && inline.title) {
    structured.desc = String(inline.title).replace(/\s*-\s*抖音$/, '');
    sourcesUsed.push('dom:title');
  }

  const filterDetail = detail && detail.filter_detail ? detail.filter_detail : null;
  const hasFields = !!(structured.aweme_id || structured.desc || structured.video.play_addr || structured.stats.digg_count != null);
  if (!hasFields) {
    return {
      ok: false,
      backend: 'ego',
      url: target,
      finalUrl: payload.pageUrl || inline.href || target,
      aweme_id: awemeId,
      error: '没取到任何抖音结构化字段',
      detailErr: payload.detailErr || '',
      gotoErr: payload.gotoErr || '',
      inlineSources: (inline.sources || []).map((s) => ({ name: s.name, bytes: s.bytes })),
      elapsedMs: payload.elapsedMs,
      timings: payload.timings || {},
    };
  }

  return {
    ok: true,
    backend: 'ego',
    url: target,
    finalUrl: payload.pageUrl || inline.href || target,
    title: inline.title || '',
    aweme_id: structured.aweme_id || awemeId,
    desc: structured.desc,
    create_time: structured.create_time,
    create_time_text: structured.create_time_text,
    aweme_type: structured.aweme_type,
    tags: structured.tags,
    author: structured.author,
    stats: structured.stats,
    music: structured.music,
    video: structured.video,
    images: structured.images,
    source: sourcesUsed[0] || 'none',
    sourcesUsed,
    notes,
    inlineSources: (inline.sources || []).map((s) => ({ name: s.name, kind: s.kind, bytes: s.bytes, parsed: s.parsed, truncated: s.truncated })),
    inlineScan: {
      nodes: (inline.scan && inline.scan.nodes) || 0,
      interestingKeys: (inline.scan && inline.scan.interesting) || {},
      candidates: ((inline.scan && inline.scan.candidates) || []).map((c) => ({ path: c.path, score: c.score, keys: (c.keys || []).slice(0, 10) })),
    },
    dom: inline.dom || {},
    detail: {
      httpStatus: detail ? detail.httpStatus : null,
      status_code: detail ? detail.status_code : null,
      bytes: ad ? JSON.stringify(ad).length : 0,
      err: payload.detailErr || '',
      filter_detail: filterDetail ? { filtered: true, reason: filterDetail.filter_reason || '', detail_msg: filterDetail.detail_msg || '' } : null,
    },
    elapsedMs: payload.elapsedMs,
    timings: payload.timings || {},
    gotoErr: payload.gotoErr || '',
    inlineErr: payload.inlineErr || '',
  };
}

export default { readInlineJson, getDouyinStructured };
