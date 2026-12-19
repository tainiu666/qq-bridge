// 真实人格卡路由回归。
// 用仓库里的两张实际角色卡验证群聊/主人私聊的边界，避免占位测试卡掩盖串卡。
// 不连接 DSH，不发送 QQ，不写生产状态。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { bridgeHarness } from './audit-bridge-harness.mjs';

const OWNER = '123';
const GROUP = 'group:456';
const PRIVATE = `private:${OWNER}`;

const whale = fs.readFileSync(new URL('../roles/小鲸鱼.md', import.meta.url), 'utf8');
const meat = fs.readFileSync(new URL('../roles/肉便器.md', import.meta.url), 'utf8');

const h = await bridgeHarness({
  config: {
    ownerQQ: OWNER,
    role: { injectEveryNWakes: 1, injectDedupeWindowMs: 0 },
    socialV2: { role: { scopeInGroup: false } },
  },
  files: {
    'roles/小鲸鱼.md': whale,
    'roles/肉便器.md': meat,
    'state/current-role.json': JSON.stringify({ role: '肉便器', mode: 'active' }),
  },
});

try {
  const groupPrompt = h.buildWakePromptV2(GROUP, 'atMention');
  const privatePrompt = h.buildWakePromptV2(PRIVATE, 'atMention');

  assert.match(groupPrompt, /【当前角色】小鲸鱼/, '群聊应点名小鲸鱼角色');
  assert.match(groupPrompt, /DeepSeek 的鲸鱼形象/, '群聊应注入真实小鲸鱼卡正文');
  assert.doesNotMatch(groupPrompt, /【当前角色】肉便器|R18 语气|唯一的主人/, '群聊不得串入肉便器卡');
  assert.match(groupPrompt, /【角色卡结束】/, '群聊角色卡应有完整边界');

  assert.match(privatePrompt, /【当前角色】肉便器/, '主人私聊应点名当前角色');
  assert.match(privatePrompt, /唯一的主人/, '主人私聊应注入真实肉便器卡正文');
  assert.match(privatePrompt, /R18 语气/, '主人私聊应保留肉便器 R18 段');
  assert.doesNotMatch(privatePrompt, /【当前角色】小鲸鱼|DeepSeek 的鲸鱼形象/, '主人私聊不得串入群聊卡');
  assert.match(privatePrompt, /【角色卡结束】/, '主人私聊角色卡应有完整边界');

  console.log('PASS 真实角色路由：群聊=小鲸鱼，主人私聊=肉便器');
} finally {
  await h.close();
}
