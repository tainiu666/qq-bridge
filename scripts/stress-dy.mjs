// 抖音真实压测：走 /api/web/browse（真实接口），不同搜索 URL 绕开缓存，连跑 N 轮。
// 记录每轮耗时/接口数/条目数，并在末尾打印 bridge PID 与 guard.log 尾部，用来看有没有崩。
import fs from 'node:fs';
import path from 'node:path';
const STATE = path.resolve('state');
const token = fs.readFileSync(path.join(STATE, 'console-token'), 'utf8').trim();
const words = ['美食', '游戏', '电影', '旅行', '猫', '健身'];
const rounds = Number(process.argv[2] || 4);
const t0 = Date.now();
function alive() {
  try {
    const raw = fs.readFileSync(path.join(STATE, 'bridge.lock'), 'utf8').trim();
    const pid = raw.startsWith('{') ? Number(JSON.parse(raw)?.pid) : Number(raw);
    if (!Number.isInteger(pid) || pid <= 0) return 0;
    process.kill(pid, 0);
    return pid;
  } catch { return 0; }
}
async function browse(url) {
  const t = Date.now();
  const r = await fetch('http://127.0.0.1:3100/api/web/browse', {
    method: 'POST',
    headers: { 'x-console-token': token, 'content-type': 'application/json' },
    body: JSON.stringify({ url, scrolls: 4, screenshot: false }),
    signal: AbortSignal.timeout(180000)
  }).catch((e) => ({ status: 0, text: async () => 'fetch失败:' + (e && e.message) }));
  const txt = await r.text().catch(() => '');
  let j = null; try { j = JSON.parse(txt); } catch {}
  return {
    ms: Date.now() - t, status: r.status, ok: j?.ok,
    items: j?.items?.length ?? 0, apis: j?.apis?.length ?? 0,
    apiBody: (j?.apis || []).reduce((n, a) => n + String(a?.body || '').length, 0),
    note: j?.note || '', err: j?.error || (j ? '' : txt.slice(0, 150))
  };
}
for (let i = 0; i < rounds; i++) {
  const w = words[i % words.length];
  const url = i % 2 === 0
    ? 'https://www.douyin.com/search/' + encodeURIComponent(w) + '?type=general'
    : 'https://www.douyin.com/search/' + encodeURIComponent(w) + '?type=video';
  const pidBefore = alive();
  const g = await browse(url);
  const pidAfter = alive();
  console.log(`#${i + 1} w=${w} pid=${pidBefore}->${pidAfter} ${g.ms}ms st=${g.status} ok=${g.ok} items=${g.items} apis=${g.apis} body=${(g.apiBody / 1048576).toFixed(1)}MB ${g.note ? 'note=' + g.note : ''} ${g.err ? 'ERR=' + g.err : ''}`);
  if (pidBefore && !pidAfter) { console.log('!! 桥接在这一轮里死了'); }
}
console.log('总耗时 ' + ((Date.now() - t0) / 1000).toFixed(1) + 's');
const gl = path.join(STATE, 'guard.log');
if (fs.existsSync(gl)) console.log('--- guard.log 尾 ---\n' + fs.readFileSync(gl, 'utf8').trim().split('\n').slice(-5).join('\n'));
const dl = path.join(STATE, 'dumps');
if (fs.existsSync(dl)) { const f = fs.readdirSync(dl); console.log('--- dumps: ' + (f.length ? f.join(', ') : '无') + ' ---'); }
