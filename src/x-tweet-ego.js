// 单条推文的媒体直链（ego 真浏览器版，2026-12-07 新增）
//
// 为什么需要：gallery-dl 走 X 的接口，近期对这些推文一律回 [twitter][error] 'Unavailable'
// （登录态 cookie 导出来也照旧），图集/动图就整条发不出去。ego 里是登录态真浏览器，
// 打开同一条推文能直接看到 <video src="video.twimg.com/..."> 和 pbs.twimg.com/media 图，
// 所以这里补一条「打开页面 → 抽直链」的路，由 bridge 的图集接口在 gallery-dl 失败时回落。
//
// 驱动方式与 x-api-ego.js 一致：把一段 ESM 脚本塞进 ego-browser 的 stdin，结尾 task.finish。
import { spawn } from 'node:child_process';

import { findEgoExe } from './ego-executable.js';

const VIDEO_HOST = /^https?:\/\/video\.twimg\.com\/(?:tweet_video|ext_tw_video|amplify_video)\//i;

export function runEgo(exe, script, timeoutMs) {
  return new Promise((resolve) => {
    let child;
    try { child = spawn(exe, ['nodejs'], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }); }
    catch (e) { resolve({ ok: false, out: '', err: '启动 ego-browser 失败：' + (e && e.message ? e.message : e) }); return; }
    let out = ''; let err = ''; let settled = false;
    const finish = (v) => { if (settled) return; settled = true; clearTimeout(timer); resolve(v); };
    const timer = setTimeout(() => { try { child.kill(); } catch { /* */ } finish({ ok: false, out, err: 'ego 超时' }); }, timeoutMs);
    child.stdout.on('data', (c) => { out += c; if (out.length > 4000000) out = out.slice(-4000000); });
    child.stderr.on('data', (c) => { err += c; if (err.length > 4000000) err = err.slice(-4000000); });
    child.on('error', (e) => finish({ ok: false, out, err: String(e && e.message ? e.message : e) }));
    child.on('close', (code, signal) => {
      const ok = code === 0;
      const detail = ok ? '' : ('ego 异常退出（code=' + String(code) + (signal ? ' signal=' + signal : '') + '）' + (err.trim() ? '：' + err.trim().slice(-300) : ''));
      finish({ ok, code, signal, out, err: ok ? err : (detail + (err ? '\n' + err : '')) });
    });
    try { child.stdin.write(script); child.stdin.end(); } catch { /* */ }
  });
}

function parseMarker(r, marker) {
  const combined = String(r.out || '') + '\n' + String(r.err || '');
  const line = combined.split('\n').reverse().find((l) => l.indexOf(marker) >= 0);
  if (!line) return null;
  try { return JSON.parse(line.slice(line.indexOf(marker) + marker.length)); } catch { return null; }
}

// 页面内抽取：只认「这条推文自己」的媒体，别把推荐流里的东西一起捞走。
// X 的动图（GIF）就是 <video src=".../tweet_video/xxx.mp4">，所以视频优先。
function extractTweetMedia() {
  const out = { videos: [], images: [], title: document.title || '', href: location.href || '' };
  const pushV = (u) => { const s = String(u || '').trim(); if (/^https?:\/\/video\.twimg\.com\//i.test(s) && out.videos.indexOf(s) < 0) out.videos.push(s); };
  const pushI = (u) => {
    let s = String(u || '').trim();
    if (!/^https?:\/\/pbs\.twimg\.com\//i.test(s)) return;
    if (/\/profile_images\//i.test(s) || /\/profile_banners\//i.test(s)) return;
    if (!/\/(media|ext_tw_video_thumb|amplify_video_thumb|tweet_video_thumb)\//i.test(s)) return;
    if (/_thumb\//i.test(s) || /video_thumb/i.test(s)) return; // 封面不用，视频本身直接发
    const base = s.split('?')[0];
    s = base + (/\.[a-z]{3,4}$/i.test(base) ? '' : (/\?/.test(s) && /format=png/i.test(s) ? '?format=png&name=orig' : '?format=jpg&name=orig'));
    if (out.images.some((x) => x.split('?')[0] === base)) return;
    out.images.push(s);
  };
  // 1) 焦点推文里的 <video>
  const root = document.querySelector('[data-testid="primaryColumn"]') || document;
  for (const v of Array.from(root.querySelectorAll('video'))) {
    pushV(v.getAttribute('src') || v.currentSrc || '');
    for (const s of Array.from(v.querySelectorAll('source'))) pushV(s.getAttribute('src') || s.src || '');
  }
  // 2) 焦点推文的图片
  for (const img of Array.from(root.querySelectorAll('[data-testid="tweetPhoto"] img, a[href*="/photo/"] img'))) {
    pushI(img.getAttribute('src') || img.currentSrc || '');
  }
  // 3) 兜底：页面里的 og:video / 资源请求
  for (const m of Array.from(document.querySelectorAll('meta'))) {
    const p = (m.getAttribute('property') || m.getAttribute('name') || '').toLowerCase();
    const c = m.getAttribute('content') || '';
    if (p === 'og:video' || p === 'og:video:url' || p === 'og:video:secure_url') pushV(c);
  }
  try {
    for (const e of performance.getEntriesByType('resource')) {
      const n = e.name || '';
      if (/video\.twimg\.com\//i.test(n)) pushV(n.split('?')[0]);
    }
  } catch (e) { /* performance 拿不到就算了 */ }
  return out;
}

const cache = new Map();
const TTL = 15 * 60 * 1000;

/**
 * 打开一条推文页，抽出这条推文自己的媒体直链。
 * @returns {Promise<{ok:boolean, videos:string[], images:string[], title?:string, href?:string, error?:string, via:string}>}
 */
export async function xTweetMediaEgo(url, opts = {}) {
  const target = String(url || '').trim();
  if (!/^https?:\/\/(?:www\.)?(?:x|twitter)\.com\/[^/]+\/status\/\d+/i.test(target)) {
    return { ok: false, videos: [], images: [], error: '不是推文链接', via: 'ego' };
  }
  const hit = cache.get(target);
  if (!opts.noCache && hit && Date.now() - hit.at < TTL) return { ...hit.data, cached: true };
  const exe = findEgoExe();
  if (!exe) return { ok: false, videos: [], images: [], error: '找不到 ego-browser.exe', via: 'ego' };
  const timeoutMs = Math.max(20000, Math.min(120000, Number(opts.timeoutMs) || 60000));
  const marker = '__XTWEET__';
  const script = [
    'try {',
    '  const task = await taskSpace("xtweet-" + Date.now());',
    '  const page = task.page("p1");',
    '  let ge = "";',
    '  try { await page.goto(' + JSON.stringify(target) + ', { timeout: 45000 }); } catch (e) { ge = e && e.message ? e.message : String(e); }',
    '  await page.waitForTimeout(6000);',
    '  try { await page.waitForSelector("[data-testid=\\"tweetPhoto\\"], video", { state: "attached", timeout: 8000 }); } catch (e) {}',
    '  await page.waitForTimeout(1500);',
    '  const info = await page.evaluate(' + String(extractTweetMedia) + ');',
    '  console.log(' + JSON.stringify(marker) + ' + JSON.stringify({ ge: ge, info: info }));',
    '  await task.finish({ keep: [] });',
    '} catch (e) { console.log(' + JSON.stringify(marker) + ' + JSON.stringify({ fatal: e && e.message ? e.message : String(e) })); }',
  ].join('\n');
  const r = await runEgo(exe, script, timeoutMs + 30000);
  const p = parseMarker(r, marker);
  if (!p) return { ok: false, videos: [], images: [], error: 'ego 无输出或解析失败', via: 'ego' };
  if (p.fatal) return { ok: false, videos: [], images: [], error: String(p.fatal).slice(0, 200), via: 'ego' };
  const info = p.info || {};
  const videos = (info.videos || []).filter((u) => VIDEO_HOST.test(String(u))).map((u) => String(u).split('?')[0]);
  const images = (info.images || []).filter((u) => /^https?:\/\/pbs\.twimg\.com\//i.test(String(u)));
  const data = {
    ok: videos.length + images.length > 0,
    videos: [...new Set(videos)],
    images: [...new Set(images)],
    title: String(info.title || '').slice(0, 120),
    href: String(info.href || ''),
    via: 'ego',
    error: (videos.length + images.length) > 0 ? '' : (p.ge ? '页面打开失败：' + String(p.ge).slice(0, 120) : '页面里没有媒体（可能要重新登录 X）'),
  };
  if (data.ok) {
    if (cache.size > 60) cache.clear();
    cache.set(target, { at: Date.now(), data });
  }
  return data;
}

export default { xTweetMediaEgo };
