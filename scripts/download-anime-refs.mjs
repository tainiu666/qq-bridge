// 下载 Deeyu 二次元造型库（CharaDB 公开版）到 refs/anime/
// - 彩图 JPG → refs/anime/img/<id>.jpg
// - 姿势线稿 PNG → refs/anime/line/<id>.png
// 已存在的跳过；并发 8；失败重试 2 次。
import fs from 'node:fs';
import path from 'node:path';

const ROOT = 'E:/qq-bridge/refs/anime';
const INDEX = path.join(ROOT, 'anime-zh.json');
const IMG_DIR = path.join(ROOT, 'img');
const LINE_DIR = path.join(ROOT, 'line');
const CONCURRENCY = 8;
const RETRY = 2;

fs.mkdirSync(IMG_DIR, { recursive: true });
fs.mkdirSync(LINE_DIR, { recursive: true });

const items = JSON.parse(fs.readFileSync(INDEX, 'utf8'));
console.log('索引条数:', items.length);

// 摊平成下载任务
const tasks = [];
for (const it of items) {
  const id = String(it.id || '').trim();
  if (!id) continue;
  const pic = String(it['原图'] || '').trim();
  if (pic) tasks.push({ id, url: pic, dir: IMG_DIR, kind: 'img' });
  const line = String(it['线稿'] || '').trim();
  if (line) tasks.push({ id, url: line, dir: LINE_DIR, kind: 'line' });
}
console.log('下载任务:', tasks.length, '（彩图', tasks.filter(t => t.kind === 'img').length,
  '/ 线稿', tasks.filter(t => t.kind === 'line').length, '）');

function extOf(url) {
  const m = /\.(jpg|jpeg|png|webp)(\?|$)/i.exec(url);
  return m ? '.' + m[1].toLowerCase() : '.jpg';
}

async function fetchOne(t) {
  const dest = path.join(t.dir, t.id + extOf(t.url));
  try {
    const st = fs.statSync(dest);
    if (st.size > 500) return 'skip';
  } catch { }
  for (let attempt = 0; attempt <= RETRY; attempt++) {
    try {
      const res = await fetch(t.url, {
        headers: { 'Referer': 'https://deeyu.github.io/', 'User-Agent': 'Mozilla/5.0' },
        signal: AbortSignal.timeout(30000),
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length < 500) throw new Error('too small');
      fs.writeFileSync(dest, buf);
      return 'ok';
    } catch (e) {
      if (attempt === RETRY) return 'fail:' + e.message;
      await new Promise(r => setTimeout(r, 800 * (attempt + 1)));
    }
  }
}

let ok = 0, skip = 0, fail = 0;
const failed = [];
let idx = 0;
const t0 = Date.now();

async function worker() {
  for (; ;) {
    const i = idx++;
    if (i >= tasks.length) return;
    const t = tasks[i];
    const r = await fetchOne(t);
    if (r === 'ok') ok++;
    else if (r === 'skip') skip++;
    else { fail++; failed.push(t.id + ' ' + r); }
    const done = ok + skip + fail;
    if (done % 100 === 0 || done === tasks.length) {
      const sec = Math.round((Date.now() - t0) / 1000);
      console.log(`进度 ${done}/${tasks.length}  新下 ${ok} 跳过 ${skip} 失败 ${fail}  ${sec}s`);
    }
  }
}

await Promise.all(Array.from({ length: CONCURRENCY }, worker));

console.log('=== 完成 ===');
console.log('新下:', ok, '跳过:', skip, '失败:', fail, '耗时:', Math.round((Date.now() - t0) / 1000) + 's');
if (failed.length) console.log('失败清单(前20):\n' + failed.slice(0, 20).join('\n'));
