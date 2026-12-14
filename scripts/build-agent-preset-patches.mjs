#!/usr/bin/env node
// build-agent-preset-patches.mjs — 把 dsh/agent-presets/<preset>/ 的 preset 源文件
// 渲染成 DSH 0.1.7 的 bundle patch 文件（plugins/qq-agent-presets/presets/<preset>.patch.yml）。
//
// 背景（为什么需要「生成」这一步）：
//   0.1.5：preset = ~/.dsh/.agent-presets/<preset>/{preset.yml,agent.cordis.yml} 目录，DSH 扫目录。
//   0.1.7：注册表既不扫目录也不接受 preset 路径，preset 变成一条普通 loader 行
//          （@deepseek-ai/dsh-agent-preset），它的 config.plugins 必须是**内联的行列表**，
//          只能由 bundle 的 patch 文件插入。于是同一份行列表必然存在两种表示：
//            源（人写/控制台改）：dsh/agent-presets/<preset>/{preset.yml,agent.cordis.yml}
//            装（DSH 读）：      plugins/qq-agent-presets/presets/<preset>.patch.yml
//          本脚本是两者之间**唯一**的转换器：源是唯一权威，产物是纯生成物（文件头写明「请勿手工编辑」）。
//          setup-dsh.mjs 在安装时会重新生成；test-agent-preset-patches.mjs 用 --check 钉住不漂移。
//
// 用法：
//   node scripts/build-agent-preset-patches.mjs           # 生成/刷新 patch 文件
//   node scripts/build-agent-preset-patches.mjs --check    # 只校验产物与源一致（不一致 exit 1）
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, '..');

/** 由桥接托管的两个 preset（顺序即 patch 层顺序）。 */
export const PRESETS = ['qq-chat-v2', 'qq-chat-v2-owner'];

/** preset 行 id：与 config.id（桥接解析的 preset 名）区分开，方便在 profile patch 里按行定位。 */
export function presetRowId(name) {
  return `preset-${name}`;
}

/**
 * 守卫行的引用方式：从 profile 目录可解析的裸说明符。
 *
 * 子行 name 按声明它的 loader 上下文解析（profile 目录），不是按 patch 文件或 preset 目录；
 * bundle patch 的「相对路径锚定」只作用于 insert 行自身（见 dsh-app-boot 的
 * anchorInsertedPluginNames），走不进 preset 行的 config.plugins。因此这里用
 * `<bundle 包名>/<子路径>`：profile package.json 以 link: 依赖声明该包，
 * node_modules junction 由 setup-dsh.mjs 或 dev_heal_links 维护。
 */
export const GUARD_SPECIFIER = 'qq-agent-presets/qq-tool-restrict.mjs';

/** 源里允许出现的相对行名 → 新机制下的等价引用。其它相对名一律报错（避免静默装不上）。 */
// 2026-11-10 清理：本表只保留**当前在用的两份实现**。lean / lean2 / lean3 / lean4 / minimal
// 五个历史副本连同登记项一并删除——留着它们只会让 preset 不小心指回带缺陷的旧规则
// （lean2 在 MCP 未就绪时会把工具面摘成 0；lean4 的注册期保留名单与执行期白名单不一致）。
// 换实现的唯一手法：新文件名 + 本表登记 + ALLOWED_GUARD_SPECIFIERS 登记（绕开 ESM URL 缓存）。
const RELATIVE_ROW_REWRITES = new Map([
  // 兼容转发壳：test-agent-preset-patches.mjs 等旧引用仍按这个名字 import，内部转发到 fullpower。
  ['./qq-tool-restrict.mjs', GUARD_SPECIFIER],
  // 完全体：只给主人私聊（qq-chat-v2-owner）。DSH 的 ESM 缓存按 URL 命中，
  // 所以实现必须独占文件名，否则热重载仍执行旧代码。
  ['./qq-tool-restrict-fullpower.mjs', 'qq-agent-presets/qq-tool-restrict-fullpower.mjs'],
  // 精干版：群聊（qq-chat-v2）与一代（qq-chat）共用这一份。
  // 2026-11-10：① mcp__snowluma-host__ 进保留前缀（否则 snowluma_status 在群里报 unknown tool）；
  // ② isKept() 纳入 SAFE_EXACT（注册期保留 ⊆ 执行期允许，避免「guard 允许、schema 里没有」）。
  // 2026-12-07：SAFE_EXACT 里那批死名（mnemon_* / search_meme_wiki / platform_search / research
  // 等）已整批清掉，isKept 的这层兜底继续留着，防止以后再加名字时两边又不一致。
  ['./qq-tool-restrict-lean5.mjs', 'qq-agent-presets/qq-tool-restrict-lean5.mjs'],
  // 2026-11-15：画图改成自己拼节点图，群聊要能调 mcp__comfy__ 的 comfy_draw / comfy_graph。
  // lean5 / lean6 留在清单里（老 preset / 测试仍按旧名引用），群聊 preset 已指向 lean7。
  // 2026-12-12：给群聊加云端出图时发现 DSH 进程缓存旧 URL，改 lean6 文件不生效，
  // 于是按「新文件名」换实现到 lean7（lean6 保留为对照副本，不再被加载）。
  ['./qq-tool-restrict-lean6.mjs', 'qq-agent-presets/qq-tool-restrict-lean6.mjs'],
  ['./qq-tool-restrict-lean7.mjs', 'qq-agent-presets/qq-tool-restrict-lean7.mjs'],
]);

/** 守卫行允许指向的实现（构建期断言，防止改成未登记的实现或写错名后边界静默消失）。 */
const ALLOWED_GUARD_SPECIFIERS = new Set([
  'qq-agent-presets/qq-tool-restrict.mjs',
  'qq-agent-presets/qq-tool-restrict-fullpower.mjs',
  'qq-agent-presets/qq-tool-restrict-lean5.mjs',
  'qq-agent-presets/qq-tool-restrict-lean6.mjs',
  'qq-agent-presets/qq-tool-restrict-lean7.mjs',
]);

export const BUNDLE_DIR = path.join(REPO_ROOT, 'plugins', 'qq-agent-presets');
export function patchFileFor(name) {
  return path.join(BUNDLE_DIR, 'presets', `${name}.patch.yml`);
}
function sourceDirFor(name) {
  return path.join(REPO_ROOT, 'dsh', 'agent-presets', name);
}

function readYaml(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    throw new Error(`读取失败 ${file}：${error?.message ?? error}`);
  }
  try {
    return yaml.load(text);
  } catch (error) {
    throw new Error(`${file} 不是合法 YAML：${error?.message ?? error}`);
  }
}

/**
 * 校验并改写行列表：只允许已知的相对行名（守卫），其余相对名视为错误。
 * @param {unknown} rows agent.cordis.yml 解析出的行列表
 * @param {string} preset preset 名（诊断用）
 * @returns {object[]} 可写进 patch 的行列表（深拷贝后的新对象）
 */
function normalizeRows(rows, preset) {
  if (!Array.isArray(rows) || rows.length === 0) {
    throw new Error(`${preset}: agent.cordis.yml 必须是「非空的插件行列表」（顶层数组）`);
  }
  const seen = new Set();
  const walk = (list, at) => list.map((row, index) => {
    const label = `${preset}: ${at} 第 ${index + 1} 行`;
    if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error(`${label} 不是插件行（应为带 name 的映射）`);
    if (typeof row.name !== 'string' || row.name === '') throw new Error(`${label} 缺少 name`);
    if (typeof row.id !== 'string' || row.id === '') throw new Error(`${label} 缺少 id`);
    if (seen.has(row.id)) throw new Error(`${preset}: 行 id 重复：${row.id}`);
    seen.add(row.id);
    const next = { ...row };
    if (next.name.startsWith('.') || path.isAbsolute(next.name)) {
      const rewrite = RELATIVE_ROW_REWRITES.get(next.name);
      if (rewrite === undefined) {
        throw new Error(`${label}: 相对/绝对插件名 ${JSON.stringify(next.name)} 在 0.1.7 下会按 profile 目录解析，`
          + '必须改写为「bundle 包名/子路径」或去掉；请在 build-agent-preset-patches.mjs 里显式登记改写规则');
      }
      next.name = rewrite;
    }
    if (row.group === true) {
      if (!Array.isArray(row.config)) throw new Error(`${label} 是 group 行但 config 不是行列表`);
      next.config = walk(row.config, `${at}/${row.id}`);
    }
    return next;
  });
  const normalized = walk(rows, 'plugins');
  // 2026-11-14 事故加固：QQ 预设的 MCP 段曾被整段削掉（只剩注释+空行），
  // 而构建照旧成功，直接把「没有 qq_* 工具」的 patch 装给 DSH，她在群/私聊一起哑。
  // 这四行是 QQ 侧的命门（发送/已读/唤醒条件/搜图全在 snowluma 下），缺一个就不许出产物。
  // 2026-12-07：'mcp-snowluma-host' 从必选清单移除 —— 它只为 snowluma_status 一个工具单开进程，
  // 探活已由 qq_status / qq_selfcheck 覆盖；文件（src/mcp-host-server.js）保留，脚本可单独起。
  for (const required of ['persona', 'qq-tool-restrict', 'mcp-snowluma', 'mcp-web-search-safe', 'mcp-refs']) {
    if (!seen.has(required)) throw new Error(`${preset}: 行列表缺少 ${required} 行（安全/人格边界不允许缺失）`);
  }
  const guardRow = normalized.find((row) => row && row.id === 'qq-tool-restrict');
  const guardName = guardRow && typeof guardRow.name === 'string' ? guardRow.name : '';
  if (!ALLOWED_GUARD_SPECIFIERS.has(guardName)) {
    throw new Error(`${preset}: qq-tool-restrict 指向 ${JSON.stringify(guardName)}，不在允许的守卫实现清单内`
      + '（改错文件名会让执行期白名单静默失效）。请先登记到 ALLOWED_GUARD_SPECIFIERS。');
  }
  return normalized;
}

/** 渲染一个 preset 的 patch 文件内容。 */
export function renderPatch(name) {
  const dir = sourceDirFor(name);
  const meta = readYaml(path.join(dir, 'preset.yml'));
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) throw new Error(`${name}: preset.yml 必须是映射`);
  for (const field of ['name', 'description', 'order']) {
    if (meta[field] === undefined) throw new Error(`${name}: preset.yml 缺少 ${field}`);
  }
  const plugins = normalizeRows(readYaml(path.join(dir, 'agent.cordis.yml')), name);
  const row = {
    id: presetRowId(name),
    name: '@deepseek-ai/dsh-agent-preset',
    config: {
      id: name,
      name: meta.name,
      description: meta.description,
      order: meta.order,
      plugins,
    },
  };
  const header = [
    `# 本文件由 scripts/build-agent-preset-patches.mjs 生成，请勿手工编辑。`,
    `# 源：dsh/agent-presets/${name}/preset.yml + agent.cordis.yml（人格正文与工具面都在那里改）。`,
    `# 作用：把 ${name} 作为一条 @deepseek-ai/dsh-agent-preset 行插入 profile（DSH 0.1.7+ 的 preset 机制）。`,
    `# 守卫行 qq-tool-restrict 用裸说明符 ${GUARD_SPECIFIER}：子行 name 按 profile 目录解析，`,
    `# 该包以 link: 依赖注册在 profile package.json（node_modules junction 由 setup-dsh.mjs 维护）。`,
    '',
  ].join('\n');
  // lineWidth: -1 —— 长行不折行，产物与源逐字对应，diff 只反映真实改动。
  return `${header}${yaml.dump([{ insert: [row] }], { lineWidth: -1, noRefs: true })}`;
}

/** 生成（或校验）全部 patch 文件。@returns {{file:string,changed:boolean}[]} */
export function buildPatches({ check = false, log = () => {} } = {}) {
  const results = [];
  for (const name of PRESETS) {
    const file = patchFileFor(name);
    const content = renderPatch(name);
    const current = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
    // Git may check text files out as CRLF on Windows; line endings are not
    // preset drift. YAML string escapes remain intact in this comparison.
    const changed = current?.replace(/\r\n/g, '\n') !== content;
    if (changed && !check) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content, 'utf8');
    }
    log(`${changed ? (check ? '✗ 需重新生成' : '✓ 已生成') : '· 已是最新'} ${path.relative(REPO_ROOT, file)}`);
    results.push({ file, changed });
  }
  return results;
}

/**
 * 让 bundle 的 package.json 里 dsh.bundle.patch 与 PRESETS 保持一致。
 * 【2026-12-06 加】删预设时只删了 patch 文件、漏改这里：DSH 校验安装包时去读那行已不存在的
 * overlay（presets/qq-chat.patch.yml）→ ENOENT → 整个 qq-agent-presets bundle 被判定不可信、
 * 启动时被拒，于是 qq-chat-v2 与 owner 两份预设对 QQ 侧一起消失（桥接日志表现为「不在 DSH 可用清单」）。
 * 以后加/删预设只改 PRESETS，manifest 由这里自动对齐。
 */
export function syncBundleManifest({ check = false, log = () => {} } = {}) {
  const file = path.join(BUNDLE_DIR, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(file, 'utf8'));
  const want = PRESETS.map((n) => `./presets/${n}.patch.yml`);
  const cur = pkg?.dsh?.bundle?.patch ?? [];
  const same = cur.length === want.length && cur.every((v, i) => v === want[i]);
  if (same) { log('· bundle manifest 已是最新'); return { file, changed: false }; }
  if (check) { log('✗ bundle manifest 需同步'); return { file, changed: true }; }
  pkg.dsh = pkg.dsh || {};
  pkg.dsh.bundle = pkg.dsh.bundle || {};
  pkg.dsh.bundle.patch = want;
  fs.writeFileSync(file, JSON.stringify(pkg, null, 2) + '\n', 'utf8');
  log('✓ bundle manifest 已同步');
  return { file, changed: true };
}

/** 删掉 presets/ 下不属于 PRESETS 的残留 patch（同样的漏改会让 DSH 读到多余 overlay）。 */
export function pruneStalePatches({ check = false, log = () => {} } = {}) {
  const dir = path.join(BUNDLE_DIR, 'presets');
  if (!fs.existsSync(dir)) return [];
  const keep = new Set(PRESETS.map((n) => `${n}.patch.yml`));
  const stale = fs.readdirSync(dir).filter((f) => f.endsWith('.patch.yml') && !keep.has(f));
  for (const f of stale) {
    if (check) log(`✗ 残留 patch 需删除 ${f}`);
    else { fs.rmSync(path.join(dir, f), { force: true }); log(`✓ 已删除残留 patch ${f}`); }
  }
  return stale;
}

// 直接执行时：默认生成，--check 只校验。
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const check = process.argv.includes('--check');
  const results = buildPatches({ check, log: (line) => console.log(`[preset-patches] ${line}`) });
  results.push(syncBundleManifest({ check, log: (line) => console.log(`[preset-patches] ${line}`) }));
  for (const f of pruneStalePatches({ check, log: (line) => console.log(`[preset-patches] ${line}`) })) {
    results.push({ file: f, changed: true });
  }
  const stale = results.filter((r) => r.changed);
  if (check && stale.length > 0) {
    console.error(`[preset-patches] ERROR: ${stale.length} 个 patch 文件与源不一致；请运行 node scripts/build-agent-preset-patches.mjs`);
    process.exit(1);
  }
  console.log('[preset-patches] Done');
}
