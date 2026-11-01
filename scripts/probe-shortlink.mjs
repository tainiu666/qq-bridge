// 隔离复现：只调 douyin.js，不经 bridge 路由，看短链这条路在哪一步炸。
import path from 'node:path';
import { downloadDouyinVideo, resolveDouyinUrl, douyinAwemeId, makePlayCache } from '../src/douyin.js';
import { findBrowser } from '../src/web-read.js';

const raw = process.argv[2] || 'https://v.douyin.com/iRNBho6u/';
const t0 = Date.now();
const step = (m) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${m}`);

step('输入 ' + raw);
let id = douyinAwemeId(raw);
if (!id) {
  const resolved = await resolveDouyinUrl(raw);
  step('resolve -> ' + (resolved || '(空)'));
  id = douyinAwemeId(resolved);
}
step('aweme_id = ' + (id || '(空)'));
if (!id) process.exit(2);

const cache = makePlayCache(path.resolve('state/douyin-play.json'));
step('缓存命中? ' + (cache.get(id) ? '是 ' + cache.get(id).length + ' 条' : '否'));
const browser = findBrowser();
step('浏览器 ' + (browser || '(没找到)'));
const r = await downloadDouyinVideo(id ? `https://www.douyin.com/video/${id}` : raw, {
  browser,
  cache,
  cookiesFile: path.resolve('state/cookies/douyin.txt'),
  profileDir: path.resolve('state/wb-profile-shortlinktest'),
  maxBytes: 40 * 1024 * 1024,
  browseTimeoutMs: 55000
});
step('结果 ok=' + r.ok + ' via=' + (r.via || '-') + ' bytes=' + (r.bytes || 0) + ' err=' + (r.error || '-'));
