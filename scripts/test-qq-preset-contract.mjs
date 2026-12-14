// reserved2 提示词与插件边界的静态契约；不调用模型，不向 QQ 发送消息。
// 这些检查只能防止关键协议/能力被误删，不能证明聊天质量无损。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import yaml from 'js-yaml';

const preset = yaml.load(fs.readFileSync(
  new URL('../dsh/agent-presets/qq-chat-v2/agent.cordis.yml', import.meta.url), 'utf8',
));
const persona = preset.find((row) => row.id === 'persona');
const prefix = persona?.config?.prefix ?? '';
const ownerPrefix = yaml.load(fs.readFileSync(
  new URL('../dsh/agent-presets/qq-chat-v2-owner/agent.cordis.yml', import.meta.url), 'utf8',
)).find((row) => row.id === 'persona').config.prefix;

test('reserved2 YAML resolves to the expected persona and template variables', () => {
  assert.equal(persona?.name, '@deepseek-ai/dsh-persona');
  assert.match(prefix, /\{\{model\}\}/);
  // DSH 0.2.1 起 agent loop 只注册 provider / model 两个提示词变量（0.2.0 还有 cwd），
  // 未知变量会让 system prompt 装配直接抛错 ⇒ 每回合 error、模型一次都不跑。
  // 这里钉住「只用已注册变量」，而不只是「有 {{model}}」。
  const used = [...JSON.stringify(persona.config).matchAll(/\{\{([a-z][a-z0-9_]*)\}\}/g)].map((m) => m[1]);
  assert.deepEqual([...new Set(used)].filter((v) => !['provider', 'model'].includes(v)), []);
  assert.equal(Object.hasOwn(persona.config, 'text'), false);
});

test('local/admin tool restrictions and existing compaction budgets stay intact', () => {
  // yesha-armor 是桌面破甲插件，在 QQ 这个 preset 里必须 disabled：否则群里的
  // 「大肥鱼」会跟着桌面助手的口气走（自称、标题锚点、骚话风格全串味）。
  // QQ 的 MCP 随预设启动；仍不应挂载 shell、文件或任务插件。
  assert.deepEqual(preset.map((row) => row.id), [
    'persona', 'yesha-armor',
    'tool-fs', 'tool-fs-search', 'tool-pwsh', 'tool-jobs',
    // 2026-12-07：image-gen 行已从上表删除；2026-12-12 恢复云端兜底时仍不加回来——
    // 出图工具由 profile 全局层的 image-gen 行提供、lean7 放行，preset 里重复挂一套只会多一份 schema。
    'tool-todo', 'qq-tool-restrict', 'compaction',
    // 2026-12-07：mcp-snowluma-host 卸载（只为 snowluma_status 一个工具单开一个进程，
    // 探活已由 qq_status / qq_selfcheck 覆盖）。文件仍保留，脚本/冒烟测试照样能单独起它。
    'mcp-snowluma', 'mcp-web-search-safe', 'mcp-refs', 'mcp-comfy',
  ]);
  assert.equal(preset.find((row) => row.id === 'yesha-armor').disabled, true);
  assert.equal(preset.some((row) => row.id === 'tool-web'), false, 'tool-web 行已删除（search/fetch 全关，插件白加载）');
  assert.equal(preset.find((row) => row.id === 'qq-tool-restrict').name, './qq-tool-restrict-lean7.mjs');
  const compaction = preset.find((row) => row.id === 'compaction');
  assert.deepEqual(compaction.isolate, { compaction: true, toolResultPruner: true });
  assert.deepEqual(compaction.config.find((row) => row.id === 'tool-result-pruner').config, {
    thresholdChars: 20000, headChars: 18000, tailChars: 1500,
  });
  // 2026-11-09：群聊预设收回完全体（主人定：完全体只给主人私聊 qq-chat-v2-owner）。
  for (const text of ['本地能力：你可以读写本机文件', '群友没有管理权限']) {
    assert.ok(prefix.includes(text), `missing safety rule: ${text}`);
  }
});

test('snapshots are optional, partial snapshots require reading, and watermarks are not message IDs', () => {
  assert.match(prefix, /可能附带【本次消息快照】/);
  assert.match(prefix, /partial=true[^。]*继续读取/);
  assert.match(prefix, /readThroughSeq 是桥接本地的 seq，不是 QQ messageId/);
  assert.match(prefix, /没有水位[^。]*省略 throughSeq/);
  assert.match(prefix, /首次进入会话、角色变化[^。]*qq_get_prompt/);
});

test('one closing action can acknowledge the read watermark after the full observation', () => {
  assert.match(prefix, /qq_mark_read\(throughSeq=/);
  assert.match(prefix, /qq_set_wake_config\(config=[^)]*throughSeq=/);
  assert.match(prefix, /不需先 mark_read/);
  assert.match(prefix, /qq_wait_for_messages\(purpose="messages", timeoutMs=会话推荐的观察时长\)/);
  assert.match(prefix, /短等待不能代替/);
  assert.match(prefix, /preSleepWaitRemainingMs[^。]*继续等待/);
  assert.match(prefix, /若你参与回复[^。]*重新观察/);
});

test('pre-reply quiet checks, waiting for replies and pre-sleep observation have distinct instructions', () => {
  assert.match(prefix, /先理解并处理当前消息/);
  for (const prompt of [prefix, ownerPrefix]) {
    assert.match(prompt, /【首答前】[^\n]*qq_wait_for_messages\(purpose="reply"\)[^\n]*replyTiming/);
    assert.match(prompt, /读取和思考花掉的时间也算，已安静足够就立即返回/);
    assert.doesNotMatch(prompt, /quietMs=10000|quietMs=12000|timeoutMs=60000~120000/);
    assert.match(prompt, /【等下文】[^\n]*先用一次 purpose="reply"/);
    assert.match(prompt, /【回复后】[^\n]*直接做下面那一次沉睡前观察/);
  }
  assert.match(prefix, /短静默不算沉睡前观察/);
  assert.match(prefix, /沉睡前观察放在收尾，首答不用先等这轮/);
  assert.match(prefix, /preSleepWaitRemainingMs 或 needWait[^。]*继续等待/);
  assert.match(prefix, /桥接不会代等/);
});

test('social autonomy and visual, forwarding, sticker and web capabilities remain described', () => {
  for (const text of [
    '【自然接话】', '【保持主体性】', '【学习群友策略】',
    '【不要当群管家/主持人】', '普通对话默认 1 条，最多 2 条', '不要用空格断句',
    '简短正文也可能作为回复发出', 'qq_get_message_images', 'qq_get_forward_msg', 'nestedForwardIds',
    'qq_send_poke', 'qq_list_stickers', 'qq_get_sticker_image', 'qq_send_sticker',
    'qq_collect_sticker', 'qq_sticker_note', 'qq_get_self_image',
    'qq_set_sticker_remark', '只有管理端明确开启后才能用',
    'qq_list_voices', 'qq_send_voice',
    // 2026-12-08：语音改「标记法常开 + 工具组默认关」。文案必须同时说清两条路：
    // 标记 [voice:]/[sing:] 随时可用，工具组看不见是正常状态，别去找、别重试。
    '[voice:要说的话]', '[sing:歌名或链接]', '看不见就是正常状态', '别假装发了语音',
    'mcp__web-search-safe__web_search', 'mcp__web-search-safe__web_fetch',
  ]) assert.ok(prefix.includes(text), `missing capability or voice rule: ${text}`);
});

test('reply destinations, legitimate quotes, and the owner style are explicit in both presets', () => {
  for (const prompt of [prefix, ownerPrefix]) {
    assert.match(prompt, /正常发言用 qq_send_message。要明确引用时，传 replyToMessageId 或使用 qq_reply/);
    assert.match(prompt, /DSH 手打的对话和任务，回复、进度与结果都留在 DSH/);
    assert.doesNotMatch(prompt, /force: true|装唐装傻|给一个离谱\/没用的答案|你的文本只是思考/);
  }
  assert.match(prefix, /明确针对主人的人身攻击[^\n]+照角色卡护他/);
  assert.match(ownerPrefix, /先按当前角色卡里对主人的设定/);
  assert.match(ownerPrefix, /完全体只用于已绑定的主人私聊/);
});

test('autonomy limits and the observation escape hatch stay described', () => {
  // These rules were previously unguarded: deleting any of them left every test green.
  for (const text of [
    // 明确结束语可以跳过沉睡前观察。
    '对方明确说不聊了、晚安、下了或拜拜时可直接收尾',
    // [SILENT] 是桥接的退出标记，误用会静默吞掉回复。
    '不要用 [SILENT]',
    // 记忆面
    '【记忆卫生】', 'qq_memory_append', 'qq_memory_query', 'qq_memory_remove', 'qq_memory_clear',
    // 黑话面
    'qq_slang_query', 'qq_slang_submit', '不重复提交',
    // 频率上限
    '普通闲聊约 3~5 轮一张', '别刷屏', '每条只能一张，不能附带文字', '不要频繁拍',
    // 会话令牌是硬前置，漏传会被拒绝。
    '作为 token 参数传入',
    // 指定成员唤醒
    'triggers.speakerIds', '不凭记忆乱填',
  ]) assert.ok(prefix.includes(text), `missing rule: ${text}`);
});

console.log(`reserved2 persona prefix: ${prefix.length} characters (not a model-token estimate)`);
