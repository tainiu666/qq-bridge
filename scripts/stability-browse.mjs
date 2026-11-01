// 连打几轮 /api/web/browse 看稳定性（默认抖音搜索页，可传关键词）
// 用法：node scripts/stability-browse.mjs [轮数] [关键词|discover]
import fs from 'node:fs';
import path from 'node:path';

const base = process.env.BRIDGE_BASE || 'http://127.0.0.1:3100';
const tokenFile = path.resolve('state/console-token');
const token = process.env.CONSOLE_TOKEN || (fs.existsSync(tokenFile) ? fs.readFileSync(tokenFile, 'utf8').trim() : '');
const rounds = Math.max(1, Number(process.argv[2] || 1));
const kw = String(process.argv[3] || '影之刃零');
const gapMs = Number(process.argv[4] || 3000);

const mkUrl = () => (/^(discover|home)$/i.test(kw) ? 'https://www.douyin.com/discover' : 'https://www.douyin.com/search/' + encodeURIComponent(kw));

for (let i = 1; i <= rounds; i += 1) {
  const url = mkUrl();
  const t0 = Date.now();
  let out = null;
  try {
    const r = await fetch(base + '/api/web/browse', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-console-token': token },
      body: JSON.stringify({ url, scrolls: 2, screenshot: false })
    });
    out = await r.json();
  } catch (e) {
    console.log('#' + i, '请求失败', e.message);
    continue;
  }
  const items = out.items || [];
  const bySite = {};
  for (const it of items) bySite[it.site] = (bySite[it.site] || 0) + 1;
  console.log('#' + i, ((Date.now() - t0) / 1000).toFixed(1) + 's', 'ok=' + out.ok, 'title=' + String(out.title || '').slice(0, 24),
    'text=' + out.textLen, 'apis=' + out.apiCount, 'items=' + items.length, JSON.stringify(bySite),
    'cap=' + (out.captcha ? '有' : '无'), 'inj=' + out.injected, out.note ? 'note=' + out.note : '');
  const first = items[0];
  if (first) console.log('   首条：', String(first.title || '').slice(0, 46), '@' + (first.author || ''), '赞' + (first.like || 0));
  if (i < rounds) await new Promise((r) => setTimeout(r, gapMs));
}
process.exit(0);
