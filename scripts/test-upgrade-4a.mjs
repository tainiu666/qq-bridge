// 离线行为回归：只测试抽出的 mcp-qq-arguments.js（内置模块 + 合成数据）。
// 不读真实 config.json / state、不联网、不拉起 MCP server、不碰共享服务。
// 运行：node scripts/test-upgrade-4a.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ArgumentNormalizationError,
  WAKE_TRIGGER_ALIASES,
  TOOL_ARGUMENT_ALIASES,
  canonicalKey,
  foldArgumentAliases,
  isBlankArgumentValue,
  normalizeToolArguments,
  normalizeWakeArguments,
  prepareToolInputSchema,
} from '../src/mcp-qq-arguments.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
let passed = 0;
const failures = [];
function test(name, fn) {
  try {
    fn();
    passed += 1;
  } catch (error) {
    failures.push({ name, error });
  }
}
function expectArgumentError(fn, checks = {}) {
  let caught;
  try { fn(); } catch (error) { caught = error; }
  assert.ok(caught, '应抛出 ArgumentNormalizationError');
  assert.ok(caught instanceof ArgumentNormalizationError, `错误类型不对：${caught?.name}`);
  assert.equal(caught.code, checks.code ?? 'INVALID_ARGUMENT');
  if (checks.tool !== undefined) assert.equal(caught.tool, checks.tool);
  if (checks.parameter !== undefined) assert.equal(caught.parameter, checks.parameter);
  if (checks.fields !== undefined) assert.deepEqual(caught.fields, checks.fields);
  for (const fragment of checks.messageIncludes ?? []) {
    assert.ok(caught.message.includes(fragment), `错误消息缺少「${fragment}」：${caught.message}`);
  }
  return caught;
}
function clone(value) { return JSON.parse(JSON.stringify(value)); }

// ── canonicalKey / 空值 ────────────────────────────────────────────────────
test('canonicalKey 去掉前导零并校验正整数', () => {
  assert.equal(canonicalKey('group:00123'), 'group:123');
  assert.equal(canonicalKey(' private:0042 '), 'private:42');
  assert.equal(canonicalKey('group:0'), '');
  assert.equal(canonicalKey('group:-1'), '');
  assert.equal(canonicalKey('group:abc'), '');
  assert.equal(canonicalKey(null), '');
  assert.equal(canonicalKey('group:9007199254740993'), '');
});
test('空值判定只吞 undefined/null/空白串，false 和 0 是有效值', () => {
  assert.equal(isBlankArgumentValue(undefined), true);
  assert.equal(isBlankArgumentValue(null), true);
  assert.equal(isBlankArgumentValue(''), true);
  assert.equal(isBlankArgumentValue('   '), true);
  assert.equal(isBlankArgumentValue(false), false);
  assert.equal(isBlankArgumentValue(0), false);
  assert.equal(isBlankArgumentValue('0'), false);
  assert.equal(isBlankArgumentValue([]), false);
});

// ── 别名归并 ────────────────────────────────────────────────────────────────
test('qq_send_message 别名归并到规范名且 key 归一化', () => {
  const input = { target: 'group:00123', text: '你好', force: false };
  const before = clone(input);
  const out = foldArgumentAliases(input, TOOL_ARGUMENT_ALIASES.qq_send_message);
  assert.deepEqual(out, { key: 'group:123', messages: '你好', force: false });
  assert.deepEqual(input, before, '不得修改入参');
  assert.equal('target' in out, false);
  assert.equal('text' in out, false);
});
test('规范名与别名取值等价时合并且不报冲突（key 按 canonicalKey 比较）', () => {
  const out = foldArgumentAliases({ key: 'group:007', target: 'group:7' }, TOOL_ARGUMENT_ALIASES.qq_get_message_detail);
  assert.deepEqual(out, { key: 'group:7' });
  const msg = foldArgumentAliases({ messages: 'hi', message: 'hi', content: 'hi' }, TOOL_ARGUMENT_ALIASES.qq_send_message);
  assert.deepEqual(msg, { messages: 'hi' });
});
test('规范名与别名冲突时报带工具/参数定位的错误', () => {
  expectArgumentError(
    () => foldArgumentAliases({ key: 'group:1', target: 'group:2' }, TOOL_ARGUMENT_ALIASES.qq_get_message_detail, new Set(['key']), { tool: 'qq_get_message_detail' }),
    {
      tool: 'qq_get_message_detail',
      parameter: 'key',
      fields: ['key', 'target'],
      code: 'CONFLICTING_ARGUMENT',
      messageIncludes: ['qq_get_message_detail：', '参数 key 与其别名 target 冲突，请只传一种写法', 'key 与 target 的取值不一致'],
    },
  );
});
test('多个别名互相冲突时逐个定位', () => {
  expectArgumentError(
    () => foldArgumentAliases({ text: 'a', content: 'b' }, TOOL_ARGUMENT_ALIASES.qq_send_message, new Set(), { tool: 'qq_send_message' }),
    {
      tool: 'qq_send_message',
      parameter: 'messages',
      fields: ['text', 'content'],
      code: 'CONFLICTING_ARGUMENT',
      messageIncludes: ['参数 messages 与其别名 message/text/content 冲突', 'text 与 content 的取值不一致'],
    },
  );
});
test('对象取值按稳定键顺序比较，等价对象不误报冲突', () => {
  const out = foldArgumentAliases({ canonical: { a: 1, b: [2, { x: 1, y: 2 }] }, alias: { b: [2, { y: 2, x: 1 }], a: 1 } }, { canonical: ['alias'] });
  assert.deepEqual(out, { canonical: { a: 1, b: [2, { x: 1, y: 2 }] } });
});
test('空值占位被清除，不参与冲突，也不满足必填', () => {
  const optional = foldArgumentAliases({ key: null, target: '   ' }, TOOL_ARGUMENT_ALIASES.qq_get_message_detail);
  assert.deepEqual(optional, {});
  const rescued = foldArgumentAliases({ key: '  ', target: ' private:0042 ' }, TOOL_ARGUMENT_ALIASES.qq_get_message_detail, new Set(['key']), { tool: 'qq_get_message_detail' });
  assert.deepEqual(rescued, { key: 'private:42' });
  expectArgumentError(
    () => foldArgumentAliases({ key: '   ' }, TOOL_ARGUMENT_ALIASES.qq_get_message_detail, new Set(['key']), { tool: 'qq_get_message_detail' }),
    {
      tool: 'qq_get_message_detail',
      parameter: 'key',
      fields: ['key', 'target'],
      messageIncludes: ['缺少参数 key（也可使用 target）', '收到了空值'],
      code: 'MISSING_ARGUMENT',
    },
  );
});
test('false 与 0 作为有效取值保留，并参与冲突比较', () => {
  const aliases = { flag: ['on'], count: ['n'] };
  assert.deepEqual(foldArgumentAliases({ flag: false, on: false, count: 0 }, aliases), { flag: false, count: 0 });
  assert.deepEqual(foldArgumentAliases({ flag: true, on: true, count: 5, n: 5 }, aliases), { flag: true, count: 5 });
  expectArgumentError(
    () => foldArgumentAliases({ flag: false, on: true }, aliases, new Set(), { tool: 'demo' }),
    {
      tool: 'demo',
      parameter: 'flag',
      fields: ['flag', 'on'],
      code: 'CONFLICTING_ARGUMENT',
      messageIncludes: ['参数 flag 与其别名 on 冲突'],
    },
  );
  expectArgumentError(
    () => foldArgumentAliases({ flag: false, on: 0 }, aliases, new Set(), { tool: 'demo' }),
    { parameter: 'flag', code: 'CONFLICTING_ARGUMENT' },
  );
  assert.deepEqual(foldArgumentAliases({ flag: false, on: false, count: 0, n: 0 }, aliases), { flag: false, count: 0 });
});
test('必填参数没有任何有效写法时报缺参，且不误伤可选别名', () => {
  expectArgumentError(
    () => foldArgumentAliases({}, TOOL_ARGUMENT_ALIASES.qq_send_message, new Set(['key', 'messages']), { tool: 'qq_send_message' }),
    {
      tool: 'qq_send_message',
      parameter: 'key',
      code: 'MISSING_ARGUMENT',
      messageIncludes: ['qq_send_message：缺少参数 key（也可使用 target）'],
    },
  );
  expectArgumentError(
    () => foldArgumentAliases({ key: 'group:1' }, TOOL_ARGUMENT_ALIASES.qq_send_message, ['key', 'messages'], { tool: 'qq_send_message' }),
    {
      tool: 'qq_send_message',
      parameter: 'messages',
      code: 'MISSING_ARGUMENT',
      messageIncludes: ['缺少参数 messages（也可使用 message/text/content）'],
    },
  );
  assert.deepEqual(foldArgumentAliases({ key: 'group:1' }, TOOL_ARGUMENT_ALIASES.qq_send_message), { key: 'group:1' });
});
test('非法的 args / 非空非法 key 的行为保持兼容', () => {
  expectArgumentError(() => foldArgumentAliases(['x'], {}, new Set(), { tool: 'demo' }), {
    tool: 'demo', parameter: '', messageIncludes: ['demo：参数必须是对象'],
  });
  assert.deepEqual(foldArgumentAliases({ key: 'group:1', target: 'group:1' }, TOOL_ARGUMENT_ALIASES.qq_get_message_detail), { key: 'group:1' });
  assert.deepEqual(foldArgumentAliases({ key: 'legacyKey' }, TOOL_ARGUMENT_ALIASES.qq_get_message_detail), { key: 'legacyKey' });
  assert.deepEqual(foldArgumentAliases(null, TOOL_ARGUMENT_ALIASES.qq_get_message_detail), {});
});

// ── 唤醒配置标准化 ──────────────────────────────────────────────────────────
test('normalizeWakeArguments 归并模式/关键词/别名并保留 false 与 0', () => {
  const input = {
    mode: ' Silent ',
    infinite: false,
    sleepMs: 0,
    triggers: { keyword: '猫, 狗、鱼  虾', at: true, name: false, prob: 0 },
  };
  const before = clone(input);
  const out = normalizeWakeArguments(input);
  assert.deepEqual(out, {
    mode: 'diving',
    infinite: false,
    sleepMs: 0,
    triggers: { atMention: true, nameMention: false, keywords: ['猫', '狗', '鱼', '虾'], probability: 0 },
  });
  assert.deepEqual(input, before, '不得修改入参');
  assert.notEqual(out.triggers, input.triggers, 'triggers 应为新对象');
  assert.equal(normalizeWakeArguments({ mode: '活跃' }).mode, 'active');
  assert.equal(normalizeWakeArguments({ mode: '潜水' }).mode, 'diving');
  assert.equal(normalizeWakeArguments({ mode: 'chat' }).mode, 'active');
});
test('normalizeWakeArguments 空值字段删除、False/0 保留', () => {
  assert.deepEqual(normalizeWakeArguments({ mode: null }), {});
  assert.deepEqual(normalizeWakeArguments({ mode: '   ' }), {});
  assert.deepEqual(normalizeWakeArguments({ triggers: null }), {});
  assert.deepEqual(normalizeWakeArguments({ triggers: { at: false, probability: 0, keywords: [] } }), { triggers: { atMention: false, keywords: [], probability: 0 } });
  assert.deepEqual(normalizeWakeArguments({ triggers: { keyword: null } }), { triggers: {} });
  assert.deepEqual(normalizeWakeArguments(null), {});
});
test('normalizeWakeArguments 关键词数组保留 0 并过滤空串', () => {
  const out = normalizeWakeArguments({ triggers: { keywords: [0, ' 猫 ', '', null, '狗'] } });
  assert.deepEqual(out.triggers.keywords, ['0', '猫', '狗']);
  assert.deepEqual(normalizeWakeArguments({ triggers: { keyword: '  ' } }).triggers, {});
});
test('normalizeWakeArguments 布尔关键词给出明确拒绝与定位', () => {
  for (const value of [true, false]) {
    const error = expectArgumentError(() => normalizeWakeArguments({ triggers: { keyword: value } }, { tool: 'qq_set_wake_config' }), {
      tool: 'qq_set_wake_config',
      parameter: 'config.triggers.keyword',
      messageIncludes: ['qq_set_wake_config.config：', 'keyword/keywords 需要关键词字符串或数组；不能用布尔值开启，保留原关键词时请省略该字段'],
    });
    assert.ok(error instanceof Error);
  }
});
test('normalizeWakeArguments 模式/triggers/关键词类型非法时报带定位错误', () => {
  expectArgumentError(() => normalizeWakeArguments({ mode: 'unknown' }, { tool: 'qq_set_wake_config' }), {
    tool: 'qq_set_wake_config',
    parameter: 'config.mode',
    messageIncludes: ['qq_set_wake_config.config：mode 无效：请使用 diving（潜水/安静）或 active（活跃）'],
  });
  expectArgumentError(() => normalizeWakeArguments({ triggers: 'x' }, { tool: 'qq_set_wake_config' }), {
    parameter: 'config.triggers', messageIncludes: ['triggers 必须是对象'],
  });
  expectArgumentError(() => normalizeWakeArguments({ triggers: { keywords: 123 } }, { tool: 'qq_set_wake_config' }), {
    parameter: 'config.triggers.keywords', messageIncludes: ['keyword/keywords 需要关键词字符串或数组'],
  });
  expectArgumentError(() => normalizeWakeArguments('x', { tool: 'qq_set_wake_config' }), {
    parameter: 'config', messageIncludes: ['qq_set_wake_config.config：config 必须是对象'],
  });
});
test('triggers 内部别名冲突精确定位到 config.triggers.*', () => {
  expectArgumentError(
    () => normalizeWakeArguments({ triggers: { atMention: true, at: false } }, { tool: 'qq_set_wake_config' }),
    {
      tool: 'qq_set_wake_config',
      parameter: 'config.triggers.atMention',
      fields: ['config.triggers.atMention', 'config.triggers.at'],
      code: 'CONFLICTING_ARGUMENT',
      messageIncludes: ['qq_set_wake_config.config.triggers：', '参数 atMention 与其别名 at 冲突', 'atMention 与 at 的取值不一致'],
    },
  );
  expectArgumentError(
    () => normalizeWakeArguments({ triggers: { probability: 0, prob: false } }, { tool: 'qq_set_wake_config' }),
    { parameter: 'config.triggers.probability', code: 'CONFLICTING_ARGUMENT' },
  );
  assert.deepEqual(normalizeWakeArguments({ triggers: { probability: 0, prob: 0 } }).triggers, { probability: 0 });
});

// ── 注册期 schema 扩写（鸭子类型，不依赖 zod 安装） ─────────────────────────
function fakeNode(name, optional, description = '') {
  return {
    name,
    description,
    isOptional: () => optional,
    optional() { return fakeNode(name, true, description); },
    describe(text) { return fakeNode(name, optional, text); },
  };
}
test('prepareToolInputSchema 保留原描述、规范名可选化并派生别名', () => {
  const schema = {
    key: fakeNode('key', false, '会话 key'),
    messages: fakeNode('messages', false, '消息内容'),
  };
  const { shape, required } = prepareToolInputSchema(schema, TOOL_ARGUMENT_ALIASES.qq_send_message, 'qq_send_message');
  assert.deepEqual([...required].sort(), ['key', 'messages']);
  assert.equal(shape.key.isOptional(), true);
  assert.equal(shape.key.description, '会话 key', '规范名应保留原描述');
  assert.equal(shape.messages.isOptional(), true);
  assert.equal(shape.target.name, 'key');
  assert.equal(shape.target.isOptional(), true);
  assert.equal(shape.target.description, 'key 的别名；请只使用一种写法');
  assert.equal(shape.text.name, 'messages');
  assert.equal(shape.content.name, 'messages');
  assert.equal(schema.key.isOptional(), false, '不得修改原 schema');
});
test('prepareToolInputSchema 保留预声明的别名 schema（triggers 的 keyword 布尔兼容）', () => {
  const schema = {
    atMention: fakeNode('atMention', true, '被 @ 时唤醒'),
    nameMention: fakeNode('nameMention', true, '被叫名字时唤醒'),
    keywords: fakeNode('keywords', true, '关键词'),
    probability: fakeNode('probability', true, '概率'),
    keyword: fakeNode('keyword-bool-compat', true, 'keywords 的别名，布尔值会明确拒绝'),
  };
  const { shape, required } = prepareToolInputSchema(schema, WAKE_TRIGGER_ALIASES, 'qq_set_wake_config.triggers');
  assert.equal(required.size, 0);
  assert.equal(shape.keyword.name, 'keyword-bool-compat');
  assert.equal(shape.keyword.description, 'keywords 的别名，布尔值会明确拒绝');
  assert.equal(shape.at.name, 'atMention');
  assert.equal(shape.prob.name, 'probability');
});
test('prepareToolInputSchema 对缺失规范名/非法 schema 抛出可定位错误', () => {
  assert.throws(() => prepareToolInputSchema({}, { nope: ['alias'] }, 'qq_demo'), /qq_demo：别名配置引用了未声明的参数 nope/);
  assert.throws(() => prepareToolInputSchema([], {}, 'qq_demo'), /qq_demo：参数 schema 必须是对象/);
});

// ── 工具入参标准化入口 ──────────────────────────────────────────────────────
test('normalizeToolArguments 按工具名归并且不修改入参', () => {
  const input = { target: 'group:007', text: 'hello', force: false };
  const before = clone(input);
  const out = normalizeToolArguments('qq_send_message', input, { required: ['key', 'messages'] });
  assert.deepEqual(out, { key: 'group:7', messages: 'hello', force: false });
  assert.deepEqual(input, before);
});
test('normalizeToolArguments 必填报错带工具名与参数名', () => {
  expectArgumentError(
    () => normalizeToolArguments('qq_send_message', { key: 'group:1' }, { required: ['key', 'messages'] }),
    {
      tool: 'qq_send_message',
      parameter: 'messages',
      code: 'MISSING_ARGUMENT',
      messageIncludes: ['qq_send_message：缺少参数 messages（也可使用 message/text/content）'],
    },
  );
});
test('normalizeToolArguments 可从 schema 推导必填集合', () => {
  const schema = { key: fakeNode('key', false), messages: fakeNode('messages', false) };
  const out = normalizeToolArguments('qq_send_message', { target: 'group:3', message: 'hi' }, { schema });
  assert.deepEqual(out, { key: 'group:3', messages: 'hi' });
  expectArgumentError(
    () => normalizeToolArguments('qq_send_message', { key: 'group:3' }, { schema }),
    { tool: 'qq_send_message', parameter: 'messages', code: 'MISSING_ARGUMENT' },
  );
});
test('normalizeToolArguments 接入 qq_set_wake_config 的 config 标准化', () => {
  const input = { key: 'group:001', config: { mode: 'silent', sleepMs: 0, triggers: { at: true, keyword: 'a,b', prob: 0 } } };
  const before = clone(input);
  const out = normalizeToolArguments('qq_set_wake_config', input, { required: ['key'] });
  assert.deepEqual(out, {
    key: 'group:1',
    config: { mode: 'diving', sleepMs: 0, triggers: { atMention: true, keywords: ['a', 'b'], probability: 0 } },
  });
  assert.deepEqual(input, before);
  assert.deepEqual(normalizeToolArguments('qq_set_wake_config', { key: 'group:1', config: null }, { required: ['key'] }), { key: 'group:1' });
  expectArgumentError(
    () => normalizeToolArguments('qq_set_wake_config', { key: 'group:1', config: 'x' }, { required: ['key'] }),
    { tool: 'qq_set_wake_config', parameter: 'config', messageIncludes: ['qq_set_wake_config.config：config 必须是对象'] },
  );
  expectArgumentError(
    () => normalizeToolArguments('qq_set_wake_config', { key: 'group:1', config: { triggers: { keyword: true } } }, { required: ['key'] }),
    { tool: 'qq_set_wake_config', parameter: 'config.triggers.keyword', messageIncludes: ['qq_set_wake_config.config：'] },
  );
});
test('normalizeToolArguments 未知工具浅拷贝、非法 args 报错', () => {
  const input = { a: 1, b: false, c: 0 };
  const out = normalizeToolArguments('qq_unknown', input);
  assert.deepEqual(out, input);
  assert.notEqual(out, input);
  assert.deepEqual(normalizeToolArguments('qq_status', null), {});
  expectArgumentError(() => normalizeToolArguments('qq_send_message', ['x']), {
    tool: 'qq_send_message', messageIncludes: ['qq_send_message：参数必须是对象'],
  });
});

// ── 静态接入检查：确认注册点已改用抽出的模块 ────────────────────────────────
test('mcp-snowluma-safe.js 已接入独立模块且不再重复实现', () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/mcp-snowluma-safe.js'), 'utf8');
  assert.match(source, /from '\.\/mcp-qq-arguments\.js'/);
  assert.ok(source.includes('prepareToolInputSchema(schema ?? {}, aliases, name)'));
  assert.ok(source.includes('normalizeToolArguments(name, args, { aliases, required })'));
  assert.ok(source.includes('ArgumentNormalizationError'));
  assert.equal(source.includes('function foldArgumentAliases'), false);
  assert.equal(source.includes('function normalizeWakeArguments'), false);
  assert.equal(source.includes('const TOOL_ARGUMENT_ALIASES ='), false);
  assert.equal(source.includes('function canonicalKey'), false);
});

for (const { name, error } of failures) {
  console.error(`❌ ${name}`);
  console.error(error?.stack ?? error);
}
if (failures.length) {
  console.error(`\n${failures.length} 项失败，${passed} 项通过`);
  process.exitCode = 1;
} else {
  console.log(`✅ test-upgrade-4a: ${passed} 项离线行为回归通过`);
}
