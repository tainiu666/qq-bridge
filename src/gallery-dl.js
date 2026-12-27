// gallery-dl 封装（2026-11-26 新增）
//
// 为什么不是直接 `gallery-dl URL`：它默认拉原画质（实测两个短视频 59MB），
// 直接塞 QQ 要么超限要么吃风控。所以这里只用它做两件事：
//   ① `-g` 列出直链（整页 media 一次全出，yt-dlp 做不到）；
//   ② 下载自己来，逐个体积闸 + referer/cookie 补齐。
//
// Pixiv 注意：gallery-dl 1.32 起 pixiv 提取器强制 OAuth（refresh-token），
// 旧的 PHPSESSID cookie 路线已废弃；这条只能 `gallery-dl oauth:pixiv` 人工授权。
import { VIDEO_LIMITS } from './video-limits.js';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { safeFetchRawToFile } from './safe-fetch.js';

const STATE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'state');

export const GALLERY_DEFAULTS = Object.freeze({
  limit: 6,
  maxImageBytes: 8 * 1024 * 1024,
  maxVideoBytes: VIDEO_LIMITS.maxBytes,
  listTimeoutMs: 120000,
  downloadTimeoutMs: 120000
});

const VIDEO_EXT = /\.(mp4|webm|mov|m4v)(\?|$)/i;
const IMAGE_EXT = /\.(jpe?g|png|webp|gif)(\?|$)/i;

function runOnce(python, args, timeoutMs) {
  return new Promise((resolve) => {
    let child;
    try { child = spawn(python, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }); }
    catch (error) { resolve({ ok: false, out: '', err: '启动 gallery-dl 失败：' + (error?.message ?? error) }); return; }
    let out = '';
    let err = '';
    let settled = false;
    const finish = (v) => { if (settled) return; settled = true; clearTimeout(timer); resolve(v); };
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      finish({ ok: false, out, err: 'gallery-dl 超时（' + Math.round(timeoutMs / 1000) + 's）' });
    }, timeoutMs);
    child.stdout.on('data', (c) => { out += c; if (out.length > 4000000) out = out.slice(-4000000); });
    child.stderr.on('data', (c) => { err += c; if (err.length > 400000) err = err.slice(-400000); });
    child.on('error', (e) => finish({ ok: false, out, err: String(e?.message ?? e) }));
    child.on('close', (code) => finish({ ok: code === 0, out, err, code }));
  });
}

/** 从 gallery-dl 输出里挑出真正的媒体直链（它会混 [info] 行）。 */
function pickUrls(text) {
  const out = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const s = line.trim();
    if (!/^https?:\/\//i.test(s)) continue;
    if (!VIDEO_EXT.test(s) && !IMAGE_EXT.test(s)) continue;
    if (!out.includes(s)) out.push(s);
  }
  return out;
}

/**
 * 列出一个页面/账号/帖子下的全部媒体直链（不下载）。
 * @returns {Promise<{ok:boolean, urls?:string[], error?:string}>}
 */
export async function listGalleryUrls(target, opts = {}) {
  const url = String(target || '').trim();
  const python = String(opts.python || '').trim();
  if (!/^https?:\/\//i.test(url)) return { ok: false, error: '链接不合法' };
  if (!python) return { ok: false, error: '缺少 python 路径' };
  const args = ['-m', 'gallery_dl', '-g'];
  const ck = String(opts.cookieFile || '').trim();
  if (ck && fs.existsSync(ck)) args.push('--cookies', ck);
  args.push(url);
  const r = await runOnce(python, args, Number(opts.listTimeoutMs) || GALLERY_DEFAULTS.listTimeoutMs);
  const urls = pickUrls(r.out);
  if (!urls.length) return { ok: false, error: (r.err || r.out || '没有解析出媒体').slice(-200) };
  return { ok: true, urls };
}

function refererFor(url) {
  try {
    const h = new URL(url).hostname.toLowerCase();
    if (/pixiv\.net$/.test(h) || /pximg\.net$/.test(h)) return 'https://www.pixiv.net/';
    if (/twimg\.com$/.test(h) || /x\.com$/.test(h) || /twitter\.com$/.test(h)) return 'https://x.com/';
    if (/douyin\.com$/.test(h)) return 'https://www.douyin.com/';
    if (/xiaohongshu\.com$/.test(h) || /xhscdn\.com$/.test(h)) return 'https://www.xiaohongshu.com/';
    return '';
  } catch { return ''; }
}

/** 单个直链下载到指定文件，超体积立刻中止。 */
async function downloadTo(url, outFile, opts = {}) {
  const maxBytes = Number(opts.maxBytes) || GALLERY_DEFAULTS.maxImageBytes;
  try {
    const ref = refererFor(url);
    const fetched = await safeFetchRawToFile(url, outFile, maxBytes, {
      timeoutMs: Number(opts.timeoutMs) || GALLERY_DEFAULTS.downloadTimeoutMs,
      referer: ref || undefined,
      maxRedirects: 5,
      minBytes: 1024
    });
    return { ok: true, bytes: fetched.bytes };
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error).slice(0, 120) };
  }
}

/**
 * 直接下载一批「已经知道」的媒体直链（2026-12-07 新增）。
 * 给 ego 真浏览器回落用：gallery-dl 列不出直链时，URL 由别处拿到，
 * 下载与体积闸仍然走同一套 downloadTo，行为保持一致。
 */
export async function downloadGalleryUrls(urls, opts = {}) {
  const list = Array.isArray(urls) ? urls.map((u) => String(u || '').trim()).filter((u) => /^https?:\/\//i.test(u)) : [];
  if (!list.length) return { ok: false, error: '没有可下载的直链' };
  const limit = Math.max(1, Math.min(20, Number(opts.limit) || GALLERY_DEFAULTS.limit));
  const picked = [...new Set(list)].slice(0, limit);
  const dir = String(opts.dir || path.join(STATE_DIR, 'gallery-cache'));
  try { fs.mkdirSync(dir, { recursive: true }); } catch {}
  const stamp = randomUUID();
  const items = [];
  const skipped = [];
  for (let i = 0; i < picked.length; i += 1) {
    const url = picked[i];
    const isVideo = VIDEO_EXT.test(url);
    const ext = (VIDEO_EXT.exec(url) || IMAGE_EXT.exec(url) || ['.bin'])[0].toLowerCase().replace(/[?].*$/, '');
    const file = path.join(dir, 'e-' + stamp + '-' + (i + 1) + ext);
    const r = await downloadTo(url, file, {
      maxBytes: isVideo ? (Number(opts.maxVideoBytes) || GALLERY_DEFAULTS.maxVideoBytes) : (Number(opts.maxImageBytes) || GALLERY_DEFAULTS.maxImageBytes),
      timeoutMs: Number(opts.downloadTimeoutMs) || GALLERY_DEFAULTS.downloadTimeoutMs
    });
    if (!r.ok) { skipped.push({ url: url.slice(0, 90), reason: r.error }); continue; }
    items.push({ file, bytes: r.bytes, kind: isVideo ? 'video' : 'image', src: url });
  }
  if (!items.length) return { ok: false, error: '全部下载失败：' + (skipped[0]?.reason || '未知'), total: picked.length, skipped: skipped.length };
  return { ok: true, items, total: picked.length, skipped: skipped.length, dir, skipDetail: skipped.slice(0, 3) };
}

/**
 * 抓一个页面/账号/帖子下的图集或视频。
 * @returns {Promise<{ok:boolean, items?:Array, total?:number, skipped?:number, dir?:string, error?:string}>}
 */
export async function fetchGallery(target, opts = {}) {
  const listed = await listGalleryUrls(target, opts);
  if (!listed.ok) return { ok: false, error: listed.error };
  const limit = Math.max(1, Math.min(20, Number(opts.limit) || GALLERY_DEFAULTS.limit));
  const picked = listed.urls.slice(0, limit);
  const dir = String(opts.dir || path.join(STATE_DIR, 'gallery-cache'));
  try { fs.mkdirSync(dir, { recursive: true }); } catch {}
  const stamp = randomUUID();
  const items = [];
  const skipped = [];
  for (let i = 0; i < picked.length; i += 1) {
    const url = picked[i];
    const isVideo = VIDEO_EXT.test(url);
    const ext = (VIDEO_EXT.exec(url) || IMAGE_EXT.exec(url) || ['.bin'])[0].toLowerCase().replace(/[?].*$/, '');
    const file = path.join(dir, 'g-' + stamp + '-' + (i + 1) + ext);
    const r = await downloadTo(url, file, {
      maxBytes: isVideo ? (Number(opts.maxVideoBytes) || GALLERY_DEFAULTS.maxVideoBytes) : (Number(opts.maxImageBytes) || GALLERY_DEFAULTS.maxImageBytes),
      timeoutMs: Number(opts.downloadTimeoutMs) || GALLERY_DEFAULTS.downloadTimeoutMs
    });
    if (!r.ok) { skipped.push({ url: url.slice(0, 90), reason: r.error }); continue; }
    items.push({ file, bytes: r.bytes, kind: isVideo ? 'video' : 'image', src: url });
  }
  if (!items.length) {
    return { ok: false, error: '全部下载失败：' + (skipped[0]?.reason || '未知'), total: listed.urls.length, skipped: skipped.length };
  }
  return { ok: true, items, total: listed.urls.length, skipped: skipped.length, dir, skipDetail: skipped.slice(0, 3) };
}
