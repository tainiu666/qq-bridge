// 参考图库检索 MCP server（stdio）。由 DSH 的 MCP 客户端 spawn。
//
// 为什么需要它：
//   QQ 里的角色没有任何本地文件工具（不能 ls、不能读盘），所以哪怕工作区里
//   已经挂好了 refs/wardrobe（4345 张服装/姿势/人像），她也只知道存在、不知道文件名。
//   这个 server 只做一件事：把中文描述翻译成具体文件路径，交给她去喂 edit_image。
//
// 安全设计：
// - 只读：只打开 E:/program/refs/wardrobe_index.json，不写、不删、不执行任何命令。
// - 路径硬编码，不接受调用方传入目录。
// - 返回的路径都用她工作区的相对写法 `refs/wardrobe/<文件名>.png`（junction 已挂好）。
import fs from 'node:fs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const INDEX_FILE = 'E:/program/refs/wardrobe_index.json';
const REL_PREFIX = 'refs/wardrobe/';
const MAX_LIMIT = 20;

let cache = null;
function loadItems() {
  if (!cache) {
    const parsed = JSON.parse(fs.readFileSync(INDEX_FILE, 'utf8'));
    cache = Array.isArray(parsed.items) ? parsed.items : [];
  }
  return cache;
}

function pickFile(name) {
  return REL_PREFIX + name + '.png';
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
  抬手: ['双臂上举伸展', '单腿高抬'],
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

function evaluate(item, groups) {
  if (groups.length === 0) return true;
  const blob = String(item.srch || '').toLowerCase();
  return groups.every((alts) => alts.some((w) => blob.includes(w.toLowerCase())));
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
];

const server = new McpServer({ name: 'refs', version: '1.0.0' });

server.tool(
  'refs_search',
  '在本地参考图库里按中文描述找图，返回可以直接喂给 edit_image 的 source_path。库里有 4345 张：服装无头人台 1407 套（spring/summer/autumn/winter/sexy/lingerie/swim/party）、姿势线稿 1439 张（pose_full 单人 / pose_sexy 性感 / pose_upper 上半身 / pose_pair 双人，每组 5 个机位 front/side/diag/low/high）、真人近景 1499 张（face，发型妆容参考）。口语会自动对上官方叫法（跪趴→四肢着地、后入→后入位、翘臀→趴卧 等）。要摆姿势就查 pose_*，要换衣服就查服装类。',
  {
    query: z.string().describe('中文关键词，空格=同时满足，| =或，例如「跪趴」「双手 举起」「猫式|趴姿」「白 针织」'),
    kind: z.enum(KINDS).optional().describe('只在这个类别里找；姿势用 pose_full/pose_sexy/pose_upper/pose_pair，服装用 spring/summer/autumn/winter/sexy/lingerie/swim/party，人像用 face'),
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
      let matched = pool.filter((it) => evaluate(it, groups));
      let note = '';
      // 一次降级：只用第一个词再找一遍，避免"多写一个词就全军覆没"
      if (matched.length === 0 && groups.length > 1) {
        matched = pool.filter((it) => evaluate(it, [groups[0]]));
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
      matched.sort((a, b) => {
        const ka = (a.i ?? 0) - (b.i ?? 0);
        if (ka !== 0) return ka;
        return (order[a.v] ?? 9) - (order[b.v] ?? 9);
      });
      const shown = matched.slice(0, want);
      const lines = shown.map((it, i) => `${i + 1}. ${pickFile(it.n)}  ${describe(it)}`);
      const more = matched.length > shown.length ? `\n（共 ${matched.length} 条匹配，只列了前 ${shown.length} 条）` : '';
      return {
        content: [{
          type: 'text',
          text: `${note}找到 ${matched.length} 条，取前 ${shown.length} 条：\n${lines.join('\n')}${more}\n\n` +
            '拿其中一条的路径当 edit_image 的 source_path：\n' +
            '  姿势类（pose_*）→ workflow 用「ILL-姿势上色(Illustrious)」，denoise 保持 0.88；\n' +
            '  服装类 → workflow 用「ILL-换装(Illustrious)」；\n' +
            '  人像类（face）→ workflow 用「ILL-参考图(Illustrious)」。\n' +
            'prompt 里写清几个人、谁左谁右、发色服装；不要照抄文件名。',
        }],
      };
    } catch (error) {
      return {
        content: [{ type: 'text', text: `图库检索失败：${error?.message ?? error}` }],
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
      const key = cleanText(name, 80).replace(/\.png$/i, '');
      const items = loadItems();
      const found = items.filter((it) => it.n === key || it.n.startsWith(key + '_'));
      if (found.length === 0) {
        return { content: [{ type: 'text', text: `库里没有「${key}」。先用 refs_search 按中文描述找。` }] };
      }
      const lines = found.slice(0, 10).map((it) => {
        const pal = Array.isArray(it.pal) && it.pal.length
          ? '；主色 ' + it.pal.slice(0, 3).map((p) => `${p[2]}(${p[0]})`).join(' / ')
          : '';
        return `${pickFile(it.n)}\n   ${describe(it)}\n   ${it.sys || ''} ${it.hair || ''} ${it.sty || ''}${pal}`;
      });
      return { content: [{ type: 'text', text: lines.join('\n') }] };
    } catch (error) {
      return {
        content: [{ type: 'text', text: `查询失败：${error?.message ?? error}` }],
        isError: true,
      };
    }
  }
);

await server.connect(new StdioServerTransport());
