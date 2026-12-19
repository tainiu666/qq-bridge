// ── 人格文件 / 仿真预设读写 helper（从 bridge.js 抽出） ───────────────────────
// 路径与运行期状态通过 createRoleStore(...) 注入：
//   · root / stateDir：不绑定本模块的 import.meta.url，测试临时目录可直接替换；
//   · resolveInstalledPreset / synchronizePreset / renderPatch / extractPresetPrefix：沿用 bridge 已有依赖；
//   · getMaxInjectChars：人格注入上限运行期可变（loadConfig / 控制台 /api/roles/limit），
//     每次调用实时读取，保持「下一条消息生效」的原行为。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { atomicWriteText } from './config-store.js';
import { GEN1_ROLE_LINE_RE, parseRoleSections, roleCharStats } from './role-card.js';

export const ROLE_NAME_MAX = 40;
export const ROLE_CONTENT_MAX_BYTES = 64 * 1024;
// 注入上限：**按模式筛完小节之后**再截断，避免另一模式的专属内容白白占掉预算。
// 默认 8000（2026-10 起：小鲸鱼卡补了形象/圈层/白饭-token/开发事件梗，6000 会把
// 末尾「你的样子」整段截掉——截断点落在卡尾而不是卡中，比调大预算更危险），
// 仍是每条约 6~8k token 的成本护栏；可用 config.json 的 role.maxInjectChars 调整
// （1000~20000）；启动时由 applyRoleInjectLimit() 写入。
export const ROLE_INJECT_MAX_CHARS_DEFAULT = 8000;
// Windows 保留设备名：roles/CON.md 这类路径会被系统当成设备而不是文件，
// 写入会失败甚至挂起，因此在人格名层面直接拒绝。
const ROLE_RESERVED_NAMES = new Set(['README']);
const WINDOWS_RESERVED_NAMES = new Set([
  'CON', 'PRN', 'AUX', 'NUL',
  ...Array.from({ length: 9 }, (_, i) => `COM${i + 1}`),
  ...Array.from({ length: 9 }, (_, i) => `LPT${i + 1}`),
]);

// ── 二代仿真预设提示词（「仿真」层）────────────────────────────────────────
// 与「人格」层的边界：
//   仿真提示词 = 预设内置，规定 AI 怎么调工具、怎么参与群聊（行为与协议）
//   人格提示词 = roles/<名称>.md，规定 AI 是谁、什么性格（人设与语气）
// 仿真层改完需要重启 DSH 才生效（preset 由 DSH 在会话创建时装配）；
// 人格层由桥接每条消息注入，保存即生效。
// v1 预设（qq-chat）已于 2026-12-06 删除，旧调用一律落到 v2，避免解析到不存在的名字。
export const PRESET_NAMES = { v1: 'qq-chat-v2', v2: 'qq-chat-v2', ownerV2: 'qq-chat-v2-owner' };
// 会话策略版本标记：改了预设权限边界就改这里，让已建的旧会话全部按新策略重建（2026-11-09 群聊收回完全体）。
export const PRESET_POLICY_REV = 'split-owner-20261109';
const PRESET_BACKUP_KEEP = 10;

export function applyRoleInjectLimit(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return ROLE_INJECT_MAX_CHARS_DEFAULT;
  return Math.min(20000, Math.max(1000, Math.round(n)));
}

export function sanitizeRoleName(name) {
  return String(name ?? '').replace(/[^\w\u4e00-\u9fff-]/g, '');
}

export function firstMeaningfulLine(content) {
  for (const line of String(content ?? '').split('\n')) {
    const t = line.replace(/^#+\s*/, '').replace(/^[-*]\s*/, '').trim();
    if (t) return t.slice(0, 80);
  }
  return '';
}

export function validateRoleName(raw) {
  const name = sanitizeRoleName(raw);
  if (!name) throw new Error('人格名不能为空（仅限中文 / 字母 / 数字 / 横线）');
  if (name.length > ROLE_NAME_MAX) throw new Error(`人格名过长（最多 ${ROLE_NAME_MAX} 字）`);
  if (ROLE_RESERVED_NAMES.has(name)) throw new Error(`「${name}」是保留名称`);
  if (WINDOWS_RESERVED_NAMES.has(name.toUpperCase())) throw new Error(`「${name}」是系统保留名称（Windows 设备名），请换一个`);
  return name;
}

export function validateRoleContent(raw) {
  const content = String(raw ?? '').replace(/\r\n/g, '\n').trim();
  if (!content) throw new Error('人格内容不能为空');
  const bytes = Buffer.byteLength(content, 'utf8');
  if (bytes > ROLE_CONTENT_MAX_BYTES) {
    throw new Error(`人格内容过长（${(bytes / 1024).toFixed(1)} KB，上限 ${ROLE_CONTENT_MAX_BYTES / 1024} KB）`);
  }
  return content;
}

/**
 * 控制台的 preset 参数校验：只接受本项目这两个预置名（缺省 = 二代）。
 *
 * 为什么必须在拼路径**之前**校验：main() 里的 resolvePresetName() 在「DSH preset 清单为空」
 * （DSH 还没连上 / 正在启动）时会把调用方给的字符串**原样返回**。那四个 preset 控制台路由
 * 都拿它去 path.join(ROOT, 'dsh', 'agent-presets', name, 'agent.cordis.yml')，
 * 于是 `preset=..\..\..\x` 会读写/备份 <x>/agent.cordis.yml，越出仓库。
 * 返回 null 由调用方回 400。
 */
export function knownPresetName(raw) {
  const name = String(raw ?? '').trim();
  if (!name) return PRESET_NAMES.v2;
  return Object.values(PRESET_NAMES).includes(name) ? name : null;
}

function dshHomeDir() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
}

export function createRoleStore({
  root,
  stateDir,
  resolveInstalledPreset,
  synchronizePreset,
  renderPatch,
  extractPresetPrefix,
  writeText = atomicWriteText,
  getMaxInjectChars = () => ROLE_INJECT_MAX_CHARS_DEFAULT,
} = {}) {
  const ROLES_DIR = path.join(root, 'roles');
  const PRESET_BACKUP_DIR = path.join(stateDir, 'preset-backups');

  function listRoles() {
    try {
      return fs.readdirSync(path.join(root, 'roles'))
        .filter((f) => f.endsWith('.md') && f !== 'README.md')
        .map((f) => f.slice(0, -3))
        .sort((a, b) => a.localeCompare(b, 'zh-CN'));
    } catch {
      return [];
    }
  }

  function roleFilePath(name) {
    return path.join(ROLES_DIR, name + '.md');
  }

  function roleWarnings(content, mode = 'v2') {
    const text = String(content ?? '');
    const warnings = [];
    const maxChars = getMaxInjectChars();
    const stats = roleCharStats(text);
    const injected = mode === 'v1' ? stats.v1 : stats.v2;
    if (injected > maxChars) {
      warnings.push(`超出注入上限：当前模式实际注入 ${injected} 字符，只有前 ${maxChars} 字符会进入提示词（可在配置里调 role.maxInjectChars）`);
    }
    // 只在「没有用模式标记分开」的小节上提示兜底过滤，避免对已正确标记的卡片误报。
    // 2026-10-29 修：原来把整段 untagged 拼成大串再匹配，正则里的空白类会跨行吃掉换行，
    // 于是只要上一行以汉字结尾、下一行以汉字开头就误报「回复示例里有中文空格」。
    // 现在逐行检查，并且只在标题带「回复示例」的小节正文内看行内空白。
    const untaggedSections = parseRoleSections(text).filter((section) => section.mode === 'all');
    const untaggedLines = untaggedSections.flatMap((section) => section.lines);
    if (untaggedLines.some((line) => GEN1_ROLE_LINE_RE.test(line))) {
      warnings.push('未标记的小节里含一代仿真专用指令（[SILENT] / 空格分句 / 自动转发…），二代下这些行会被兜底过滤——建议把它们移到带 〔一代〕 标记的小节里');
    }
    const exampleLines = untaggedSections
      .filter((section) => /回复示例/.test(String(section.heading ?? '')))
      .flatMap((section) => section.lines.slice(1));
    if (exampleLines.some((line) => /[\u4e00-\u9fff][ \t\u3000]+[\u4e00-\u9fff]/.test(line))) {
      warnings.push('“回复示例”节里的中文空格会被自动改写成逗号（二代不用空格分条），建议直接写逗号，或把该节标记为 〔一代〕');
    }
    return warnings;
  }

  function roleSummaries() {
    const maxChars = getMaxInjectChars();
    return listRoles().map((name) => {
      const file = roleFilePath(name);
      try {
        const stat = fs.statSync(file);
        const content = fs.readFileSync(file, 'utf8');
        const stats = roleCharStats(content);
        return {
          name,
          bytes: stat.size,
          chars: content.length,
          lines: content.split('\n').length,
          mtime: stat.mtimeMs,
          excerpt: firstMeaningfulLine(content),
          // 两种模式各自实际会注入多少（已按 〔一代〕/〔二代〕 标记筛过）
          injectedV1: Math.min(stats.v1, maxChars),
          injectedV2: Math.min(stats.v2, maxChars),
          charsV1: stats.v1,
          charsV2: stats.v2,
          hasModeTags: stats.v1Only > 0 || stats.v2Only > 0,
          truncated: stats.v1 > maxChars || stats.v2 > maxChars,
          warnings: roleWarnings(content).length,
        };
      } catch {
        return { name, bytes: 0, chars: 0, lines: 0, mtime: 0, excerpt: '', injectedV1: 0, injectedV2: 0, charsV1: 0, charsV2: 0, hasModeTags: false, truncated: false, warnings: 0 };
      }
    });
  }

  function readRoleContent(name) {
    return fs.readFileSync(roleFilePath(name), 'utf8');
  }

  function writeRoleContent(name, content) {
    fs.mkdirSync(ROLES_DIR, { recursive: true });
    atomicWriteText(roleFilePath(name), content + (content.endsWith('\n') ? '' : '\n'));
  }

  function presetSourceYaml(name) {
    return path.join(root, 'dsh', 'agent-presets', name, 'agent.cordis.yml');
  }

  function installedPresetYaml(name) {
    return resolveInstalledPreset(name, { home: dshHomeDir(), knownPresetName });
  }

  function syncInstalledPreset(name, target = installedPresetYaml(name)) {
    return synchronizePreset(name, target, { knownPresetName, sourceFor: presetSourceYaml, renderPatch, writeText });
  }

  function readPresetPromptText(name) {
    const file = presetSourceYaml(name);
    if (!fs.existsSync(file)) throw new Error(`找不到预设文件 ${path.relative(root, file)}`);
    const text = fs.readFileSync(file, 'utf8');
    const prefix = extractPresetPrefix(text);
    if (prefix === null) throw new Error('预设里找不到 persona.prefix（结构可能已变化）');
    return { text, prefix };
  }

  // 备份文件名带上预设名：两个预设的主文件名都叫 agent.cordis.yml，
  // 不加前缀会让「还原」列到另一个预设的备份。
  function presetBackupPrefix(name) {
    return `${name}.${path.basename(presetSourceYaml(name))}`;
  }

  function backupPresetFile(name) {
    const file = presetSourceYaml(name);
    if (!fs.existsSync(file)) return null;
    fs.mkdirSync(PRESET_BACKUP_DIR, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const dest = path.join(PRESET_BACKUP_DIR, `${presetBackupPrefix(name)}.${stamp}`);
    fs.copyFileSync(file, dest);
    const prefix = presetBackupPrefix(name) + '.';
    const backups = fs.readdirSync(PRESET_BACKUP_DIR).filter((f) => f.startsWith(prefix)).sort();
    for (const stale of backups.slice(0, Math.max(0, backups.length - PRESET_BACKUP_KEEP))) {
      try { fs.rmSync(path.join(PRESET_BACKUP_DIR, stale)); } catch {}
    }
    return dest;
  }

  function listPresetBackups(name) {
    try {
      const prefix = presetBackupPrefix(name) + '.';
      return fs.readdirSync(PRESET_BACKUP_DIR)
        .filter((f) => f.startsWith(prefix))
        .sort().reverse()
        .map((f) => ({ file: f, mtime: fs.statSync(path.join(PRESET_BACKUP_DIR, f)).mtimeMs }));
    } catch {
      return [];
    }
  }

  function presetStatus(name) {
    // 只回传控制台需要的信息：不回传 DSH_HOME / 安装副本的绝对路径，减少无谓的信息暴露
    // （路径已经写在服务端日志里，排查时看日志即可）。
    return {
      preset: name,
      label: name === PRESET_NAMES.v1 ? '一代仿真（reserved）' : '二代仿真（reserved2）',
      sourceFile: path.relative(root, presetSourceYaml(name)),
      installed: fs.existsSync(installedPresetYaml(name)),
      requiresRestart: true,
    };
  }

  return {
    ROLES_DIR, PRESET_BACKUP_DIR, listRoles, roleFilePath, roleWarnings, roleSummaries,
    readRoleContent, writeRoleContent, presetSourceYaml, installedPresetYaml,
    syncInstalledPreset, readPresetPromptText, presetBackupPrefix, backupPresetFile,
    listPresetBackups, presetStatus,
  };
}
