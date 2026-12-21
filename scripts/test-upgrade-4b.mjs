#!/usr/bin/env node
// comfy_draw LoRA 规范化与目录匹配回归（纯离线，仅内置模块 + 合成数据）。
// 不导入 mcp-comfy.js（它会连接 stdio）；只读取其源码做接线断言。
// 不读真实配置/状态文件、不联网、不拉起服务、不出图。
// 用法：node scripts/test-upgrade-4b.mjs [--verbose]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  LORA_WEIGHT_NOTICE_MIN, LORA_WEIGHT_NOTICE_MAX,
  loraBaseName, matchLoraRow, normalizeLoraName, normalizeLoraWeight, normalizeLoras,
  parseLoraList, parseLoraPrompt, resolveLoraRow, selectLoras,
} from '../src/mcp-comfy-options.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const VERBOSE = process.argv.includes('--verbose');

let passed = 0;
const failures = [];

function check(name, fn) {
  try {
    fn();
    passed += 1;
    if (VERBOSE) console.log('  ok   ' + name);
  } catch (error) {
    failures.push({ name, error: String(error?.message ?? error) });
    console.log('  FAIL ' + name + '\n       ' + String(error?.message ?? error).split('\n').join('\n       '));
  }
}

function eq(actual, expected, what) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error((what || '值') + ' 期望 ' + e + '，实际 ' + a);
}

function ok(cond, msg) {
  if (!cond) throw new Error(msg || '断言失败');
}

function matches(errors, re, what) {
  ok(Array.isArray(errors) && errors.some(line => re.test(line)),
    (what || '错误') + ' 未命中 ' + String(re) + '：' + JSON.stringify(errors));
}

const ROWS = [
  { name: 'characters/miku.safetensors', label: '初音未来', aliases: ['miku', 'hatsune miku'],
    identity_tags: ['teal twintails'], recommended_weight: 0.8, baseKind: 'illustrious' },
  { name: 'styles/water.safetensors', label: '水彩', aliases: ['watercolor'], baseKind: 'illustrious' },
  { name: 'characters/sub/rin.safetensors', label: '镜音铃', aliases: ['rin'], baseKind: 'illustrious' },
];

const NESTED = [
  { name: 'characters/hero/rin.safetensors', label: '角色铃' },
  { name: 'styles/hero/rin.safetensors', label: '风格铃' },
];

// ---- 1. 名称归一与嵌套目录 ------------------------------------------------
check('名称归一：去扩展名、统一斜杠、忽略大小写，保留目录层级', () => {
  eq(normalizeLoraName(' Characters\\Sub\\Miku.SAFETENSORS '), 'characters/sub/miku', '反斜杠与大写');
  eq(normalizeLoraName('./characters//sub/miku.safetensors'), 'characters/sub/miku', '点斜杠与重复斜杠');
  eq(normalizeLoraName('characters\\sub/miku'), 'characters/sub/miku', '混用斜杠');
  eq(loraBaseName('characters/sub/miku.safetensors'), 'miku', 'basename');
  eq(normalizeLoraName(''), '', '空串');
  eq(normalizeLoraName(null), '', 'null');
});

// ---- 2. prompt 前缀抽取（兼容合法旧输入） ---------------------------------
check('旧前缀：单条 lora:文件名:权重 抽出并清理提示词', () => {
  const r = parseLoraPrompt('lora:characters/miku.safetensors:0.8, 1girl, smile');
  eq(r.errors, [], '无错误');
  eq(r.loras, [['characters/miku.safetensors', 0.8]], '抽出项');
  eq(r.prompt, '1girl, smile', '剩余提示词');
});

check('旧前缀：正负号/大小写/前导小数/嵌套目录/多条相邻', () => {
  const r = parseLoraPrompt('LoRA:styles/water:+1.25, lora:chars\\a:-0.5, .5, 1girl');
  eq(r.errors, [], '无错误');
  eq(r.loras, [['styles/water', 1.25], ['chars\\a', -0.5]], '保留嵌套名称与负数');
  eq(r.prompt, '.5, 1girl', '清理残留分隔符');
  const adjacent = parseLoraPrompt('lora:a.safetensors:0.8,lora:b.safetensors:0.6,portrait');
  eq(adjacent.errors, [], '相邻无错');
  eq(adjacent.loras, [['a.safetensors', 0.8], ['b.safetensors', 0.6]], '相邻两条');
  eq(adjacent.prompt, 'portrait', '相邻清理');
  const mid = parseLoraPrompt('1girl, lora:characters/miku.safetensors:0.8，smile');
  eq(mid.errors, [], '中文逗号无错');
  eq(mid.loras, [['characters/miku.safetensors', 0.8]], '中文逗号后抽出');
  eq(mid.prompt, '1girl, smile', '中文逗号衔接清理');
});

check('无前缀提示词保持原格式（只 trim），不误伤 flora: 之类普通文本', () => {
  eq(parseLoraPrompt(' 1girl, smile, ').prompt, '1girl, smile,', '尾部逗号保留');
  const r = parseLoraPrompt('flora:bar:0.8, 1girl');
  eq(r.errors, [], '无错误');
  eq(r.loras, [], '不抽出');
  eq(r.prompt, 'flora:bar:0.8, 1girl', '原样保留');
});

check('只有前缀没有画面：抽出后 prompt 为空（由调用方报缺描述）', () => {
  const r = parseLoraPrompt('lora:foo:0.8');
  eq(r.errors, [], '无错误');
  eq(r.loras, [['foo', 0.8]], '照常抽出');
  eq(r.prompt, '', '空提示词');
});

// ---- 3. prompt 非法权重与残缺前缀反馈 -------------------------------------
check('prompt 权重校验：拒绝非数字/非有限/残缺前缀，不拒绝合法有限值', () => {
  matches(parseLoraPrompt('lora:foo:abc, 1girl').errors, /lora:foo.*不是合法数字/, 'abc');
  matches(parseLoraPrompt('lora:foo:1.2.3, 1girl').errors, /不是合法数字/, '1.2.3');
  matches(parseLoraPrompt('lora:foo:Infinity, 1girl').errors, /不是合法数字/, 'Infinity');
  matches(parseLoraPrompt('lora:foo:NaN, 1girl').errors, /不是合法数字/, 'NaN');
  matches(parseLoraPrompt('lora:foo:1e999, 1girl').errors, /不是有限数字/, '1e999');
  matches(parseLoraPrompt('lora:foo:, 1girl').errors, /格式不完整/, '空权重');
  matches(parseLoraPrompt('lora:foo, 1girl').errors, /格式不完整/, '缺权重');
  matches(parseLoraPrompt('lora::0.8, 1girl').errors, /格式不完整/, '缺文件名');
  const accepted = parseLoraPrompt('lora:foo:2.5, 1girl, lora:bar:999, lora:baz:-3');
  eq(accepted.errors, [], '有限超常值不拒绝');
  eq(accepted.loras, [['foo', 2.5], ['bar', 999], ['baz', -3]], '原值抽出');
  eq(accepted.prompt, '1girl', '提示词清理');
  const bad = parseLoraPrompt('lora:foo:abc, 1girl');
  eq(bad.loras, [], '非法项不进入 loras');
});

// ---- 4. loras 列表规范化 --------------------------------------------------
check('loras 列表：字符串/对象/权重 0/null/数字串/空串跳过', () => {
  const r = parseLoraList([
    'characters/miku.safetensors:0.8',
    ' styles\\water : +1.5 ',
    'rin',
    '',
    { name: ' 水彩 ', weight: 0 },
    { name: 'no-weight' },
    { name: 'str-weight', weight: '0.6' },
    { name: 'null-weight', weight: null },
  ]);
  eq(r.errors, [], '无错误');
  eq(r.entries, [
    { name: 'characters/miku.safetensors', weight: 0.8 },
    { name: 'styles\\water', weight: 1.5 },
    { name: 'rin', weight: null },
    { name: '水彩', weight: 0 },
    { name: 'no-weight', weight: null },
    { name: 'str-weight', weight: 0.6 },
    { name: 'null-weight', weight: null },
  ], '列表结果');
  eq(parseLoraList(['', '   ']).entries, [], '纯空串跳过');
  eq(parseLoraList(null).errors, [], 'undefined/null 视作未传');
});

check('loras 列表非法项：清晰错误且不产生条目', () => {
  const cases = [
    [['foo:abc'], /loras\[0\].*foo.*不是合法数字/],
    [['foo:'], /权重为空/],
    [['foo:1.2.3'], /不是合法数字/],
    [['a:b:0.8'], /名称不能包含冒号/],
    [[':0.8'], /缺少 LoRA 名称/],
    [[{ name: 'x', weight: NaN }], /loras\[0\].*weight.*有限数字.*NaN/],
    [[{ name: 'x', weight: Infinity }], /有限数字.*Infinity/],
    [[{ name: 'x', weight: 'abc' }], /weight.*有限数字/],
    [[{ name: 'x', weight: true }], /有限数字.*true/],
    [[{ name: '  ', weight: 0.5 }], /缺少 LoRA 名称/],
    [[{ name: 'x', weight: '' }], /weight 不能为空/],
    [[123], /必须是文件名字符串/],
    [[null], /必须是文件名字符串/],
  ];
  for (const [input, re] of cases) {
    const r = parseLoraList(input);
    eq(r.entries, [], JSON.stringify(input) + ' 不应产生条目');
    matches(r.errors, re, JSON.stringify(input));
  }
  const wide = parseLoraList(['foo:2.5', 'bar:999', 'baz:-3']);
  eq(wide.errors, [], '有限超常值不拒绝');
  eq(wide.entries.map(x => x.weight), [2.5, 999, -3], '原值保留');
  const notArray = parseLoraList('foo');
  eq(notArray.entries, [], '非数组无条目');
  matches(notArray.errors, /必须是数组/, '非数组');
});

check('normalizeLoras：前缀在前、列表在后，错误一并收集', () => {
  const combo = normalizeLoras({
    prompt: 'lora:characters/miku.safetensors:0.8, 1girl, lora:styles/water:0.5',
    loras: [{ name: 'rin', weight: 0.4 }],
  });
  eq(combo.errors, [], '无错误');
  eq(combo.prompt, '1girl', '剩余提示词');
  eq(combo.loras, [
    ['characters/miku.safetensors', 0.8],
    ['styles/water', 0.5],
    ['rin', 0.4],
  ], '抽出顺序：前缀先于列表');
  const bad = normalizeLoras({ prompt: 'lora:foo:abc, 1girl', loras: [{ name: 'x', weight: NaN }] });
  eq(bad.errors.length, 2, '两处错误');
  matches(bad.errors, /lora:foo.*不是合法数字/, '前缀错误');
  matches(bad.errors, /loras\[0\].*weight.*有限数字.*NaN/, '列表错误');
  eq(normalizeLoras().errors, [], '无参不报错');
});

check('旧 normalizeLoraWeight 重导出语义不变', () => {
  eq(normalizeLoraWeight('0.8'), 0.8, '数字串转数字');
  eq(normalizeLoraWeight('abc'), 'abc', '非数字原样');
  eq(normalizeLoraWeight(0.5), 0.5, '数字原样');
  eq(normalizeLoraWeight(null), null, 'null 原样');
});

// ---- 5. 目录匹配 -----------------------------------------------------------
check('精确/嵌套/basename/目录后缀都命中同一行，且返回原行引用', () => {
  const full = resolveLoraRow('characters/miku', ROWS);
  eq(full.status, 'exact', '完整路径精确');
  ok(full.row === ROWS[0], '返回原行引用');
  eq(matchLoraRow('characters/miku.safetensors', ROWS), ROWS[0], '旧 matchLoraRow 兼容');
  const base = resolveLoraRow('MIKU.SafeTensors', ROWS);
  eq(base.status, 'path', 'basename 匹配');
  ok(base.row === ROWS[0], 'basename 命中');
  eq(resolveLoraRow('characters\\sub\\rin', ROWS).row, ROWS[2], '反斜杠完整路径');
  eq(resolveLoraRow('sub/rin', ROWS).row, ROWS[2], '目录后缀');
  eq(resolveLoraRow('rin', ROWS).row, ROWS[2], '嵌套文件只给 basename');
});

check('别名/标签精确命中；直接文件名优先于别名', () => {
  const aliasRows = [{ name: 'x/foo.safetensors', label: '中文别名', aliases: ['nick'] }];
  eq(resolveLoraRow('中文别名', aliasRows).status, 'alias', '标签');
  eq(resolveLoraRow('NICK', aliasRows).row, aliasRows[0], '别名忽略大小写');
  const mixed = [
    { name: 'dir/foo.safetensors' },
    { name: 'other.safetensors', label: 'foo' },
  ];
  const hit = resolveLoraRow('foo', mixed);
  eq(hit.status, 'path', 'basename 优先');
  eq(hit.row.name, 'dir/foo.safetensors', '选真实文件名');
});

check('同名歧义：basename/目录后缀/别名多命中都判歧义并列出候选', () => {
  const same = resolveLoraRow('rin', NESTED);
  eq(same.status, 'ambiguous', '状态');
  eq(same.row, null, '不悄悄选行');
  eq(same.matches.length, 2, '候选数');
  ok(same.message.includes('characters/hero/rin.safetensors'), '列出第一条：' + same.message);
  ok(same.message.includes('styles/hero/rin.safetensors'), '列出第二条：' + same.message);
  ok(/完整文件名|带目录/.test(same.message), '提示写完整路径');
  eq(matchLoraRow('rin', NESTED), null, '旧接口歧义仍返回 null');
  const sufRows = [
    { name: 'a/hero/rin.safetensors' },
    { name: 'b/hero/rin.safetensors' },
  ];
  const suf = resolveLoraRow('hero/rin', sufRows);
  eq(suf.status, 'ambiguous', '目录后缀歧义');
  eq(suf.matches.length, 2, '后缀候选数');
  const full = resolveLoraRow('characters/hero/rin', NESTED);
  eq(full.status, 'exact', '完整路径可消歧');
  eq(full.row, NESTED[0], '选对行');
});

check('别名多命中立即判歧义，不回退到子串误选；候选过多时截断计数', () => {
  const aliasAmb = [
    { name: 'z/alpha.safetensors', label: '同名', aliases: ['shared'] },
    { name: 'z/beta.safetensors', aliases: ['shared'] },
    { name: 'z/shared_extra_gamma.safetensors' },
  ];
  const hit = resolveLoraRow('shared', aliasAmb);
  eq(hit.status, 'ambiguous', '别名歧义');
  eq(hit.matches.length, 2, '不回退到能唯一命中的子串行');
  ok(hit.message.includes('z/alpha.safetensors') && hit.message.includes('z/beta.safetensors'), hit.message);
  const many = Array.from({ length: 6 }, (_, i) => ({ name: 'folder' + i + '/same.safetensors' }));
  const cap = resolveLoraRow('same', many);
  eq(cap.status, 'ambiguous', '多条');
  eq(cap.matches.length, 6, '候选数');
  ok(cap.message.includes('等 6 条'), '截断计数：' + cap.message);
});

check('唯一子串模糊匹配保留；多条子串判歧义；缺失/空名/无目录语义不变', () => {
  const fuzzyRow = [{ name: 'characters/foo_v2.safetensors', label: 'foo v2' }];
  const f = resolveLoraRow('foo_v', fuzzyRow);
  eq(f.status, 'fuzzy', '唯一子串兼容旧模糊匹配');
  eq(f.row, fuzzyRow[0], '命中原行');
  const f2 = resolveLoraRow('foo_v', [
    { name: 'a/foo_v2.safetensors' },
    { name: 'a/foo_v3.safetensors' },
  ]);
  eq(f2.status, 'ambiguous', '多条子串歧义');
  eq(f2.row, null, '歧义无行');
  const miss = resolveLoraRow('zzz', ROWS);
  eq(miss.status, 'missing', '缺失');
  eq(miss.row, null, '缺失无行');
  ok(miss.message.includes('没有找到'), miss.message);
  eq(resolveLoraRow('  ', ROWS).status, 'empty', '空名称');
  const emptyRows = resolveLoraRow('miku', []);
  eq(emptyRows.status, 'unavailable', '目录为空');
  eq(emptyRows.row, null, '目录为空不猜行');
  eq(resolveLoraRow('miku', null).status, 'unavailable', 'rows 为 null 不崩');
});

// ---- 6. 选中解析与规格生成 -------------------------------------------------
check('selectLoras：生成规格、保留未匹配原名、缺失只记提示不报错', () => {
  const picked = selectLoras([
    ['miku', 0.8],
    ['styles/water', null],
    ['characters/sub/rin', 0],
    ['ghost', 0.5],
  ], ROWS);
  eq(picked.errors, [], '无错误');
  eq(picked.selected.map(x => x.spec), [
    'characters/miku.safetensors:0.8',
    'styles/water.safetensors',
    'characters/sub/rin.safetensors:0',
    'ghost:0.5',
  ], '规格字符串');
  eq(picked.selected.map(x => x.match), ['path', 'exact', 'exact', 'missing'], '匹配来源');
  ok(picked.selected[0].row === ROWS[0], '保留 row 供身份/调参使用');
  eq(picked.selected[3].row, null, '未匹配 row 为 null');
  eq(picked.notes.length, 1, '缺失提示');
  ok(picked.notes[0].includes('ghost'), picked.notes[0]);
  const noRows = selectLoras([['miku', 0.8]], []);
  eq(noRows.errors, [], '目录不可用时不报错');
  eq(noRows.notes, [], '目录不可用时不加缺失提示');
  eq(noRows.selected[0].spec, 'miku:0.8', '沿用原名与权重');
  eq(noRows.selected[0].match, 'unavailable', '标记目录不可用');
  const objectEntries = selectLoras([{ name: 'miku', weight: 0.7 }], ROWS);
  eq(objectEntries.selected[0].spec, 'characters/miku.safetensors:0.7', '对象条目');
  const strWeight = selectLoras([['miku', '1.2']], ROWS);
  eq(strWeight.errors, [], '数字串权重');
  eq(strWeight.selected[0].weight, 1.2, '数字串转数字');
});

check('selectLoras：歧义/非法权重进 errors，其余条目照常产出', () => {
  const amb = selectLoras([['rin', 0.5]], NESTED);
  eq(amb.selected, [], '歧义不产出');
  matches(amb.errors, /匹配到多条同名记录.*characters\/hero\/rin\.safetensors.*styles\/hero\/rin\.safetensors/, '歧义信息');
  const mixedRows = [{ name: 'characters/miku.safetensors' }, ...NESTED];
  const mixed = selectLoras([['miku', 0.8], ['rin', 0.5]], mixedRows);
  eq(mixed.selected.length, 1, '无歧义条目保留');
  eq(mixed.selected[0].name, 'miku', '保留的是 miku');
  eq(mixed.errors.length, 1, '歧义报一条');
  matches(selectLoras([['miku', NaN]], ROWS).errors, /loras\[0\].*weight.*有限数字.*NaN/, 'NaN');
  matches(selectLoras([['miku', Infinity]], ROWS).errors, /有限数字.*Infinity/, '无穷');
  matches(selectLoras([['miku', true]], ROWS).errors, /有限数字.*true/, '布尔权重');
  matches(selectLoras([['', 0.8]], ROWS).errors, /缺少 LoRA 名称/, '空名称');
  matches(selectLoras([null], ROWS).errors, /必须是 \[名称, 权重\]/, '非法条目');
});

// ---- 7. 接入实际绘图路径 + 纯离线静态约束 --------------------------------
const OPTIONS_SOURCE = fs.readFileSync(path.join(ROOT, 'src', 'mcp-comfy-options.js'), 'utf8');
const MCP_SOURCE = fs.readFileSync(path.join(ROOT, 'src', 'mcp-comfy.js'), 'utf8');

check('规范化模块纯离线：不联网、不读配置/环境、不起子进程', () => {
  ok(!/node:(?:http|https|net|child_process|dgram|dns)/.test(OPTIONS_SOURCE), '不应引入网络/进程模块');
  ok(!/\bfetch\s*\(|process\.env|readFileSync|writeFileSync/.test(OPTIONS_SOURCE), '不应读环境/文件或联网');
  ok(OPTIONS_SOURCE.includes("from './draw-tuning.js'"), '只复用冻结的纯函数模块');
});

check('mcp-comfy.js 已切到独立模块，comfy_draw 实际路径拦截规范化/匹配错误', () => {
  ok(/import\s*\{[^}]*\bnormalizeLoras\b[^}]*\bselectLoras\b[^}]*\}\s*from\s*['"]\.\/mcp-comfy-options\.js['"]/.test(MCP_SOURCE), '缺少模块导入');
  ok(!/function\s+matchLoraRow\s*\(/.test(MCP_SOURCE), '旧本地 matchLoraRow 仍存在');
  ok(!/normalizeLoraWeight\s*\(/.test(MCP_SOURCE), '旧权重规范化调用仍存在');
  ok(MCP_SOURCE.includes('normalizeLoras({ prompt: input.prompt, loras: input.loras })'), 'handler 未用 normalizeLoras');
  ok(MCP_SOURCE.includes('if (normalizedLoras.errors.length) return'), '规范化错误未拦截');
  ok(MCP_SOURCE.includes('selectLoras(loras, rows)'), 'handler 未用 selectLoras');
  ok(MCP_SOURCE.includes('if (picked.errors.length) return'), '匹配错误未拦截');
  ok(MCP_SOURCE.includes('const loraSpecs = selected.map(({ spec }) => spec);'), 'loraSpecs 未用解析结果');
  ok(MCP_SOURCE.includes('const selected = picked.selected;'), 'selected 未用匹配结果');
});

check('不自行收紧已有合法权重：2.5/999/-3 保留原值，只给 notes 提醒；NaN/无穷仍拒绝', () => {
  eq([LORA_WEIGHT_NOTICE_MIN, LORA_WEIGHT_NOTICE_MAX], [-2, 2], '提醒阈值');
  const list = parseLoraList(['foo:2.5', 'bar:999', 'baz:-3']);
  eq(list.errors, [], '有限权重全部合法');
  eq(list.entries.map(x => x.weight), [2.5, 999, -3], '原值保留');
  const picked = selectLoras([['miku', 2.5], ['styles/water', 0.8]], ROWS);
  eq(picked.errors, [], '2.5 不被拒绝');
  eq(picked.selected.map(x => x.spec), ['characters/miku.safetensors:2.5', 'styles/water.safetensors:0.8'], '2.5 原值进入规格');
  eq(picked.notes.length, 1, '只有超常值有提醒');
  ok(picked.notes[0].includes('2.5') && picked.notes[0].includes('原值保留'), picked.notes[0]);
  const wide = selectLoras([['miku', 999]], ROWS);
  eq(wide.errors, [], '999 不报错');
  eq(wide.selected[0].spec, 'characters/miku.safetensors:999', '999 保留');
  eq(wide.notes.length, 1, '999 有提醒');
  const objWide = parseLoraList([{ name: 'x', weight: 2.5 }]);
  eq(objWide.errors, [], '对象权重 2.5 合法');
  eq(objWide.entries[0].weight, 2.5, '对象权重原值');
  matches(parseLoraList(['foo:NaN']).errors, /不是合法数字/, 'NaN 文本');
  matches(parseLoraPrompt('lora:foo:Infinity').errors, /不是合法数字/, 'Infinity 文本');
  matches(parseLoraList([{ name: 'x', weight: Infinity }]).errors, /有限数字.*Infinity/, '对象无穷');
  matches(parseLoraList([{ name: 'x', weight: NaN }]).errors, /有限数字.*NaN/, '对象 NaN');
});

console.log('test-upgrade-4b: ' + passed + ' passed, ' + failures.length + ' failed');
if (failures.length) {
  for (const f of failures) console.log(' - ' + f.name + ': ' + f.error);
  process.exitCode = 1;
}
