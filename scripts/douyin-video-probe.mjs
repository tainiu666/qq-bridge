// 抖音「看不到视频」取证脚本（独立进程，不占用桥接）：
//   browse 抓搜索接口 JSON → 从 play_addr 里取直链 → 直接 HTTPS 拉视频 → ffmpeg 抽帧拼图
// 目的：绕开 yt-dlp（本机 yt-dlp 回写 cookie 被拒 + 抖音要 fresh cookies），验证不用 yt-dlp 也能看到画面。
// 用法：node scripts/douyin-video-probe.mjs [关键词]
import fs from 'node:fs';
import path from 'node:path';
import { findBrowser } from '../src/web-read.js';
import { browseWithCookies, extractItems } from '../src/web-browse.js';
import { videoToFrameGrid } from '../src/video-frames.js';

const kw = String(process.argv[2] || '影之刃零');
const ROOT = 'E:/qq-bridge';
const browser = findBrowser();
console.log('browser =', browser);
if (!browser) process.exit(1);

const profileDir = path.join(ROOT, 'state', 'wb-profile-dyprobe');
const cookiesFile = path.join(ROOT, 'state', 'cookies', 'douyin.txt');
const url = 'https://www.douyin.com/search/' + encodeURIComponent(kw);

const t0 = Date.now();
const result = await browseWithCookies(browser, url, {
  cookiesFile,
  profileDir,
  profileUnique: false,
  scrolls: 2,
  screenshot: false,
  timeoutMs: 90000
});
console.log('browse ok=%s secs=%s title=%s apis=%s',
  result.ok, ((Date.now() - t0) / 1000).toFixed(1), String(result.title || '').slice(0, 30), (result.apis || []).length);
if (!result.ok) { console.log('ERROR:', result.error); process.exit(1); }

const items = extractItems(result.apis || []);
console.log('items =', items.length);
for (const it of items.slice(0, 4)) console.log('  -', JSON.stringify(it).slice(0, 200));

// 从原始接口 body 里挖 play_addr.url_list（无水印播放直链）
const playUrls = [];
for (const api of result.apis || []) {
  const body = String(api.body || '');
  if (!body.includes('play_addr')) continue;
  const re = /"play_addr":\{"uri":"[^"]*","url_list":\["([^"]+)"/g;
  let m;
  while ((m = re.exec(body))) {
    const u = m[1].replace(/\\u0026/g, '&').replace(/\\\//g, '/');
    if (u.startsWith('http')) playUrls.push(u);
    if (playUrls.length >= 5) break;
  }
  if (playUrls.length >= 5) break;
}
console.log('play_addr 直链数 =', playUrls.length);
if (!playUrls.length) { console.log('没挖到 play_addr'); process.exit(2); }

// 拿第一份视频字节（带 Referer + 桌面 UA，否则 403）
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36';
let got = null;
for (const src of playUrls.slice(0, 3)) {
  const tt = Date.now();
  try {
    const res = await fetch(src, {
      headers: { 'user-agent': UA, referer: 'https://www.douyin.com/', accept: '*/*' },
      signal: AbortSignal.timeout(60000)
    });
    const clen = Number(res.headers.get('content-length') || 0);
    console.log('  GET %s => %s type=%s len=%s (%ss)', src.slice(0, 60), res.status,
      res.headers.get('content-type'), clen, ((Date.now() - tt) / 1000).toFixed(1));
    if (!res.ok) continue;
    const buf = Buffer.from(await res.arrayBuffer());
    console.log('    bytes=%s magic=%s', buf.length, buf.subarray(4, 8).toString('latin1'));
    if (buf.length > 4096) { got = buf; break; }
  } catch (e) {
    console.log('  GET 失败', e.message);
  }
}
if (!got) { console.log('视频字节没拿到'); process.exit(3); }

const grid = await videoToFrameGrid(got, { frames: 9, maxSeconds: 60 });
console.log('grid ok=%s note=%s error=%s', grid.ok, grid.note || '-', grid.error || '-');
if (grid.ok) {
  const out = path.join(ROOT, 'state', 'douyin-grid.jpg');
  fs.writeFileSync(out, grid.buffer);
  console.log('已写出', out, grid.buffer.length, '字节');
}
process.exit(0);
