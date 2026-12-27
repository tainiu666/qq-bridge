#!/usr/bin/env node
// check-refs.mjs — 轻量一致性检查：npm 脚本入口、文档相对链接、文档里的仓库路径引用。
//
// 用法：node scripts/check-refs.mjs
// 退出码：0 全部通过 / 1 存在失效引用
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const errors = [];
let checked = 0;

function rel(p) { return path.relative(ROOT, p).replace(/\\/g, '/'); }
function exists(relPath) { return fs.existsSync(path.join(ROOT, relPath)); }

// 有意保留在本地、不入库的文档（文档里已注明“本地文档/未入库”）。
const INTENTIONAL_LOCAL = new Set([
  'docs/guides/VOICE.md',
  'docs/guides/PROJECT_GUIDE.md',
  'docs/AUDIT_REPORT_2026-09-18.md',
  'QSH-plan/QSH_PLAN.md',
  'scripts/privacy-rules.json',
]);

// 1) package.json 里的本地脚本入口
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const scriptRefRe = /(?:^|[\s"'&])((?:scripts|src|tools|guard)\/[A-Za-z0-9._/-]+\.(?:mjs|js|cjs|py|ps1))(?=[\s"'&]|$)/g;
for (const [name, cmd] of Object.entries(pkg.scripts || {})) {
  for (const m of String(cmd).matchAll(scriptRefRe)) {
    const ref = m[1];
    checked++;
    if (!exists(ref)) errors.push(`package.json scripts.${name} -> 缺少 ${ref}`);
  }
}

// 2) 文档：相对链接与正文（代码块外）里的仓库路径
function walkMarkdown(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === '.git') continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walkMarkdown(p, out);
    else if (e.isFile() && e.name.endsWith('.md')) out.push(p);
  }
  return out;
}
const rootMd = fs.readdirSync(ROOT).filter((n) => n.endsWith('.md')).map((n) => path.join(ROOT, n));
const docMd = walkMarkdown(path.join(ROOT, 'docs'));
const markdownFiles = [...new Set([...rootMd, ...docMd])].sort();

function stripFences(text) {
  // 用空行替换 fenced code block，保留行号结构
  return text.replace(/^```[\s\S]*?^```/gm, (block) => block.replace(/[^\n]/g, ' '));
}

const inlinePathRe = /`([^`\n]+)`/g;
const pathTokenRe = /(?:^|[\s(（,，])((?:scripts|tools|src|docs)\/[A-Za-z0-9._/-]+\.(?:mjs|js|cjs|py|ps1|md|json|yml))(?=$|[\s)）,，;；:：])/g;

for (const file of markdownFiles) {
  const relFile = rel(file);
  const raw = fs.readFileSync(file, 'utf8');
  const text = stripFences(raw);
  const isArchive = relFile.startsWith('docs/archive/');

  // 2a) Markdown 相对链接（历史归档也检查，确保归档里的指路链接不悬空）
  for (const m of text.matchAll(/\[[^\]]*\]\(([^)]+)\)/g)) {
    let target = m[1].trim();
    if (!target || /^(?:https?:|mailto:|data:|#)/i.test(target)) continue;
    target = target.split('#')[0].trim();
    if (!target) continue;
    let decoded = target;
    try { decoded = decodeURIComponent(target); } catch {}
    const resolved = path.resolve(path.dirname(file), decoded);
    checked++;
    if (!fs.existsSync(resolved)) errors.push(`${relFile} -> 失效链接 ${target}`);
  }

  // 2b) 正文反引号里的仓库路径；归档只做链接检查，不追历史命令引用
  if (isArchive) continue;
  for (const code of text.matchAll(inlinePathRe)) {
    const val = code[1].trim();
    for (const m of val.matchAll(pathTokenRe)) {
      let ref = m[1].replace(/[.,;:]+$/, '');
      if (ref.includes('*') || ref.includes('<') || INTENTIONAL_LOCAL.has(ref)) continue;
      checked++;
      if (!exists(ref)) errors.push(`${relFile} -> 缺少 ${ref}`);
    }
  }
}

if (errors.length) {
  console.error(`引用检查失败：${errors.length} 项（已检查 ${checked} 处）`);
  for (const e of [...new Set(errors)]) console.error('  ✗ ' + e);
  process.exit(1);
}
console.log(`引用检查通过：已检查 ${checked} 处（package.json scripts / 文档链接 / 文档路径引用）`);
