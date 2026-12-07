// 反查出处引擎的 ego(lite) 适配样例（评估用，不改任何现有生产文件）
//
// 背景：src/reverse-engines.js + src/image-lookup.js + src/x-api.js 里真正吃 CDP 的只有
//   「真浏览器上传 / 真浏览器渲染」这几条腿；SauceNAO/IQDB/trace.moe/GoogleVision/Bing
//   本来就是纯 HTTP POST，不需要迁。本文件只示范「靠真浏览器的腿」怎么用 ego 重写：
//   1) saucenaoUploadEgo   —— page.setInputFiles 传本地图 → /search.php → 抽结果（已实测通过）
//   2) yandexReverseEgo    —— page.goto(yandex.ru 反搜 URL) → 取 data-state 块 → 复用原正则（已实测通过）
//   3) ascii2dUploadEgo    —— 过 Cloudflare → setInputFiles → 点文件表单的「検索」→ 取结果页（传输已通）
//
// 驱动方式与 src/ego-browse.js 一致：把一段 ESM 脚本写进 ego-browser 的 stdin，
// 结尾 await task.finish({keep:[]})；ego 的 console.log 有时走 stderr，解析要把两路合并。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

import { findEgoExe } from './ego-executable.js';

export { findEgoExe };

// 与 ego-browse.js 同款：脚本走 stdin，stdout/stderr 合并后再找 marker 行。
function runEgo(exe, script, timeoutMs) {
  return new Promise((resolve) => {
    let child;
    try { child = spawn(exe, ['nodejs'], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }); }
    catch (e) { resolve({ ok: false, out: '', err: '启动 ego-browser 失败：' + (e && e.message ? e.message : e) }); return; }
    let out = ''; let err = ''; let settled = false;
    const finish = (v) => { if (settled) return; settled = true; clearTimeout(timer); resolve(v); };
    const timer = setTimeout(() => { try { child.kill(); } catch { /* */ } finish({ ok: false, out, err: 'ego 超时' }); }, timeoutMs);
    child.stdout.on('data', (c) => { out += c; if (out.length > 4000000) out = out.slice(-4000000); });
    child.stderr.on('data', (c) => { err += c; if (err.length > 400000) err = err.slice(-400000); });
    child.on('error', (e) => finish({ ok: false, out, err: String(e && e.message ? e.message : e) }));
    child.on('close', (code) => finish({ ok: code === 0, out, err, code }));
    try { child.stdin.write(script); child.stdin.end(); } catch { /* */ }
  });
}

function parseMarker(r, marker) {
  const combined = String(r.out || '') + '\n' + String(r.err || '');
  const line = combined.split('\n').reverse().find((l) => l.indexOf(marker) >= 0);
  if (!line) return null;
  try { return JSON.parse(line.slice(line.indexOf(marker) + marker.length)); } catch { return null; }
}

// ── 小工具（避免 import 生产模块，保持样例自足）────────────────────────────
function toBuffer(input) {
  if (Buffer.isBuffer(input)) return input;
  if (input instanceof Uint8Array) return Buffer.from(input);
  if (typeof input === 'string' && input) { try { return fs.readFileSync(input); } catch { return null; } }
  return null;
}
function imageFilename(buf) {
  const t = buf[0] === 0xff ? 'jpeg' : buf[0] === 0x47 ? 'gif' : buf[0] === 0x52 ? 'webp' : 'png';
  return 'lookup.' + t;
}
function unesc(s) {
  return String(s ?? '').replace(/&quot;/g, '"').replace(/&#34;/g, '"').replace(/&apos;/g, "'")
    .replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/&nbsp;/g, ' ');
}
function stripTags(s) {
  return unesc(String(s ?? '').replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}
function uniqBy(arr, keyFn) {
  const seen = new Set(); const out = [];
  for (const x of arr) { const k = keyFn(x); if (!k || seen.has(k)) continue; seen.add(k); out.push(x); }
  return out;
}
function writeTmp(buf) {
  const dir = path.join(os.tmpdir(), 'ego-reverse');
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, 'up-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7) + '-' + imageFilename(buf));
  fs.writeFileSync(f, buf);
  return f;
}

// ── 1) SauceNAO：page.setInputFiles 上传本地图 → 结果页 → 抽结果（实测通过）──
export async function saucenaoUploadEgo(input, opts = {}) {
  const started = Date.now();
  const buf = toBuffer(input);
  if (!buf?.length) return { ok: false, error: '图片数据为空', results: [], ms: 0 };
  const exe = findEgoExe();
  if (!exe) return { ok: false, error: '找不到 ego-browser.exe', results: [], ms: 0 };
  const tmp = writeTmp(buf);
  const minSim = Number(opts.minSimilarity) || 50;
  const timeoutMs = Math.max(15000, Math.min(120000, Number(opts.timeoutMs) || 60000));
  const marker = '__SAUCENAO__';
  const script = [
    'try {',
    '  const task = await taskSpace("saucenao-" + Date.now());',
    '  const page = task.page("p1");',
    '  await page.goto("https://saucenao.com/", { timeout: 45000 });',
    '  await page.waitForSelector("input[type=file]", { state: "attached", timeout: 25000 });',
    '  await page.setInputFiles("input[type=file]", [' + JSON.stringify(tmp) + ']);',
    '  await page.waitForTimeout(900);',
    '  if (!/search\\.php/i.test(await page.url())) { try { await page.click("#searchButton"); } catch (e) {} }',
    '  try { await page.waitForURL(/search\\.php/i, { timeout: 45000 }); } catch (e) {}',
    '  await page.waitForTimeout(2500);',
    '  const html = await page.evaluate(() => document.documentElement.outerHTML);',
    '  console.log(' + JSON.stringify(marker) + ' + JSON.stringify({ url: await page.url(), html }));',
    '  await task.finish({ keep: [] });',
    '} catch (e) { console.log(' + JSON.stringify(marker) + ' + JSON.stringify({ fatal: e && e.message ? e.message : String(e) })); }',
  ].join('\n');
  const r = await runEgo(exe, script, timeoutMs + 25000);
  try { fs.unlinkSync(tmp); } catch { /* */ }
  const p = parseMarker(r, marker);
  if (!p) return { ok: false, error: 'ego 无输出或解析失败', results: [], ms: Date.now() - started };
  if (p.fatal) return { ok: false, error: String(p.fatal).slice(0, 200), results: [], ms: Date.now() - started };
  const html = String(p.html || '');
  if (/Too many requests|rate limit|Search limite?d/i.test(html)) return { ok: false, status: 'rate_limited', error: 'SauceNAO 限速', results: [], ms: Date.now() - started };
  const results = [];
  for (const block of html.split('<div class="result">').slice(1)) {
    const chunk = block.slice(0, 4000);
    const simM = /resultsimilarityinfo">([\d.]+)%/.exec(chunk);
    if (!simM) continue;
    const similarity = Number(simM[1]);
    if (!(similarity >= minSim)) continue;
    const titleM = /resulttitle"><strong><a href="([^"]+)"[^>]*>([\s\S]{0,300}?)<\/a>/.exec(chunk);
    const creatorM = /<strong>\s*(?:Creator|Author|Member|Artist)\s*:?\s*<\/strong>\s*<a[^>]*href="([^"]*)"[^>]*>([\s\S]{0,120}?)<\/a>/i.exec(chunk);
    const url = titleM ? unesc(titleM[1]) : '';
    const title = titleM ? stripTags(titleM[2]) : '';
    const pixivM = /pixiv\.net\/(?:[a-z]{2}\/)?artworks\/(\d+)/i.exec(url + ' ' + title);
    results.push({ similarity, title, url: pixivM ? 'https://www.pixiv.net/artworks/' + pixivM[1] : url, artist: creatorM ? stripTags(creatorM[2]) : '', pixivId: pixivM ? pixivM[1] : '' });
  }
  const sorted = results.sort((a, b) => b.similarity - a.similarity);
  const best = sorted[0] || null;
  return { ok: Boolean(best), status: best ? 'match' : 'no_match', results: uniqBy(sorted, (x) => x.url || x.title).slice(0, 6), best, confident: Boolean(best && best.similarity >= Number(opts.strongAt || 80)), ms: Date.now() - started, via: 'ego:saucenao.com' };
}

// ── 2) Yandex 反搜图：page.goto 反搜 URL → data-state 块 → 复用原正则（实测通过）──
export async function yandexReverseEgo(imageUrl, opts = {}) {
  const started = Date.now();
  const url = String(imageUrl || '').trim();
  if (!/^https?:\/\//i.test(url)) return { ok: false, error: 'Yandex 反查需要公网图片直链', sites: [], dups: [] };
  const exe = findEgoExe();
  if (!exe) return { ok: false, error: '找不到 ego-browser.exe', sites: [], dups: [] };
  const timeoutMs = Math.max(15000, Math.min(120000, Number(opts.timeoutMs) || 60000));
  const target = 'https://yandex.ru/images/search?rpt=imageview&url=' + encodeURIComponent(url);
  const marker = '__YANDEX__';
  const script = [
    'try {',
    '  const task = await taskSpace("yandex-" + Date.now());',
    '  const page = task.page("p1");',
    '  let ge = ""; try { await page.goto(' + JSON.stringify(target) + ', { timeout: 50000 }); } catch (e) { ge = e && e.message ? e.message : String(e); }',
    '  await page.waitForTimeout(7000);',
    '  const d = await page.evaluate(() => { const h = document.documentElement.outerHTML; return { href: location.href, blocks: h.match(/data-state="[^"]{500,}"/g) || [] }; });',
    '  console.log(' + JSON.stringify(marker) + ' + JSON.stringify({ ge, href: d.href, blocks: d.blocks }));',
    '  await task.finish({ keep: [] });',
    '} catch (e) { console.log(' + JSON.stringify(marker) + ' + JSON.stringify({ fatal: e && e.message ? e.message : String(e) })); }',
  ].join('\n');
  const r = await runEgo(exe, script, timeoutMs + 25000);
  const p = parseMarker(r, marker);
  if (!p) return { ok: false, error: 'ego 无输出或解析失败', sites: [], dups: [] };
  if (p.fatal) return { ok: false, error: String(p.fatal).slice(0, 200), sites: [], dups: [] };
  const sites = []; const dups = [];
  for (const blk of (p.blocks || [])) {
    const raw = unesc(blk.slice(12, -1));
    let m;
    const siteRe = /"title":"([^"]{2,200})","description":"([^"]{0,300})","url":"(https?:[^"]{5,400})","domain":"([^"]{2,120})"/g;
    while ((m = siteRe.exec(raw))) sites.push({ title: stripTags(m[1]).slice(0, 160), desc: stripTags(m[2]).slice(0, 200), url: m[3], domain: m[4] });
    const dupRe = /"group":"([a-z_]+)","text":"([^"]{0,30})","description":"([^"]{0,60})","url":"(https?:[^"]{5,400})"/g;
    while ((m = dupRe.exec(raw))) dups.push({ group: m[1], url: m[4] });
  }
  const cleanSites = uniqBy(sites.filter((s) => s.url && !/yandex\./.test(s.domain)), (s) => s.url).slice(0, 12);
  const cleanDups = uniqBy(dups.filter((d) => d.url), (d) => d.url).slice(0, 10);
  return { ok: cleanSites.length + cleanDups.length > 0, sites: cleanSites, dups: cleanDups, via: 'ego:yandex.ru', href: p.href, ms: Date.now() - started };
}

// ── 3) ascii2d：过 Cloudflare → 传图 → 点文件表单的「検索」→ 取结果页 ──────────
// 关键坑：ascii2d 首页有**两个表单**（/search/uri 走 URL、/search/file 走上传），
// 两个按钮都叫「検索」。必须锁定「包含 input[type=file] 的那个 form」再点它。
export async function ascii2dUploadEgo(input, opts = {}) {
  const started = Date.now();
  const buf = toBuffer(input);
  if (!buf || buf.length < 2000) return { ok: false, error: '图片数据为空或太小', handles: [], matches: [], ms: 0 };
  const exe = findEgoExe();
  if (!exe) return { ok: false, error: '找不到 ego-browser.exe', handles: [], matches: [], ms: 0 };
  const tmp = writeTmp(buf);
  const timeoutMs = Math.max(20000, Math.min(150000, Number(opts.timeoutMs) || 60000));
  const marker = '__ASCII2D__';
  const script = [
    'try {',
    '  const task = await taskSpace("ascii2d-" + Date.now());',
    '  const page = task.page("p1");',
    '  await page.goto("https://ascii2d.net/", { timeout: 45000 });',
    '  await page.waitForSelector("input[type=file]", { state: "attached", timeout: 40000 });',
    '  await page.setInputFiles("input[type=file]", [' + JSON.stringify(tmp) + ']);',
    '  await page.waitForTimeout(600);',
    '  await page.evaluate(() => { const fi = document.querySelector("input[type=file]"); const form = fi && fi.closest("form"); const btn = form && form.querySelector("button[type=submit],input[type=submit]"); if (btn) btn.click(); else if (form) form.submit(); });',
    '  try { await page.waitForURL(/ascii2d\\.net\\/search\\//i, { timeout: 30000 }); } catch (e) {}',
    '  await page.waitForTimeout(3000);',
    '  const html = await page.evaluate(() => document.documentElement.outerHTML);',
    '  console.log(' + JSON.stringify(marker) + ' + JSON.stringify({ url: await page.url(), html }));',
    '  await task.finish({ keep: [] });',
    '} catch (e) { console.log(' + JSON.stringify(marker) + ' + JSON.stringify({ fatal: e && e.message ? e.message : String(e) })); }',
  ].join('\n');
  const r = await runEgo(exe, script, timeoutMs + 25000);
  try { fs.unlinkSync(tmp); } catch { /* */ }
  const p = parseMarker(r, marker);
  if (!p) return { ok: false, error: 'ego 无输出或解析失败', handles: [], matches: [], ms: Date.now() - started };
  if (p.fatal) return { ok: false, error: String(p.fatal).slice(0, 200), handles: [], matches: [], ms: Date.now() - started };
  const html = String(p.html || '');
  const handles = []; const matches = [];
  for (const m of html.matchAll(/https?:\/\/(?:www\.)?(?:x|twitter)\.com\/([A-Za-z0-9_]{2,20})\/status\/(\d+)/g)) {
    if (!handles.some((h) => h.toLowerCase() === m[1].toLowerCase())) handles.push(m[1]);
    matches.push({ kind: 'twitter', handle: m[1], tweetId: m[2], url: m[0] });
  }
  for (const m of html.matchAll(/https?:\/\/(?:www\.)?(?:danbooru\.donmai\.us|gelbooru\.com|yande\.re|konachan\.com|pixiv\.net)[^"'\s<>]*/gi)) {
    if (!matches.some((x) => x.url === m[0])) matches.push({ kind: 'art', url: m[0] });
  }
  return { ok: handles.length + matches.length > 0, handles: handles.slice(0, 5), matches: matches.slice(0, 10), url: p.url, onResultPage: /ascii2d\.net\/search\//i.test(String(p.url || '')), via: 'ego:ascii2d.net', ms: Date.now() - started };
}

export default { findEgoExe, saucenaoUploadEgo, yandexReverseEgo, ascii2dUploadEgo };

// ── 自测入口：node src/reverse-engines-ego.js --selftest [saucenao|yandex|ascii2d|all] ──
async function main() {
  const which = (process.argv[3] || 'all').toLowerCase();
  const out = {};
  if (which === 'all' || which === 'saucenao') {
    out.saucenao = await saucenaoUploadEgo('refs/1769.png', { minSimilarity: 30 });
  }
  if (which === 'all' || which === 'yandex') {
    out.yandex = await yandexReverseEgo('https://www.gstatic.com/webp/gallery/1.jpg');
  }
  if (which === 'all' || which === 'ascii2d') {
    out.ascii2d = await ascii2dUploadEgo('refs/1769.png');
  }
  console.log(JSON.stringify(out, null, 2));
}
if (process.argv[1] && /reverse-engines-ego\.js$/.test(process.argv[1].replace(/\\/g, '/'))) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
