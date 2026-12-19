#!/usr/bin/env node
// 生成两份 QQ preset 的 persona.prefix。
// 共享规则放在 dsh/agent-presets/shared，群聊/主人差异放在各自 fragments 目录。
// agent.cordis.yml 仍是最终安装源，patch 继续由 build-agent-preset-patches.mjs 生成。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';
import { extractPresetPrefix, renderPresetPromptYaml } from '../src/preset-prompt.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PRESETS = ['qq-chat-v2', 'qq-chat-v2-owner'];
const SHARED = path.join(ROOT, 'dsh', 'agent-presets', 'shared');

const files = (dir) => fs.readdirSync(dir).filter((f) => f.endsWith('.md')).sort()
  .map((f) => path.join(dir, f));
const readParts = (dir) => files(dir).map((file) => fs.readFileSync(file, 'utf8').replace(/\s+$/, ''));

function buildPrompt(name) {
  const parts = [
    ...readParts(SHARED),
    ...readParts(path.join(ROOT, 'dsh', 'agent-presets', name, 'fragments')),
  ].filter(Boolean);
  const result = parts.join('\n\n');
  if (!result.includes('{{model}}')) throw new Error(`${name}: 共享片段缺少 {{model}}`);
  if (!result.includes('【安全规则】') && !result.includes('【完全体权限（主人亲授）】')) {
    throw new Error(`${name}: 缺少权限基线段落`);
  }
  return result;
}

export function buildPresetPrompt(name, { check = false } = {}) {
  const file = path.join(ROOT, 'dsh', 'agent-presets', name, 'agent.cordis.yml');
  const source = fs.readFileSync(file, 'utf8');
  const before = extractPresetPrefix(source);
  const afterPrompt = buildPrompt(name);
  if (!before) throw new Error(`${name}: 找不到 persona.prefix`);
  const after = renderPresetPromptYaml(source, afterPrompt);
  const changed = after !== source;
  if (changed && !check) fs.writeFileSync(file, after, 'utf8');
  return { name, file, changed, beforeLength: before.length, afterLength: afterPrompt.length };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const check = process.argv.includes('--check');
  const results = PRESETS.map((name) => buildPresetPrompt(name, { check }));
  for (const r of results) console.log(`${r.changed ? (check ? '✗' : '✓') : '·'} ${r.name} ${r.beforeLength} -> ${r.afterLength}`);
  if (check && results.some((r) => r.changed)) {
    console.error('提示词片段与 agent.cordis.yml 不一致，请运行 node scripts/build-agent-preset-prompts.mjs');
    process.exit(1);
  }
}
