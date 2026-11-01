// 走真实入口（browseWithCookies）跑抖音搜索页，验证「撞验证码→自动过→继续刷」整条链路。
// 用法：node scripts/test-browse-captcha.mjs [url]
import { browseWithCookies } from '../src/web-browse.js';

const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const URL_TARGET = process.argv[2] || 'https://www.douyin.com/search/%E5%BD%B1%E4%B9%8B%E5%88%83%E9%9B%B6';

const t0 = Date.now();
const res = await browseWithCookies(CHROME, URL_TARGET, {
  cookiesFile: 'E:/qq-bridge/state/cookies/douyin.txt',
  profileDir: 'E:/qq-bridge/state/web-browse-profile',
  profileUnique: true,
  scrolls: 3,
  screenshot: false,
  timeoutMs: 150000,
  log: (m) => console.log(m)
});

console.log('=== 结果 ===');
console.log(JSON.stringify({
  ok: res.ok,
  error: res.error,
  title: res.title,
  secs: res.secs || Number(((Date.now() - t0) / 1000).toFixed(1)),
  textLen: res.textLen,
  injected: res.injected,
  cards: Array.isArray(res.cards) ? res.cards.length : 0,
  apis: Array.isArray(res.apis) ? res.apis.length : 0,
  ua: res.uaUsed,
  captcha: res.captcha,
  trace: res.capTrace
}, null, 1));
const text = String(res.text || '');
console.log('正文前 400：', text.slice(0, 400).split(String.fromCharCode(10)).join(' / '));
if (Array.isArray(res.apis) && res.apis.length) {
  console.log('XHR 清单：');
  for (const a of res.apis) console.log('  ' + a.status + ' ' + a.len + 'B ' + String(a.url).slice(0, 110));
}
if (Array.isArray(res.cards) && res.cards.length) {
  console.log('卡片前三：');
  for (const c of res.cards.slice(0, 3)) console.log('  -', c.text.slice(0, 90), '|', c.href);
}
if (Array.isArray(res.apis)) {
  const { extractItems, itemsFromText } = await import('../src/web-browse.js');
  const items = extractItems(res.apis);
  console.log('解析出条目 =', items.length);
  for (const it of items.slice(0, 12)) console.log('  *', '[' + it.site + ']', String(it.title).slice(0, 60), '@' + (it.author || ''), '赞' + (it.like || 0), it.video || '');
  if (!items.length) {
    const t = itemsFromText(text);
    console.log('正文兜底条目 =', t.length, t.slice(0, 5).map((x) => x.title).join(' / '));
  }
}
