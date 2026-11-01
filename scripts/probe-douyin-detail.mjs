// 测：打开单个抖音视频详情页，多久能挖到 play_addr（决定 watch_video 走浏览器的可行性）
import path from 'node:path';
import { findBrowser } from '../src/web-read.js';
import { browseWithCookies } from '../src/web-browse.js';

const ROOT = 'E:/qq-bridge';
const browser = findBrowser();
const awemeId = String(process.argv[2] || '7702280533127990543');
const profileDir = path.join(ROOT, 'state', 'wb-profile-dyprobe2');
const cookiesFile = path.join(ROOT, 'state', 'cookies', 'douyin.txt');

for (const scrolls of [1]) {
  const t0 = Date.now();
  const r = await browseWithCookies(browser, 'https://www.douyin.com/video/' + awemeId, {
    cookiesFile, profileDir, profileUnique: false, scrolls, screenshot: false, timeoutMs: 60000
  });
  const secs = ((Date.now() - t0) / 1000).toFixed(1);
  const urls = [];
  for (const a of r.apis || []) {
    const body = String(a.body || '');
    if (!body.includes('play_addr')) continue;
    const re = /"play_addr":\{"uri":"[^"]*","url_list":\["([^"]+)"/g;
    let m;
    while ((m = re.exec(body))) {
      const u = m[1].replace(/\\u0026/g, '&').replace(/\\\//g, '/');
      if (u.startsWith('http')) urls.push(u);
    }
  }
  console.log('scrolls=%s ok=%s secs=%ss apis=%s title=%s playUrls=%s',
    scrolls, r.ok, secs, (r.apis || []).length, String(r.title || '').slice(0, 30), urls.length);
  if (urls[0]) {
    const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36';
    const res = await fetch(urls[0], { headers: { 'user-agent': UA, referer: 'https://www.douyin.com/' }, signal: AbortSignal.timeout(45000) });
    console.log('  取流 status=%s len=%s', res.status, res.headers.get('content-length'));
  } else {
    console.log('  接口 URL 样本:', (r.apis || []).slice(0, 6).map((a) => String(a.url).slice(0, 70)));
  }
}
process.exit(0);
