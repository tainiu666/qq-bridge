#!/usr/bin/env node
// audit-scripts.mjs — scripts/ 目录体检：语法 / 重复 / 引用 / 孤儿 / npm 挂载 / 悬空指向
//
// 用法:
//   node scripts/audit-scripts.mjs             # 人看的报告
//   node scripts/audit-scripts.mjs --json      # 机器读（JSON 打到 stdout）
//   node scripts/audit-scripts.mjs --strict    # 语法错或孤儿都算失败（退出码 1）
//   node scripts/audit-scripts.mjs --no-syntax # 跳过语法检查，只看引用
//
// 判「孤儿」的口径：把 src/ scripts/ dsh/ public/ docs/ tools/ 与根目录的
// json/md/yml/ps1/cmd/vbs 全读一遍，除了它自己那份文件以外没有任何地方提到
// 它的名字（不含扩展名）。孤儿不等于坏文件，但一定等于「没人调、坏了也没人知道」。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const SCRIPTS = path.join(ROOT, 'scripts');
const SELF = 'test-all';

const argv = new Set(process.argv.slice(2));
const AS_JSON = argv.has('--json');
const STRICT = argv.has('--strict');
const NO_SYNTAX = argv.has('--no-syntax');

const CODE_EXT = new Set(['.mjs', '.js', '.cjs']);
const TEXT_EXT = new Set([...CODE_EXT, '.py', '.ps1', '.vbs', '.cmd', '.json', '.md', '.yml', '.yaml', '.html']);
const SKIP_DIRS = new Set(['node_modules', '.git', 'refs', 'state', 'audio', 'output', 'data', 'dist', 'build', '.dsh-ops', '__pycache__', '.dispatch-tmp']);

function walk(dir, out = []) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (SKIP_DIRS.has(e.name)) continue;
      walk(full, out);
    } else if (e.isFile()) {
      if (/\.pyc$/i.test(e.name)) continue;
      out.push(full);
    }
  }
  return out;
}
function rel(p) { return path.relative(ROOT, p).replace(/\\/g, '/'); }
function sha8(p) { try { return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex').slice(0, 12); } catch { return null; } }

function findPython() {
  const cands = [];
  if (process.env.QQB_PYTHON) cands.push(process.env.QQB_PYTHON);
  const dsh = path.join(os.homedir(), '.dsh', 'dsh-runtimes');
  try {
    for (const d of fs.readdirSync(dsh)) cands.push(path.join(dsh, d, 'dependencies', 'python', 'python.exe'));
  } catch {}
  cands.push('python', 'python3');
  for (const c of cands) {
    const r = spawnSync(c, ['--version'], { windowsHide: true, encoding: 'utf8', timeout: 20000 });
    if (r.status === 0) return c;
  }
  return null;
}

// ---- 1. 清单 ----------------------------------------------------------------
const scriptFiles = walk(SCRIPTS).filter(f => !path.basename(f).includes('.bak-'));
const byExt = new Map();
let totalBytes = 0;
for (const f of scriptFiles) {
  const ext = path.extname(f).toLowerCase() || '(none)';
  byExt.set(ext, (byExt.get(ext) || 0) + 1);
  totalBytes += fs.statSync(f).size;
}
const stems = [...new Set(scriptFiles.map(f => path.basename(f).replace(/\.[^.]+$/, '')))].sort();

// ---- 2. 语法 ----------------------------------------------------------------
const syntax = [];
let pyCmd = null;
if (!NO_SYNTAX) {
  for (const f of scriptFiles) {
    if (!CODE_EXT.has(path.extname(f).toLowerCase())) continue;
    const r = spawnSync(process.execPath, ['--check', f], { windowsHide: true, encoding: 'utf8', timeout: 30000 });
    syntax.push({ file: rel(f), ok: r.status === 0, detail: r.status === 0 ? '' : String(r.stderr || r.stdout).trim().split('\n').slice(0, 3).join(' ') });
  }
  pyCmd = findPython();
  for (const f of scriptFiles) {
    if (path.extname(f).toLowerCase() !== '.py') continue;
    if (!pyCmd) { syntax.push({ file: rel(f), ok: null, detail: '没找到 python，跳过' }); continue; }
    const r = spawnSync(pyCmd, ['-c', 'import py_compile,sys; py_compile.compile(sys.argv[1], doraise=True)', f], { windowsHide: true, encoding: 'utf8', timeout: 60000 });
    syntax.push({ file: rel(f), ok: r.status === 0, detail: r.status === 0 ? '' : String(r.stderr || '').trim().split('\n').slice(-3).join(' ') });
  }
}

// ---- 3. 完全重复 ------------------------------------------------------------
const byHash = new Map();
for (const f of scriptFiles) {
  const ext = path.extname(f).toLowerCase();
  if (!(CODE_EXT.has(ext) || ext === '.py' || ext === '.ps1')) continue;
  const h = sha8(f);
  if (!h) continue;
  if (!byHash.has(h)) byHash.set(h, []);
  byHash.get(h).push(rel(f));
}
const dupes = [...byHash.values()].filter(g => g.length > 1);

// ---- 4. 引用图 --------------------------------------------------------------
const SCAN_DIRS = ['src', 'scripts', 'dsh', 'public', 'docs', 'tools', 'roles'];
const ROOT_FILE_RE = /\.(json|md|yml|yaml|ps1|cmd|vbs)$/i;
const corpus = [];
for (const d of SCAN_DIRS) {
  for (const f of walk(path.join(ROOT, d))) {
    if (TEXT_EXT.has(path.extname(f).toLowerCase())) corpus.push(f);
  }
}
for (const e of fs.readdirSync(ROOT, { withFileTypes: true })) {
  if (e.isFile() && ROOT_FILE_RE.test(e.name)) corpus.push(path.join(ROOT, e.name));
}
const texts = corpus.map(f => {
  let t = '';
  try {
    if (fs.statSync(f).size <= 2 * 1024 * 1024) t = fs.readFileSync(f, 'utf8');
  } catch {}
  return { rel: rel(f), text: t };
});

const refs = new Map(stems.map(s => [s, new Set()]));
for (const { rel: rp, text } of texts) {
  if (!text) continue;
  const lower = rp.toLowerCase();
  for (const stem of stems) {
    if (!text.includes(stem)) continue;
    if (lower.startsWith('scripts/') && lower.split('/').pop().replace(/\.[^.]+$/, '') === stem.toLowerCase()) continue;
    refs.get(stem).add(rp);
  }
}
// 归档脚本已由 scripts/legacy/README.md 统一登记，不再逐个报孤儿。
const legacyStems = new Set(scriptFiles
  .filter(f => rel(f).startsWith('scripts/legacy/'))
  .map(f => path.basename(f).replace(/\.[^.]+$/, '')));
const activeStems = [...new Set(scriptFiles
  .filter(f => !rel(f).startsWith('scripts/legacy/'))
  .map(f => path.basename(f).replace(/\.[^.]+$/, '')))].sort();
const orphans = activeStems.filter(s => refs.get(s).size === 0);

// ---- 5. npm 挂载 + 悬空指向 -------------------------------------------------
let pkg = {};
try { pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')); } catch {}
const npmScripts = pkg.scripts || {};
const wired = new Set();
const dangling = [];
for (const [name, cmd] of Object.entries(npmScripts)) {
  for (const m of String(cmd).matchAll(/scripts[\\/]([\w.-]+)\.(mjs|js|cjs|py|ps1)/g)) {
    wired.add(m[1]);
    if (!fs.existsSync(path.join(SCRIPTS, m[1] + '.' + m[2]))) dangling.push('npm run ' + name + ' -> scripts/' + m[1] + '.' + m[2]);
  }
}
const tests = stems.filter(s => /^test-/.test(s) && s !== SELF);
const testsNotWired = tests.filter(t => !wired.has(t));

// ---- 6. 报告 ----------------------------------------------------------------
const failSyntax = syntax.filter(s => s.ok === false);
const result = {
  at: new Date().toISOString(),
  scripts: { total: scriptFiles.length, byExt: Object.fromEntries(byExt), bytes: totalBytes },
  python: pyCmd || null,
  syntax: { checked: syntax.length, failed: failSyntax.length, skipped: syntax.filter(s => s.ok === null).length, failures: failSyntax.map(s => s.file + ' :: ' + s.detail) },
  duplicates: dupes,
  references: { orphans },
  npm: { total: Object.keys(npmScripts).length, tests: tests.length, testsNotWired, dangling },
};

if (AS_JSON) {
  console.log(JSON.stringify(result, null, 2));
} else {
  const kb = n => (n / 1024).toFixed(0) + 'KB';
  console.log('== scripts/ 体检 ' + result.at.replace('T', ' ').slice(0, 19) + ' ==');
  console.log('文件 ' + result.scripts.total + ' 个 / ' + kb(result.scripts.bytes) + '  ' + Object.entries(result.scripts.byExt).map(([k, v]) => k + ':' + v).join('  '));
  if (!NO_SYNTAX) {
    console.log('\n-- 语法 --');
    console.log('检查 ' + result.syntax.checked + ' 个，失败 ' + result.syntax.failed + '，跳过 ' + result.syntax.skipped + (pyCmd ? '（python=' + pyCmd + '）' : '（没找到 python）'));
    for (const line of result.syntax.failures) console.log('  FAIL ' + line);
  }
  console.log('\n-- 完全重复的文件：' + dupes.length + ' 组 --');
  for (const g of dupes) console.log('  ' + g.join('  ==  '));
  console.log('\n-- 孤儿（除自己外没人提到）' + orphans.length + ' 个 --');
  for (const o of orphans) console.log('  ' + o);
  console.log('\n-- 测试没挂到 npm 脚本：' + testsNotWired.length + '/' + tests.length + ' 个 --');
  console.log('  ' + (testsNotWired.join(', ') || '无'));
  if (dangling.length) { console.log('\n-- npm 指向了不存在的文件 --'); for (const d of dangling) console.log('  ' + d); }
  console.log('\n提示：孤儿不等于坏文件（一次性探针、手工诊断工具都正常），但坏了不会有人发现。');
}

if (STRICT && (failSyntax.length || orphans.length || dangling.length)) process.exit(1);
