// 抖音链路体检：browse 抓条目 → 拿一条视频链接 → video-frames 抽帧
// 用法：node scripts/probe-douyin-now.mjs [关键词]
import fs from 'node:fs';
import path from 'node:path';

const base = process.env.BRIDGE_BASE || 'http://127.0.0.1:3100';
const tokenFile = path.resolve('state/console-token');
const token = fs.readFileSync(tokenFile, 'utf8').trim();
const kw = String(process.argv[2] || '影之刃零');

async function post(p, body) {
  const t0 = Date.now();
  const r = await fetch(base + p, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-console-token': token },
    body: JSON.stringify(body)
  });
  const j = await r.json().catch(() => ({ ok: false, error: 'bad json' }));
  j.__status = r.status;
  j.__secs = ((Date.now() - t0) / 1000).toFixed(1);
  return j;
}

const url = 'https://www.douyin.com/search/' + encodeURIComponent(kw);
console.log('== browse', url);
const b = await post('/api/web/browse', { url, scrolls: 3, screenshot: true });
console.log('ok=%s status=%s secs=%ss title=%s apis=%s items=%s shots=%s cap=%s note=%s',
  b.ok, b.__status, b.__secs, String(b.title || '').slice(0, 40), b.apiCount,
  (b.items || []).length, (b.shots || []).length, b.captcha ? '有' : '无', b.note || '-');
if (b.error) console.log('ERROR:', b.error);
const items = b.items || [];
for (const it of items.slice(0, 5)) {
  console.log('  -', JSON.stringify(it).slice(0, 300));
}
if (b.shots?.[0]) {
  const s = b.shots[0];
  console.log('  shot keys:', Object.keys(s), 'bytes≈', s.data ? Math.round(s.data.length * 0.75) : 'n/a');
}

// 挑一个能当视频源的链接
const cand = items
  .map((x) => x.url || x.link || x.shareUrl || x.href)
  .filter((u) => typeof u === 'string' && /douyin\.com\/(video|note)\/\d+/.test(u));
console.log('\n可用视频链接：', cand.slice(0, 3));

const target = cand[0] || 'https://www.douyin.com/video/7432158802141752639';
console.log('\n== video-frames', target);
const v = await post('/api/media/video-frames', { url: target, frames: 9, maxSeconds: 60 });
console.log('ok=%s status=%s secs=%ss stage=%s', v.ok, v.__status, v.__secs, v.stage || '-');
if (v.error) console.log('ERROR:', String(v.error).slice(0, 500));
if (v.ok) {
  console.log('title=%s duration=%s note=%s bytes≈%s', String(v.title || '').slice(0, 40), v.duration, v.note,
    v.image?.data ? Math.round(v.image.data.length * 0.75) : 'n/a');
  if (v.image?.data) {
    fs.writeFileSync('state/douyin-frame-grid.jpg', Buffer.from(v.image.data, 'base64'));
    console.log('已存 state/douyin-frame-grid.jpg');
  }
}
process.exit(0);
