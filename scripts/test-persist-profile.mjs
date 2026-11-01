// 对比：同一个持久 profile（复用 cookie + localStorage + 历史）连刷三次搜索页，
// 看「静默拦截」是不是因为每次都用全新浏览器（profileUnique）引起的。
// 用法：node scripts/test-persist-profile.mjs [关键词] [轮数]
import path from 'node:path';
import { browseWithCookies, extractItems } from '../src/web-browse.js';

const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const kw = process.argv[2] || '影之刃零';
const rounds = Math.max(1, Number(process.argv[3] || 3));
const url = 'https://www.douyin.com/search/' + encodeURIComponent(kw);
const profileDir = path.resolve('state', 'wb-persist');
const cookiesFile = path.resolve('state', 'cookies', 'douyin.txt');

for (let i = 1; i <= rounds; i += 1) {
  const t0 = Date.now();
  let r = null;
  try {
    r = await browseWithCookies(CHROME, url, {
      cookiesFile,
      scrolls: 2,
      screenshot: false,
      timeoutMs: 90000,
      profileDir,
      profileUnique: false
    });
  } catch (e) {
    console.log('#' + i, '异常', e.message);
    continue;
  }
  const items = extractItems(r.apis || []);
  const n = items.filter((x) => x.site === '抖音搜索').length;
  console.log('#' + i, ((Date.now() - t0) / 1000).toFixed(1) + 's', '搜索结果=' + n, '条目=' + items.length,
    'text=' + r.textLen, 'cap=' + (r.captcha ? '有' : '无'), r.note ? 'note=' + r.note : '');
  const first = items.find((x) => x.site === '抖音搜索');
  if (first) console.log('   *', String(first.title).slice(0, 40), '@' + (first.author || ''), '赞' + (first.like || 0));
  await new Promise((res) => setTimeout(res, 6000));
}
process.exit(0);
