// 不带任何 cookie 地刷一次搜索页：验证「冷启动撞滑块 → 自动过码 → 出结果」这条路。
// 用法：node scripts/test-cold-captcha.mjs [关键词]
import path from 'node:path';
import { browseWithCookies, extractItems } from '../src/web-browse.js';

const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const kw = process.argv[2] || '燕云十六声';
const url = 'https://www.douyin.com/search/' + encodeURIComponent(kw);
const t0 = Date.now();
const r = await browseWithCookies(CHROME, url, {
  scrolls: 2,
  screenshot: false,
  timeoutMs: 90000,
  profileDir: path.resolve('state', 'web-browse-profile')
});
const items = extractItems(r.apis || []);
const n = items.filter((x) => x.site === '抖音搜索').length;
console.log('ok=', r.ok, 'secs=', ((Date.now() - t0) / 1000).toFixed(1), '搜索结果=', n, '条目=', items.length, 'textLen=', r.textLen, 'apis=', (r.apis || []).length);
console.log('captcha=', JSON.stringify(r.captcha));
if (!r.ok) console.log('err=', r.error, r.note);
for (const it of items.filter((x) => x.site === '抖音搜索').slice(0, 3)) console.log('  *', String(it.title).slice(0, 44), '@' + (it.author || ''), '赞' + (it.like || 0));
process.exit(0);
