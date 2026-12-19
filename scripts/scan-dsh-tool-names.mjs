// DSH 工具名清单扫描器：从**已安装的 DSH 包/插件**里抽取真实注册的工具名，
// 与 QQ 守卫的 restrict 名单对账。
//
// 为什么要有这个脚本（而不是把清单抄死在注释里）
// ----------------------------------------------
// `tools.restrict({ deny: [name] })` 对**不存在的工具名会抛错**，而守卫是逐个
// try/catch 的 ⇒ 拼错/过期的名字 = 静默 no-op，安全边界无声地少一层。
// 反过来，DSH 每个版本都会新增工具，守卫漏掉新名字 = 该隐藏的能力留在
// 仿真会话的 schema 里。两类漂移都只能靠「拿安装包重新对账」发现。
//
// 抽取逻辑在 scripts/dsh-tool-names.mjs（唯一实现，测试与扫描器共用）；
// 本文件只是 CLI：打印、分类、给退出码。
//
// 本脚本是**只读**的：不改任何文件。
//
// 用法：
//   node scripts/scan-dsh-tool-names.mjs            # 对账并打印全部候选
//   node scripts/scan-dsh-tool-names.mjs --missing  # 只打印值得补进守卫的名字
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  collectDshToolNames, compareDshToolNames,
} from './dsh-tool-names.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const inventory = collectDshToolNames();
const { names, packages, source, version } = inventory;
const guardPath = path.join(ROOT, 'plugins', 'qq-agent-presets', 'qq-tool-restrict.mjs');
const guard = await import(pathToFileURL(guardPath).href);
const guarded = new Set(guard.RESTRICTED_TOOL_NAMES);
// 0.2.1 起 Codex / Claude Code 改为按需安装的可选插件：这组名字默认扫不到，
// 不能算「拼错假名」（装上组合包后它们就回来了）。
const optional = new Set(guard.OPTIONAL_BUNDLE_TOOL_NAMES ?? []);

const sorted = [...names.keys()].sort();
const onlyFlag = process.argv.includes('--missing');

console.log('DSH 来源', source, version || '版本未知');
console.log('扫描包数', packages.length, '工具名候选', sorted.length);
if (!['read', 'ops_read_files', 'pwsh'].some(name => names.has(name))) {
  console.error('无法确认 DSH 核心工具，请将 DSH_TOOL_PACKAGES 指向完整的 @deepseek-ai 目录或 app.asar。');
  process.exit(2);
}

const { compatibility, unverified, wrongSources, missing } = compareDshToolNames(inventory, guard);
console.log('跨版本保留', compatibility.length, compatibility.join(', '));
console.log('可选包', [...optional].join(', '));
console.log('待核实名称', unverified.length, unverified.join(', '));
console.log('登记来源不符', wrongSources.length, wrongSources.join(', '));
console.log('待核实的新增工具', missing.length);
for (const name of missing) console.log(' ', name, '←', [...names.get(name)].join(', '));

if (!onlyFlag) {
  console.log('\n=== ③ 全部候选名字（含来源包） ===');
  for (const n of sorted) {
    console.log(`  ${guarded.has(n) ? '[在名单]' : '[      ]'} ${n}  ← ${[...names.get(n)].join(', ')}`);
  }
}

console.log('守卫清单共', guarded.size, '项');
process.exitCode = unverified.length || wrongSources.length || missing.length ? 1 : 0;
