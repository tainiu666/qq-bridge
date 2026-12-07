// 把 refs/depth（1320 张深度图）和 refs/anime/line（281 张线稿）都挂进 wardrobe_index.json
// - depth：按文件名 id 从已有 pose 条目借中文名/体系/角度
// - anime_line：按 id 从 anime-zh.json 借名称/分类/标签
// 可重复执行：先删掉旧的 depth / anime_line 条目再重建。
import fs from 'node:fs';
import path from 'node:path';

const REFS = 'E:/qq-bridge/refs';
const INDEX = path.join(REFS, 'wardrobe_index.json');
const ANIME_JSON = path.join(REFS, 'anime', 'anime-zh.json');
const DEPTH_DIR = path.join(REFS, 'depth');
const LINE_DIR = path.join(REFS, 'anime', 'line');

const parsed = JSON.parse(fs.readFileSync(INDEX, 'utf8'));
const items = Array.isArray(parsed.items) ? parsed.items : [];
const before = items.length;

// 先剔掉旧的（可重跑）
const kept = items.filter((it) => it.k !== 'depth' && it.k !== 'anime_line');
console.log('原有条目', before, '→ 保留', kept.length, '（移除旧 depth/anime_line', before - kept.length, '条）');

// id → pose 条目（借中文名）
const poseByName = new Map();
for (const it of kept) {
  if (!String(it.k || '').startsWith('pose_')) continue;
  poseByName.set(String(it.n).toLowerCase(), it);
}

function pngSize(file) {
  // 只读 PNG 头 24 字节拿宽高，省内存
  try {
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(24);
    fs.readSync(fd, buf, 0, 24, 0);
    fs.closeSync(fd);
    if (buf.readUInt32BE(0) !== 0x89504e47) return { w: 0, h: 0 };
    return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
  } catch { return { w: 0, h: 0 }; }
}

// ---------- depth ----------
const depthItems = [];
if (fs.existsSync(DEPTH_DIR)) {
  for (const f of fs.readdirSync(DEPTH_DIR)) {
    if (!/\.png$/i.test(f)) continue;
    const id = f.replace(/\.png$/i, '');
    const base = poseByName.get(id.toLowerCase());
    const { w, h } = pngSize(path.join(DEPTH_DIR, f));
    const nm = base?.nm || id;
    depthItems.push({
      n: id + '__depth',
      k: 'depth',
      lib: 'depth',
      c: '深度图',
      w, h,
      nm: nm + '・深度图',
      cls: base?.cls || '姿势',
      ang: base?.ang || '',
      tg: base?.tg || [],
      srch: [id, '深度图', 'depth', nm, base?.cls || '', base?.ang || ''].join(' ').toLowerCase(),
    });
  }
}
console.log('depth 条目:', depthItems.length);

// ---------- anime line ----------
const animeJson = JSON.parse(fs.readFileSync(ANIME_JSON, 'utf8'));
const animeById = new Map();
for (const it of animeJson) animeById.set(String(it.id || '').toLowerCase(), it);

const lineItems = [];
if (fs.existsSync(LINE_DIR)) {
  for (const f of fs.readdirSync(LINE_DIR)) {
    if (!/\.(png|jpg|jpeg|webp)$/i.test(f)) continue;
    const id = f.replace(/\.(png|jpg|jpeg|webp)$/i, '');
    const a = animeById.get(id.toLowerCase());
    const { w, h } = pngSize(path.join(LINE_DIR, f));
    lineItems.push({
      n: id + '__line',
      k: 'anime_line',
      lib: 'anime_line',
      c: '二次元线稿',
      w, h,
      nm: (a?.['名称'] || id) + '・线稿',
      cls: a?.['分类'] || '二次元',
      tg: String(a?.['标签'] || '').split(/,\s*/).filter(Boolean),
      en: String(a?.['标签'] || ''),
      srch: [id, '二次元线稿', '线稿', 'lineart', a?.['名称'] || '', a?.['分类'] || '', a?.['标签'] || ''].join(' ').toLowerCase(),
    });
  }
}
console.log('anime_line 条目:', lineItems.length);

const merged = kept.concat(depthItems, lineItems);
parsed.items = merged;
parsed.count = merged.length;

// 统计各库
const stat = {};
for (const it of merged) stat[it.k] = (stat[it.k] || 0) + 1;
parsed.series = parsed.series || {};
console.log('新总数:', merged.length);

const bak = INDEX + '.bak-before-depth-' + new Date().toISOString().slice(0, 10).replace(/-/g, '');
if (!fs.existsSync(bak)) fs.copyFileSync(INDEX, bak);
fs.writeFileSync(INDEX, JSON.stringify(parsed), 'utf8');
console.log('已写入。分类统计:');
for (const [k, v] of Object.entries(stat).sort((a, b) => b[1] - a[1])) console.log('  ' + k.padEnd(14) + v);
