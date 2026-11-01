// 量化一次抖音 browse 的内存开销：每 400ms 采点，报告 rss/heapUsed 峰值
import path from 'node:path';
import { findBrowser } from '../src/web-read.js';
import { browseWithCookies, extractItems } from '../src/web-browse.js';

const ROOT = 'E:/qq-bridge';
const browser = findBrowser();
const profileDir = path.join(ROOT, 'state', 'wb-profile-dyprobe2');
const cookiesFile = path.join(ROOT, 'state', 'cookies', 'douyin.txt');

const base = process.memoryUsage();
console.log('BASE rss=%sMB heap=%sMB ext=%sMB',
  Math.round(base.rss / 1048576), Math.round(base.heapUsed / 1048576), Math.round(base.external / 1048576));

let peak = { rss: base.rss, heap: base.heapUsed, ext: base.external, t: 0 };
const t0 = Date.now();
const timer = setInterval(() => {
  const m = process.memoryUsage();
  if (m.rss > peak.rss) peak.rss = m.rss;
  if (m.heapUsed > peak.heap) peak.heap = m.heapUsed;
  if (m.external > peak.ext) peak.ext = m.external;
}, 400);

const result = await browseWithCookies(browser, 'https://www.douyin.com/search/' + encodeURIComponent('汽车'), {
  cookiesFile, profileDir, profileUnique: false, scrolls: 2, screenshot: true, timeoutMs: 90000
});
clearInterval(timer);
const after = process.memoryUsage();
const secs = ((Date.now() - t0) / 1000).toFixed(1);
const items = extractItems(result.apis || []);
const bodyBytes = (result.apis || []).reduce((n, a) => n + String(a.body || '').length, 0);
console.log('browse ok=%s secs=%ss apis=%s items=%s apiBody=%sMB shots=%s',
  result.ok, secs, (result.apis || []).length, items.length, (bodyBytes / 1048576).toFixed(1), (result.shots || []).length);
console.log('PEAK rss=%sMB heap=%sMB ext=%sMB', Math.round(peak.rss / 1048576), Math.round(peak.heap / 1048576), Math.round(peak.ext / 1048576));
console.log('AFTER rss=%sMB heap=%sMB ext=%sMB', Math.round(after.rss / 1048576), Math.round(after.heapUsed / 1048576), Math.round(after.external / 1048576));
process.exit(0);
