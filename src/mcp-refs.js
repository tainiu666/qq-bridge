// 参考图库检索 MCP server（stdio）。由 DSH 的 MCP 客户端 spawn。
//
// 为什么需要它：
//   QQ 里的角色没有任何本地文件工具（不能 ls、不能读盘），所以哪怕工作区里
//   已经挂好了 refs/wardrobe（4345 张服装/姿势/人像），她也只知道存在、不知道文件名。
//   按中文搜索素材；refs_pick 只取索引里的原图，并附上预览。
//
// 安全设计：
// - 只接受素材 ID。索引、原图、暂存目录由服务端固定。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const REFS = fileURLToPath(new URL('../refs/', import.meta.url));
const INDEX_FILE = path.join(REFS, 'wardrobe_index.json');
const ANIME_INDEX = path.join(REFS, 'anime', 'anime-zh.json');
const FLOW = fileURLToPath(new URL('../tools/comfy_flow.py', import.meta.url));
// 2026-12-09：原来只认一个硬编码路径（还是上一台机器 TaiNiu 的用户目录），DSH_PYTHON 没注入
// 就整条 refs 链路 ENOENT（refs_search / refs_pick / compose 全挂）。改成候选表逐个试。
const PY_CANDIDATES = [
  process.env.QQB_REFS_PYTHON,
  process.env.DSH_PYTHON,
  'C:/Users/28612/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/python/python.exe',
  'F:/Comfy-Desktop/ComfyUI-Installs/ComfyUI/ComfyUI/.venv/Scripts/python.exe',
  'python',
].filter(Boolean);
async function runPy(args, opts = {}) {
  let lastErr;
  for (const py of PY_CANDIDATES) {
    try {
      return await run(py, args, { windowsHide: true, ...opts });
    } catch (error) {
      lastErr = error;
      if (error?.code !== 'ENOENT') throw error;
    }
  }
  throw lastErr || new Error('找不到可用的 python（refs 需要 numpy+PIL）');
}
const run = promisify(execFile);
const MAX_LIMIT = 20;

let cache = null;
let cacheStamp = '';
function loadItems() {
  const libraries = ['depth', 'anime', 'anime_line'];
  const dirs = libraries.map((lib) => libDirOf({ lib }));
  const stamp = [INDEX_FILE, ANIME_INDEX, ...dirs].map((file) => fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs).join(':');
  if (cache && stamp === cacheStamp) return cache;
  const parsed = JSON.parse(fs.readFileSync(INDEX_FILE, 'utf8'));
  const items = new Map((Array.isArray(parsed.items) ? parsed.items : []).map((item) => [item.n.toLowerCase(), item]));
  const animeRows = fs.existsSync(ANIME_INDEX) ? JSON.parse(fs.readFileSync(ANIME_INDEX, 'utf8')) : [];
  const anime = new Map((Array.isArray(animeRows) ? animeRows : []).map((item) => [String(item.id).toLowerCase(), item]));
  for (const [i, dir] of dirs.entries()) {
    if (!fs.existsSync(dir)) continue;
    const lib = libraries[i];
    for (const file of fs.readdirSync(dir, { withFileTypes: true })) {
      const ext = path.extname(file.name);
      const stem = path.basename(file.name, ext);
      if (!file.isFile() || !IMG_EXTS.includes(ext.toLowerCase()) || !/^[a-z0-9_-]+$/i.test(stem)) continue;
      const suffix = lib === 'depth' ? '__depth' : lib === 'anime_line' ? '__line' : '';
      const id = stem + suffix;
      const key = id.toLowerCase();
      if (items.has(key)) continue;
      const base = stem.toLowerCase();
      const view = /_(front|side|diag|low|high)$/i.exec(stem)?.[1]?.toLowerCase();
      if (lib === 'depth') {
        const pose = items.get(base);
        items.set(key, { ...pose, n: id, lib, k: 'depth', v: view, ang: pose?.ang || VIEW_LABEL[view],
          cls: pose?.cls || '姿势深度图', srch: `${id} 深度图 人体 姿势 ${pose?.srch || VIEW_LABEL[view] || ''}` });
        continue;
      }
      const meta = anime.get(base);
      const kind = lib === 'anime_line' ? 'anime_line' : ANIME_KIND[meta?.模式];
      if (!kind) continue;
      items.set(key, { n: id, lib, k: kind, nm: meta?.名称 || stem, cls: meta?.分类 || '二次元线稿',
        tg: meta?.标签, srch: `${id} 二次元 ${lib === 'anime_line' ? '线稿 姿势' : ''} ${meta?.检索 || ''}` });
    }
  }
  cache = [...items.values()];
  cacheStamp = stamp;
  return cache;
}

// 【多库 2026-11-25】原来所有素材都固定从 refs/wardrobe 取 .png；
// 现在二次元库（CharaDB）落在 refs/anime/img，是 .jpg，所以按条目 lib 字段分库、
// 按磁盘上实际存在的扩展名取文件。
const IMG_EXTS = ['.png', '.jpg', '.jpeg', '.webp'];
const ANIME_KIND = { outfit: 'anime_outfit', hair: 'anime_hair', pose: 'anime_pose' };
const VIEW_LABEL = { front: '正面', side: '侧面', diag: '斜侧', low: '仰视', high: '俯视' };

function libDirOf(ref) {
  const lib = String(ref?.lib || '').toLowerCase();
  if (lib === 'anime') return path.join(REFS, 'anime', 'img');
  if (lib === 'anime_line') return path.join(REFS, 'anime', 'line');
  if (lib === 'depth') return path.join(REFS, 'depth');
  return path.join(REFS, 'wardrobe');
}

// 深度图和二次元线稿的 id 跟姿势/彩图完全重名，所以索引里带 __depth / __line 后缀区分；
// 取文件时要把后缀剥掉，落到真实文件名。
const LIB_SUFFIX = /__(depth|line)$/i;

function baseNameOf(name) {
  return String(name || '').replace(LIB_SUFFIX, '');
}

function normalizeId(value) {
  const input = String(value).trim();
  const ext = path.extname(input).toLowerCase();
  return (IMG_EXTS.includes(ext) ? input.slice(0, -ext.length) : input).toLowerCase();
}

function pickFile(name, dir) {
  const base = baseNameOf(name);
  if (dir) {
    for (const ext of IMG_EXTS) {
      try {
        if (fs.statSync(path.join(dir, base + ext)).isFile()) return base + ext;
      } catch { }
    }
  }
  return base + '.png';
}

/** 搜索列表里给用户看的标识：带后缀的库直接报 id，其他库仍是 文件名.png */
function displayId(item) {
  const n = String(item?.n || '');
  return LIB_SUFFIX.test(n) ? n : pickFile(n, libDirOf(item));
}

function cleanText(value, max = 120) {
  return String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

// 群友的口语 → 库里的官方叫法。不展开的话「跪趴」「后入」这种词一条都搜不到，
// 因为库里写的是「四肢着地」「后入位」「手扶墙顶胯」。
const ALIAS = {
  后入: ['后入位', '手扶墙顶胯', '挺背', '四肢着地'],
  跪趴: ['四肢着地', '趴卧', '跪立'],
  趴: ['趴卧', '四肢着地', '俯卧', '双手前撑'],
  爬: ['四肢着地', '双手触地'],
  跪: ['跪立', '单膝跪', '双膝跪'],
  坐: ['坐姿', '正坐', '侧坐', '女孩坐'],
  躺: ['仰卧', '侧卧'],
  卧: ['趴卧', '仰卧', '侧卧'],
  站: ['站立', '站姿', '立位'],
  蹲: ['蹲姿'],
  劈腿: ['M字开腿', '开腿', '单腿高抬'],
  开腿: ['M字开腿', '单腿高抬'],
  举手: ['双臂上举伸展', '单手支撑', '双手举起'],
  抬手: ['双臂上举伸展', '单手上举', '举手'],
  托腮: ['托腮', '手扶膝'],
  叉腰: ['双手扶腰', '手扶腰'],
  抱头: ['双手抱头后', '双手抱后脑'],
  抬腿: ['单腿高抬', '手握脚踝', '提腿'],
  撩发: ['撩发', '双手撩发'],
  仰头: ['后仰', '上体后仰', '背部后仰'],
  后仰: ['后仰', '上体后仰', '背部后仰'],
  弯腰: ['前倾', '身体柔弯'],
  前倾: ['前倾', '双手前撑'],
  翘臀: ['趴卧', '四肢着地', '挺背', '猫式'],
  传教士: ['正常位'],
  骑乘: ['骑乘位', '骑乘风'],
  侧躺: ['侧卧'],
  单膝: ['单膝立起', '单膝跪'],
  双手: ['双手', '双臂'],
  面对面: ['面对面', '贴脸'],
  抱: ['抱', '搂', '背'],
  双人: ['双人', '两人', '面对面'],
  情侣: ['双人', '面对面', '抱'],
  性感: ['性感', '大胆'],
  可爱: ['可爱'],
};

/** 把 query 拆成 AND 组，每组是若干 OR 候选词。空格=且，`|`=或。 */
function parseQuery(q) {
  return q
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => {
      const alts = word.split('|').filter(Boolean);
      const expanded = [];
      for (const w of alts) {
        expanded.push(w);
        const alias = ALIAS[w];
        if (Array.isArray(alias)) expanded.push(...alias);
      }
      return Array.from(new Set(expanded));
    });
}

function matchScore(item, groups) {
  const key = item.n.toLowerCase();
  const tags = [item.nm, item.cls, item.en, item.tag, ...(item.tg || []), ...(item.pal || []).map((c) => c[2])]
    .join(' ').toLowerCase();
  const blob = String(item.srch || '').toLowerCase();
  let total = 0;
  for (const alts of groups) {
    const score = Math.max(0, ...alts.map((value, i) => {
      const word = value.toLowerCase().replace(/\.png$/, '');
      return word === key ? 20 : tags.includes(word) ? (i ? 3 : 5) : blob.includes(word) ? (i ? 1 : 2) : 0;
    }));
    if (!score) return -1;
    total += score;
  }
  return total;
}

function describe(item) {
  const bits = [];
  if (item.nm) bits.push(item.nm);
  if (item.cls) bits.push('[' + item.cls + ']');
  if (item.ang) bits.push(item.ang);
  if (item.tg) bits.push(item.tg);
  return bits.join(' ');
}

const KINDS = [
  'spring', 'summer', 'autumn', 'winter', 'sexy', 'lingerie', 'swim', 'party',
  'pose_full', 'pose_sexy', 'pose_upper', 'pose_pair', 'face',
  'anime_outfit', 'anime_hair', 'anime_pose',
  'depth', 'anime_line',
];

const server = new McpServer({ name: 'refs', version: '1.0.0' });

server.tool(
  'refs_search',
  '按中文关键词找服装、姿势和发型妆容。返回素材 ID 和描述；选中后用 refs_pick 看预览并取得工作区路径。未指定机位时每个动作只列一次，点名机位可筛选。普通动作可直接写提示词，需要指定方向或动作难画再查。',
  {
    query: z.string().describe('中文关键词，空格=同时满足，| =或，例如「跪趴」「双手 举起」「猫式|趴姿」「白 针织」'),
    kind: z.enum(KINDS).optional().describe('按类别筛选。人体姿势深度图用 depth，二次元线稿用 anime_line，二次元彩图用 anime_outfit / anime_hair / anime_pose。'),
    view: z.enum(['front', 'side', 'diag', 'low', 'high']).optional().describe('机位：front 正面 / side 侧面 / diag 斜侧 / low 仰视 / high 俯视，只对姿势线稿有意义'),
    limit: z.number().int().min(1).max(MAX_LIMIT).optional().describe('返回条数，默认 8'),
  },
  async ({ query, kind, view, limit }) => {
    try {
      const items = loadItems();
      const q = cleanText(query, 200);
      const want = Math.min(Math.max(Number(limit) || 8, 1), MAX_LIMIT);
      const pool = items.filter((it) => {
        if (kind && it.k !== kind) return false;
        if (view && it.v !== view) return false;
        return true;
      });
      const groups = parseQuery(q);
      const rank = (terms) => pool.map((it) => ({ it, score: matchScore(it, terms) })).filter(({ score }) => score >= 0);
      let matched = rank(groups);
      let note = '';
      // 一次降级：只用第一个词再找一遍，避免"多写一个词就全军覆没"
      if (matched.length === 0 && groups.length > 1) {
        matched = rank([groups[0]]);
        if (matched.length > 0) note = `（「${q}」整体没命中，这里只按「${groups[0][0]}」找的）\n`;
      }
      if (matched.length === 0) {
        return {
          content: [{
            type: 'text',
            text: `没找到「${q}」${kind ? '（类别 ' + kind + '）' : ''}。可以换更短的词，或去掉 kind/view；库里姿势按「站立/坐姿/跪立/趴卧/四肢着地/蹲姿/仰卧/侧卧/前倾/单膝立起/双手上举/托腮/撩发/后入位/骑乘位/正常位」这类词命名。`,
          }],
        };
      }
      const order = { front: 0, diag: 1, side: 2, low: 3, high: 4 };
      matched.sort(({ it: a, score: sa }, { it: b, score: sb }) => {
        if (sa !== sb) return sb - sa;
        const ka = (a.i ?? 0) - (b.i ?? 0);
        if (ka !== 0) return ka;
        return (order[a.v] ?? 9) - (order[b.v] ?? 9);
      });
      matched = matched.map(({ it }) => it);
      if (!view) {
        const seen = new Set();
        matched = matched.filter((it) => {
          const stem = baseNameOf(it.n);
          const key = it.v ? `${it.lib || 'wardrobe'}:${stem.slice(0, -(it.v.length + 1))}` : it.n;
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        });
      }
      const shown = matched.slice(0, want);
      const lines = shown.map((it, i) => `${i + 1}. ${displayId(it)}  ${describe(it)}  ${(it.w && it.h) ? it.w + "×" + it.h : ""}`);
      const more = matched.length > shown.length ? `\n（共 ${matched.length} 条匹配，只列了前 ${shown.length} 条）` : '';
      return {
        content: [{
          type: 'text',
          text: `${note}找到 ${matched.length} 条，取前 ${shown.length} 条：\n${lines.join('\n')}${more}\n\n` +
            '选中后用 refs_pick(name=素材 ID)。有角色原图要换装或换动作时，服装或姿势传给 comfy_draw 的 edit_reference。只用线稿引导新图时传 controlnet_image。发型和妆容可看预览后写进提示词。',
        }],
      };
    } catch (error) {
      return {
        // 【2026-11-18 修·P1】原来直出 error.message：索引缺失/损坏时会把
        // E:\qq-bridge\refs\... 这类绝对路径原样回给模型，再被复述进群。
        content: [{ type: 'text', text: `图库检索失败：${String((error && error.message) || error).replace(/[A-Za-z]:[\\/][^\s"']*/g, (m) => '…/' + m.split(/[\\/]/).pop()).slice(0, 200)}` }],
        isError: true,
      };
    }
  }
);

server.tool(
  'refs_info',
  '查一张参考图的详细信息（中文名、分类、体系、角度、标签、主色）。给 refs_search 返回的文件名或纯编号都行，例如 full_sexy_P040_side 或 P040。',
  {
    name: z.string().describe('文件名（可省略 .png）或编号，例如 full_sexy_P040_side / AUT-0029'),
  },
  async ({ name }) => {
    try {
      const key = normalizeId(cleanText(name, 90));
      const items = loadItems();
      const exact = items.find((it) => it.n.toLowerCase() === key);
      const found = exact ? [exact] : items.filter((it) => {
        const stem = it.n.toLowerCase();
        return stem === key || stem.startsWith(key + '_')
          || (it.v && stem.split('_').at(-2) === key);
      });
      if (found.length === 0) {
        return { content: [{ type: 'text', text: `库里没有「${key}」。先用 refs_search 按中文描述找。` }] };
      }
      const lines = found.slice(0, 10).map((it) => {
        const pal = Array.isArray(it.pal) && it.pal.length
          ? '；主色 ' + it.pal.slice(0, 3).map((p) => `${p[2]}(${p[0]})`).join(' / ')
          : '';
        return `${displayId(it)}\n   ${describe(it)}\n   ${it.sys || ''} ${it.hair || ''} ${it.sty || ''}${pal}`;
      });
      return { content: [{ type: 'text', text: lines.join('\n') }] };
    } catch (error) {
      console.error('[refs] 查询图库失败', error);
      return {
        content: [{ type: 'text', text: '参考图库查询失败，请查看本机工具日志和图库索引。' }],
        isError: true,
      };
    }
  }
);

server.tool(
  'refs_pick',
  '按 refs_search 返回的精确 ID 取工作区素材和预览。请用回执的 PATH，深度图和二次元线稿的暂存名保留 __depth 或 __line。参考编辑用 edit_reference，单独引导构图用 controlnet_image。',
  { name: z.string().max(90).describe('素材 ID，可带图片扩展名，不接受路径，例如 AUT-0029 或 full_single_P001_front') },
  async ({ name }) => {
    const fail = (error) => ({ content: [{ type: 'text', text: String(error) }], isError: true });
    try {
      const key = normalizeId(name);
      if (!/^[a-z0-9_-]+$/.test(key)) return fail('只接受图库素材 ID。');
      const ref = loadItems().find((it) => it.n.toLowerCase() === key);
      if (!ref) return fail('找不到该素材，请从 refs_search 选一个精确 ID。');
      const libBase = fs.realpathSync(libDirOf(ref));
      const fname = pickFile(ref.n, libBase);
      const source = fs.realpathSync(path.join(libBase, fname));
      if (path.relative(libBase, source) !== fname || !fs.statSync(source).isFile()) {
        return fail('找不到索引对应的源图。');
      }
      const folder = path.join(REFS, 'pick');
      fs.mkdirSync(folder, { recursive: true });
      if (path.relative(fs.realpathSync(REFS), fs.realpathSync(folder)) !== 'pick') {
        return fail('素材暂存目录不在工作区。');
      }
      // 源库共用文件名，工作区按带图库后缀的索引 ID 区分素材。
      const stagedName = ref.n + path.extname(fname);
      const dest = path.join(folder, stagedName);
      try { fs.copyFileSync(source, dest, fs.constants.COPYFILE_EXCL); }
      catch (error) {
        if (error.code !== 'EEXIST') throw error;
        const stat = fs.lstatSync(dest);
        if (!stat.isFile() || stat.size !== fs.statSync(source).size
            || !fs.readFileSync(dest).equals(fs.readFileSync(source))) {
          return fail('已有不同的暂存文件，请核对素材。');
        }
      }
      const { stdout } = await runPy([FLOW, 'preview', dest], { timeout: 15000 });
      return { content: [
        { type: 'text', text: `PATH=${dest}\n${ref.k} · ${describe(ref)}${ref.w && ref.h ? ` · ${ref.w}×${ref.h}` : ''}` },
        { type: 'image', data: stdout.trim(), mimeType: 'image/jpeg' },
      ] };
    } catch (error) {
      return fail('取素材失败：' + (error.stderr || error.message));
    }
  }
);

await server.connect(new StdioServerTransport());
