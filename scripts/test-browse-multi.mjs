// 多站点快检：每个 URL 走一遍 browseWithCookies，打印标题/正文/卡片/关键 XHR。
// 用法：node scripts/test-browse-multi.mjs
import { browseWithCookies } from '../src/web-browse.js';

const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const CASES = [
  ['发现页', 'https://www.douyin.com/discover'],
  ['搜索页', 'https://www.douyin.com/search/%E5%BD%B1%E4%B9%8B%E5%88%83%E9%9B%B6'],
  ['搜索页带参数', 'https://www.douyin.com/search/%E5%BD%B1%E4%B9%8B%E5%88%83%E9%9B%B6?type=general']
];

for (const [name, url] of CASES) {
  const t0 = Date.now();
  const res = await browseWithCookies(CHROME, url, {
    cookiesFile: 'E:/qq-bridge/state/cookies/douyin.txt',
    profileDir: 'E:/qq-bridge/state/web-browse-profile',
    profileUnique: true,
    scrolls: 4,
    screenshot: false,
    log: (m) => console.log('   ' + m)
  });
  const body = String(res.text || '');
  console.log('=== ' + name + ' ===');
  console.log('  ok=' + res.ok + ' 失败=' + (res.error || '-') + ' 用时=' + (res.secs || ((Date.now() - t0) / 1000).toFixed(1)) + 's');
  console.log('  标题=' + res.title + ' 正文=' + res.textLen + 'B 卡片=' + (res.cards || []).length + ' XHR=' + (res.apis || []).length + ' 验证码=' + JSON.stringify(res.captcha || null) + ' 回写cookie=' + res.savedCookies);
  const hit = (res.apis || []).filter((a) => /search|aweme\/v1\/web\/general/.test(String(a.url))).map((a) => String(a.url).slice(0, 80) + ' ' + a.len + 'B');
  console.log('  搜索类XHR=' + (hit.length ? JSON.stringify(hit) : '无'));
  console.log('  正文=' + body.slice(0, 260).split(String.fromCharCode(10)).join(' / '));
  const sj = (res.apis || []).filter((a) => /general\/search/.test(String(a.url)));
  for (const a of sj) console.log('  搜索响应前 200：' + String(a.body).slice(0, 200));
}
