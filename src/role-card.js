import { isCjkLikeChar as isRoleCjkLikeChar } from './group-send-policy.js';

// 人格卡（roles/<名称>.md）的解析与「按仿真模式取用」。
//
// 为什么要分模式：
//   一代仿真（reserved）用空格分条、用 [SILENT] 表示沉默；
//   二代仿真（reserved2）必须用工具发言（qq_send_message 的数组分条），没有 [SILENT]。
//   同一张人格卡被两种模式共用时，一代专属指令会与二代工具协议冲突。
// 以前靠 currentRoleHintV2() 对正文做「逐行猜测 + 正则过滤」，既容易误伤又说不清边界。
//
// 现在改为显式标记：在标题里写模式，桥接只取当前模式适用的小节。
//   ## 表情包体系 〔二代〕      → 只在 reserved2 注入
//   ## 分条方式 〔一代〕        → 只在 reserved/chat 注入
//   ## 你是谁                   → 两种模式都注入
// 标记会在注入前从标题里去掉，模型看到的始终是干净的小节标题。
export const ROLE_INJECT_MODES = ['v1', 'v2'];

// 模式标记：`〔二代〕` / `[v2]` / `（reserved2）` 等写法都认。
const MODE_TAGS = [
  { mode: 'v2', re: /[\[〔（(]\s*(?:二代|2\s*代|v2|reserved2)\s*[\]〕）)]/gi },
  { mode: 'v1', re: /[\[〔（(]\s*(?:一代|1\s*代|v1|reserved)\s*[\]〕）)]/gi },
];

function detectMode(heading) {
  for (const tag of MODE_TAGS) {
    tag.re.lastIndex = 0;
    if (tag.re.test(heading)) return tag.mode;
  }
  return 'all';
}

function stripModeTags(heading) {
  let out = String(heading);
  for (const tag of MODE_TAGS) {
    tag.re.lastIndex = 0;
    out = out.replace(tag.re, '');
  }
  return out.replace(/[ \t]+$/, '').replace(/[ \t]{2,}/g, ' ').trim();
}

/**
 * 按标题把人格卡拆成小节。
 * @returns {{mode: 'all'|'v1'|'v2', heading: string|null, lines: string[]}[]}
 */
export function parseRoleSections(text) {
  const sections = [];
  let current = null;
  for (const line of String(text ?? '').split('\n')) {
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (!heading) {
      if (!current) {
        current = { mode: 'all', heading: null, lines: [] };
        sections.push(current);
      }
      current.lines.push(line);
      continue;
    }
    const title = stripModeTags(heading[2]);
    current = { mode: detectMode(heading[2]), heading: title, lines: [`${heading[1]} ${title}`] };
    sections.push(current);
  }
  return sections;
}

/**
 * 取出某次仿真真正要注入的人格文本（已去掉模式标记）。
 * @param {'v1'|'v2'} mode
 */
export function selectRoleText(text, mode) {
  const want = mode === 'v1' ? 'v1' : 'v2';
  return parseRoleSections(text)
    .filter((section) => section.mode === 'all' || section.mode === want)
    .map((section) => section.lines.join('\n'))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * 报告每个小节在当前模式下是否会被注入，供控制台预览。
 * @param {'v1'|'v2'} mode
 */
export function roleSectionReport(text, mode) {
  const want = mode === 'v1' ? 'v1' : 'v2';
  return parseRoleSections(text).map((section) => ({
    heading: section.heading ?? '(开头部分)',
    mode: section.mode,
    injected: section.mode === 'all' || section.mode === want,
    chars: section.lines.join('\n').trim().length,
  }));
}

/** 统计各模式的字符数，用于控制台提示「去掉另一模式的专属小节后还剩多少」。 */
export function roleCharStats(text) {
  const source = String(text ?? '');
  const sections = parseRoleSections(source);
  const sum = (list) => list.reduce((total, section) => total + section.lines.join('\n').trim().length, 0);
  return {
    total: source.length,
    common: sum(sections.filter((section) => section.mode === 'all')),
    v1Only: sum(sections.filter((section) => section.mode === 'v1')),
    v2Only: sum(sections.filter((section) => section.mode === 'v2')),
    v1: selectRoleText(source, 'v1').length,
    v2: selectRoleText(source, 'v2').length,
  };
}

// 一代仿真遗留指令：未加模式标记时，这些行在二代下会被兜底过滤。
// 正确做法是给所在小节加上 〔一代〕 标记。
export const GEN1_ROLE_LINE_RE = /\[SILENT\]|空格分隔|按空格|用空格|空格分句|空格代表|自动转发|回复会自动|输出\s*\[SILENT\]/i;

// ── 精简逻辑（从 bridge.js 抽出，供两种仿真模式共用）────────────────────────
// 一代/二代切换时，桥接原来在 currentRoleHintV2 里自己逐行过滤一代指令、改写示例空格；
// 这段逻辑挪到本模块，保证「按模式选小节 → 过滤一代指令 → 分场景去重 → 按预算精简」只有一份实现。

const ROLE_IDENTITY_HEADING_RE = /你是谁|身份|人设|角色设定|角色定位|名字|设定/;
const ROLE_BOUNDARY_LINE_RE = /边界|底线|硬约束|禁止|不要|不能|不可以|绝不|不许|不得|尺度|原则|限制|分寸/;

/** 只用于二代角色卡「回复示例」节：把示例里用于分条的中文空格改写成中文逗号。 */
export function convertRoleExampleSpacesToComma(line) {
  const chars = Array.from(String(line ?? ''));
  const NO_REPLACE = new Set(['/', '\\', '(', ')', '[', ']', '{', '}', '"', "'", '<', '>', '|', '&', '=', ':', ';', ',', '.', '。', '，', '、', '-', '*', '•', '·', '>', '#']);
  let out = '';
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    if (ch === ' ' || ch === '\t') {
      const prev = chars[i - 1];
      const next = chars[i + 1];
      const prevCjk = !!prev && isRoleCjkLikeChar(prev);
      const nextCjk = !!next && isRoleCjkLikeChar(next);
      const prevBlocked = !!prev && NO_REPLACE.has(prev);
      const nextBlocked = !!next && NO_REPLACE.has(next);
      if ((prevCjk || nextCjk) && !prevBlocked && !nextBlocked) {
        out += '，';
        continue;
      }
    }
    out += ch;
  }
  return out;
}

/** 二代兜底：过滤未标记的一代专用指令行；回复示例节保留示例但把空格分条改写成逗号。 */
export function filterGen1RoleText(text) {
  const lines = String(text ?? '').split('\n');
  const kept = [];
  let inExampleSection = false;
  for (const line of lines) {
    if (/^##\s*.*回复示例/.test(line)) {
      inExampleSection = true;
      kept.push(line.replace(/（空格代表前后分两条消息回答）/, '（示例中已用逗号表示停顿；想分多条请用数组）'));
      continue;
    }
    if (inExampleSection && /^##\s/.test(line)) inExampleSection = false;
    if (inExampleSection) {
      kept.push(convertRoleExampleSpacesToComma(line));
    } else if (!GEN1_ROLE_LINE_RE.test(line)) {
      kept.push(line);
    }
  }
  return kept.join('\n');
}

/** 分场景去重：每个标题小节（一个场景）内部重复行只留第一次，跨小节重复保留。 */
export function dedupeRoleLines(text) {
  const out = [];
  let seen = new Set();
  for (const line of String(text ?? '').split('\n')) {
    if (/^#{1,6}\s/.test(line)) {
      seen = new Set();
      out.push(line);
      continue;
    }
    const key = line.trim();
    if (!key) { out.push(line); continue; }
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(line);
  }
  return out.join('\n');
}

function splitRoleBlocks(text) {
  const blocks = [];
  let cur = { heading: '', lines: [] };
  for (const line of String(text ?? '').split('\n')) {
    if (/^#{1,6}\s/.test(line)) {
      if (cur.heading || cur.lines.length) blocks.push(cur);
      cur = { heading: line, lines: [] };
    } else {
      cur.lines.push(line);
    }
  }
  if (cur.heading || cur.lines.length) blocks.push(cur);
  return blocks;
}

/**
 * 按上限精简角色文本：
 *   · 没超上限的短卡原样返回（身份与边界一个字都不动）；
 *   · 超上限时优先整节保住身份节与边界节/边界行，单个关键节超预算时按剩余预算截断；
 *   · 其余节只在关键节分配完预算后按原顺序填充，输出保持原文顺序，不截断非关键节。
 */
export function trimRoleCardText(text, maxChars) {
  const source = String(text ?? '');
  const max = Number(maxChars);
  if (!Number.isFinite(max) || max <= 0 || source.length <= max) return source;
  const blocks = splitRoleBlocks(source);
  const blockText = (b) => [b.heading, ...b.lines].filter((l) => l !== '').join('\n');
  const ranked = blocks.map((b, index) => {
    const body = [b.heading, ...b.lines].join('\n');
    const identity = ROLE_IDENTITY_HEADING_RE.test(b.heading);
    const boundary = ROLE_BOUNDARY_LINE_RE.test(b.heading) || b.lines.some((l) => ROLE_BOUNDARY_LINE_RE.test(l));
    return { b, index, body, priority: identity ? 3 : boundary ? 2 : 1 };
  });
  const order = [...ranked].sort((a, b) => b.priority - a.priority || a.index - b.index);
  const chosen = new Map();
  let used = 0;
  const take = (item, text) => {
    const len = text.length + (chosen.size ? 1 : 0);
    if (used + len > max) return false;
    chosen.set(item.index, text);
    used += len;
    return true;
  };
  // 注入上限以 UTF-16 长度计，截断不能拆开代理对。短节先取，剩余预算平分给长节。
  const clip = (text, room) => text.slice(0, room).replace(/[\uD800-\uDBFF]$/, '').trimEnd();
  const essential = order.filter(item => item.priority > 1)
    .sort((a, b) => a.body.length - b.body.length);
  for (const [index, item] of essential.entries()) {
    const left = essential.length - index;
    const room = Math.floor((max - used - left + (chosen.size ? 0 : 1)) / left);
    if (room < 1) break;
    const text = clip(blockText(item.b), room);
    if (text) take(item, text);
  }
  for (const item of order) {
    if (item.priority === 1) take(item, blockText(item.b));
  }
  if (!chosen.size) return clip(source, max);
  return ranked
    .filter((item) => chosen.has(item.index))
    .map((item) => chosen.get(item.index))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * 桥接注入角色卡的统一入口：按模式选小节 → （二代）过滤一代指令 → 分场景去重 → 按上限精简。
 * @param {'v1'|'v2'} mode
 * @param {number} [maxChars] 不传/非正数表示不截断
 */
export function buildRoleHintText(text, mode, maxChars = Infinity) {
  let out = selectRoleText(text, mode);
  if (!out) return '';
  if (mode !== 'v1') out = filterGen1RoleText(out);
  out = dedupeRoleLines(out).replace(/\n{3,}/g, '\n\n').trim();
  return trimRoleCardText(out, maxChars);
}
