// DSH 工具名抽取：**唯一实现**，供
//   · `scripts/scan-dsh-tool-names.mjs`（人工/升级时对账，打印清单）
//   · `scripts/test-preset-local-tools.mjs`（登记期断言，防拼错假名）
// 共同使用。
//
// 为什么要抽成模块：这两处过去各有一份实现，而测试那份是**模糊**的
// （`\bname:\s*['"]x['"]` 全文件乱扫 + 只认少数包名前缀 + 只读包根目录的
// cordis.patch.yml）。结果 0.2.0 对账时把 10 个**真实存在**的工具名误判成
// 「假名」——`dsh-mcp-resources` 与 `dsh-experimental-tool-agent-team` 不匹配它
// 的包名白名单，`subagent_codex` 写在 `dsh-web-app/presets/*.patch.yml` 而不是
// 包根。误判方向是危险的：它会逼人把真名字从守卫名单里删掉。
//
// 抽取规则（都要求**就近锚定**，不把 `systemPrompt.section({ name: 'tool:read' })`
// 这类非工具名当工具）：
//   ① `.register(defineTool({ … name: "X" … }))` —— DSH 所有工具包的注册形状
//   ② `toolName: "X"` / `toolName: z.string().default("X")` —— 配置化工具名
//      （dsh-tool-subagent 的 subagent / subagent_fork 就是这样声明的）
//   ③ YAML patch 里的 `toolName: X` 行（任意层级 *.patch.yml，含 presets/ 子目录）
import fs from 'node:fs';
import path from 'node:path';
import { dshModulesDir } from './dsh-modules.mjs';
import { scanDshArchive } from './dsh-tool-archive.mjs';

/** 名字形态：小写字母开头，允许下划线与连字符，长度合理。 */
export const TOOL_NAME_RE = /^[a-z][a-z0-9_-]{1,40}$/;

/** DSH 自带包所在目录（`<node_modules>/@deepseek-ai`）。 */
export function dshPackagesDir() {
  return process.env.DSH_TOOL_PACKAGES || path.join(dshModulesDir(), '@deepseek-ai');
}

// 桌面版的 profile 可能只装了几个插件。显式指定位置时只读指定的安装。
function defaultSource() {
  const env = process.env;
  if (env.DSH_TOOL_PACKAGES || env.DSH_INSTALL_MODULES || env.DSH_MODULES
      || env.DSH_HOME || env.DSH_PROFILE || process.platform !== 'win32') return dshPackagesDir();
  let profile;
  try { profile = dshPackagesDir(); }
  catch (error) { if (error.code !== 'DSH_MODULES_NOT_FOUND') throw error; }
  if (profile && fs.existsSync(path.join(profile, 'dsh-tool-fs'))) return profile;
  const roots = [env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Programs'), env.ProgramFiles];
  const archives = roots.filter(Boolean).map(root => path.join(root, 'DeepSeek Harness', 'resources', 'app.asar'))
    .filter(file => fs.existsSync(file));
  if (archives.length > 1) throw new Error('检测到多个 DSH 安装，请设置 DSH_TOOL_PACKAGES 指定本次核对的目录或 app.asar');
  return archives[0] ?? profile ?? dshPackagesDir();
}

/** 用户安装的第三方插件目录（也会注册工具：plugin-guard / 超级注入器等）。 */
export function dshPluginDirs() {
  const home = process.env.DSH_HOME
    || (process.env.USERPROFILE ? path.join(process.env.USERPROFILE, '.dsh') : null);
  return [home ? path.join(home, 'plugins') : null].filter((p) => p && fs.existsSync(p));
}

function walkFiles(dir, out = [], depth = 0, maxDepth = 5) {
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    if (e.name === 'node_modules' || e.name === '.git') continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) { if (depth < maxDepth) walkFiles(full, out, depth + 1, maxDepth); }
    else out.push(full);
  }
  return out;
}

/** 从一个 JS/TS 源文件里抽取工具名。 */
function extractFromSource(text, source, add) {
  for (const m of text.matchAll(/\.register\(\s*defineTool\(\{[\s\S]{0,400}?\bname:\s*["']([^"']+)["']/g)) {
    add(m[1], source);
  }
  for (const m of text.matchAll(/\btoolName:\s*["']([^"']+)["']/g)) add(m[1], source);
  for (const m of text.matchAll(/\btoolName:\s*[^;\n]*?\.default\(\s*["']([^"']+)["']/g)) add(m[1], source);
  // 独立的一次性工具文件（defineTool 不挂在 .register( 上时的兜底）
  for (const m of text.matchAll(/defineTool\(\{[\s\S]{0,200}?\bname:\s*["']([^"']+)["']/g)) {
    add(m[1], source);
  }
}

/** 从 YAML patch 里抽取配置化的工具名。 */
function extractFromPatch(text, source, add) {
  for (const m of text.matchAll(/^\s*(?:-\s*)?toolName:\s*([^\s#]+)\s*$/gm)) {
    add(m[1].replace(/^['"]|['"]$/g, ''), source);
  }
}

/**
 * 抽取已安装 DSH（及其插件）里出现的全部工具名。
 *
 * @param options.packagesDir - @deepseek-ai 目录或桌面版 app.asar。
 * @param options.pluginDirs - 第三方插件目录列表；缺省按 {@link dshPluginDirs} 解析。
 * @returns {{ names: Map<string, Set<string>>, packages: string[], source: string, version: string }}
 *          `packages` 是实际扫过的包/插件名，便于诊断「一个都没扫到」。
 */
export function collectDshToolNames({ packagesDir, pluginDirs } = {}) {
  const names = new Map();
  const packages = [];
  const add = (name, source) => {
    if (!TOOL_NAME_RE.test(name)) return;
    if (!names.has(name)) names.set(name, new Set());
    names.get(name).add(source);
  };

  const visitFile = (name, pkg, read) => {
    if (/\.(js|mjs|cjs)$/.test(name) || name.endsWith('.d.ts')) extractFromSource(read(), pkg, add);
    else if (/\.patch\.ya?ml$/.test(name)) extractFromPatch(read(), pkg, add);
  };
  const roots = [];
  const source = packagesDir ?? defaultSource();
  let version = '';
  if (/\.asar$/i.test(source)) {
    version = scanDshArchive(source, name => packages.push(name), visitFile);
  } else if (fs.existsSync(source)) {
    const manifest = path.join(source, 'dsh-brand', 'package.json');
    if (fs.existsSync(manifest)) {
      const brand = JSON.parse(fs.readFileSync(manifest, 'utf8'));
      if (brand.name === '@deepseek-ai/dsh-brand') version = brand.version || '';
    }
    roots.push({ dir: source, filter: /^dsh-/ });
  }
  for (const dir of pluginDirs ?? dshPluginDirs()) {
    // 用户的插件目录里全是插件包（含 .bak-* 备份，也一起扫：备份里的旧名字
    // 仍然说明这个名字曾经真实存在）。
    roots.push({ dir, filter: null });
  }

  for (const { dir, filter } of roots) {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      if (filter && !filter.test(e.name)) continue;
      const pkgDir = path.join(dir, e.name);
      packages.push(e.name);
      for (const f of walkFiles(pkgDir)) {
        visitFile(f, e.name, () => fs.readFileSync(f, 'utf8'));
      }
    }
  }
  return { names, packages, source, version };
}

/** 便利包装：只要名字集合。 */
export function dshToolNameSet(options) {
  return new Set(collectDshToolNames(options).names.keys());
}

/**
 * 「危险语义」判定：与本地执行 / 文件 / 进程 / 派生 agent / 宿主运行期相关的名字。
 * 守卫**必须**覆盖它们。纯模型侧无害工具由 {@link SAFE_MODEL_TOOLS} 显式排除。
 *
 * 这是**发现用**的启发式（宁可多报，人工再判），不是安全边界本身；
 * 边界是守卫的 restrict 名单 + 执行期白名单。
 */
export const DANGER_TOOL_RE = /(pwsh|bash|shell|exec|spawn|process|terminal|pty|read|write|edit|file|fs_|glob|grep|patch|str_replace|subagent|agent_|teammate|workflow|ralph|job|skill|present|goal|plan|todo|memory|snapshot|rollback|incident|plugin|cordis|dsh_|dev_|import|install|reload|inject|stage|config|workspace|session|export|office|slash|command|schedule|voice|speech|team|mcp_resource)/;

/** 明确无害、允许出现在仿真会话 schema 里的模型侧工具。 */
export const SAFE_MODEL_TOOLS = new Set(['ask_user_question', 'todo_write']);

// 2026-12-16 从桌面包各自的 lib/index.js 中核对 defineTool 的登记点。
// 与运行期守卫分开维护，避免守卫改错名字后对账也跟着通过。
export const DESKTOP_TOOL_SOURCES = {
  'dsh-tool-fs': ['apply_patch'],
  'dsh-tool-cordis': ['cordis_inspect'],
  'dsh-tool-exec-host': ['list_host'],
  'dsh-experimental-tool-worktree': ['enter_worktree', 'exit_worktree'],
  'dsh-terminal-panel': ['user_terminal_list', 'user_terminal_read'],
  'dsh-tool-schedule': ['schedule_view', 'schedule_edit'],
  'dsh-tool-session-control': ['session_send_message'],
  'dsh-timeline': ['timeline_tree', 'timeline_tasks', 'timeline_pull', 'timeline_read', 'timeline_reply'],
  'dsh-tool-document': ['document_render', 'document_convert', 'document_recalculate'],
  'dsh-tool-web': ['web_search', 'web_fetch'],
};

// 仅用于已核验的包版本。保留所有历史条目的注册与执行策略测试。
const legacyNames = new Set([
  // 0.1.7 的 cordis、plugin-guard 及旧 Windows 实测，见 lean7 中的来源记录。
  'win_bash', 'cordis_inspect_list', 'cordis_inspect_query', 'dsh_snapshot', 'dsh_rollback', 'incident_resolved',
  // docs/archive/DSH_020_ADAPTATION.md、DSH_021_ADAPTATION.md。
  'spawn_teammate', 'schedule_update', 'schedule_delete', 'working_directory', 'create_worktree',
]);

export function compareDshToolNames({ names, version }, guard) {
  const guarded = new Set(guard.RESTRICTED_TOOL_NAMES);
  const optional = new Set(guard.OPTIONAL_BUNDLE_TOOL_NAMES);
  // 0.3.0-rc.2 之后工具包继续沿用同一套兼容登记。按完整 rc 系列识别，
  // 避免升级到 rc.3/rc.4 后把历史兼容名误报成守卫中的假名。
  const desktop = version === '0.3.0-rc.2' || /^0\.3\.0-rc\.[4-9]\d*$/.test(version);
  const desktopNames = new Set(Object.values(DESKTOP_TOOL_SOURCES).flat());
  const oldRelease = version === '0.2.0-rc.2' || version === '0.2.1-rc.2';
  const compatibility = [];
  const unverified = [];
  for (const name of guarded) {
    if (names.has(name) || name.startsWith('dev_') || optional.has(name)) continue;
    if ((desktop && legacyNames.has(name)) || (oldRelease && desktopNames.has(name))) {
      compatibility.push(name);
    } else {
      unverified.push(name);
    }
  }
  const wrongSources = [];
  if (desktop) {
    for (const [pkg, tools] of Object.entries(DESKTOP_TOOL_SOURCES)) {
      for (const name of tools) {
        if (!names.get(name)?.has(pkg)) wrongSources.push(name + ' ← ' + pkg);
      }
    }
  }
  const missing = [...names.keys()].filter(name => !guarded.has(name) && !SAFE_MODEL_TOOLS.has(name)
    && (DANGER_TOOL_RE.test(name) || desktopNames.has(name) || legacyNames.has(name))).sort();
  return { compatibility, unverified, wrongSources, missing };
}
