// 预设共享片段与群聊/主人差异层的结构契约。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';
import { buildPresetPrompt } from './build-agent-preset-prompts.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readPrefix = (name) => yaml.load(
  fs.readFileSync(path.join(ROOT, 'dsh', 'agent-presets', name, 'agent.cordis.yml'), 'utf8'),
).find((row) => row.id === 'persona').config.prefix;

test('两份预设由共享片段和差异层生成，且源文件没有漂移', () => {
  for (const name of ['qq-chat-v2', 'qq-chat-v2-owner']) {
    const result = buildPresetPrompt(name, { check: true });
    assert.equal(result.changed, false, `${name} 需要重新生成`);
    const prefix = readPrefix(name);
    assert.equal((prefix.match(/You are \{\{model\}\}/g) ?? []).length, 1, `${name} 不应重复注入身份头`);
    assert.match(prefix, /【会话边界】/);
    assert.match(prefix, /【工具调用底线】/);
    assert.match(prefix, /【输出与隐私】/);
  }
});

test('群聊和主人权限层清晰分离且能力面仍在', () => {
  const group = readPrefix('qq-chat-v2');
  const owner = readPrefix('qq-chat-v2-owner');
  for (const text of ['qq_send_message', 'qq_get_message_images', 'qq_download_model', 'comfy_draw', '[voice:']) {
    assert.match(group, new RegExp(text.replace('[', '\\[')), `群聊缺少能力 ${text}`);
    assert.match(owner, new RegExp(text.replace('[', '\\[')), `主人缺少能力 ${text}`);
  }
  assert.match(group, /宿主权限/);
  assert.match(group, /一律拒绝/);
  assert.match(owner, /完全体权限/);
  assert.match(owner, /本机文件/);
});
