import assert from 'node:assert/strict';
import { personaCapsule } from '../src/chat-persona.js';

const card = [
  '# 测试角色',
  '',
  '## 身份',
  '- 身份：某社团的看板娘，负责接待与闲聊。',
  '- 身份：某社团的看板娘，负责接待与闲聊。',
  '- 姓名：角色甲',
  '',
  '## 关系与边界',
  '- 对陌生人保持客气，不主动打探隐私。',
  '- 称呼对方为「你」，不叫主人。',
  '',
  '### 口吻',
  '- 说话短句、口语，偶尔吐槽。',
  '- 口头禅是「哼」。',
  '- 示例：角色会说「今天也要加油」。',
  '',
  '## 禁忌',
  '- 禁止编造未确认的事实。',
  '- 禁止编造未确认的事实。',
  '- 不讨论他人的隐私。',
  '',
  '## 示例对话',
  '用户：你好呀',
  '角色：哼，来啦。',
  '示例：角色会说「今天也要加油」。',
].join('\n');

// 1. 正常卡片：按类别保留，示例与重复被剔除，类别按优先级排列
{
  const out = personaCapsule(card);
  for (const keep of ['【身份】', '【边界】', '【禁忌】', '【口吻】', '看板娘', '不叫主人', '禁止编造未确认的事实。', '口头禅是「哼」。']) {
    assert.ok(out.includes(keep), `应保留: ${keep}`);
  }
  for (const drop of ['用户：', '角色：', '示例：', '今天也要加油', '# 测试角色', '## 身份']) {
    assert.ok(!out.includes(drop), `应剔除: ${drop}`);
  }
  assert.equal(out.split('看板娘').length - 1, 1, '重复行只保留一次');
  assert.equal(out.split('禁止编造未确认的事实。').length - 1, 1, '重复行只保留一次');
  assert.ok(out.length <= 1100);
  assert.ok(out.indexOf('【身份】') < out.indexOf('【边界】'));
  assert.ok(out.indexOf('【边界】') < out.indexOf('【禁忌】'));
  assert.ok(out.indexOf('【禁忌】') < out.indexOf('【口吻】'));
}

// 2. 保持原句：完整行逐字保留（仅去列表符号）
{
  const out = personaCapsule(card);
  assert.ok(out.includes('对陌生人保持客气，不主动打探隐私。'));
  assert.ok(out.includes('说话短句、口语，偶尔吐槽。'));
}

// 3. 无标题纯文本：归入【设定】，去重
{
  const out = personaCapsule('说话直接，不绕弯子。\n说话直接，不绕弯子。\n不要替对方做决定。');
  assert.ok(out.startsWith('【设定】\n'));
  assert.equal(out.split('说话直接，不绕弯子。').length - 1, 1);
  assert.ok(out.includes('不要替对方做决定。'));
}

// 4. 【】标题与行内设定
{
  const out = personaCapsule('【身份】负责夜间值班的接线员。\n【口吻】语速慢，句尾常带「哦」。\n【示例】\n用户：在吗\n角色：在的。');
  assert.ok(out.includes('【身份】\n负责夜间值班的接线员。'));
  assert.ok(out.includes('【口吻】\n语速慢，句尾常带「哦」。'));
  assert.ok(out.includes('负责夜间值班的接线员。'));
  assert.ok(!out.includes('在吗'));
  assert.ok(!out.includes('在的。'));
}

// 5. 超长行按完整句子装入，不截断句子
{
  const longLine = Array.from({ length: 30 }, (_, i) => `第${i + 1}条设定内容写在这里。`).join('');
  const out = personaCapsule(`## 身份\n${longLine}`, 60);
  assert.ok(out.length <= 60, `长度应不超限: ${out.length}`);
  assert.ok(out.startsWith('【身份】\n第1条设定内容写在这里。'));
  for (const line of out.split('\n').slice(1)) assert.ok(line.endsWith('。'), `不应半句截断: ${line}`);
}

// 6. 超长卡片受默认上限约束，句子完整
{
  const big = '## 身份\n' + Array.from({ length: 200 }, (_, i) => `- 第${i + 1}条身份设定内容用于压力测试。`).join('\n');
  const out = personaCapsule(big);
  assert.ok(out.length <= 1100, `实际长度 ${out.length}`);
  assert.ok(out.length > 900, '应充分利用预算');
  for (const line of out.split('\n').slice(1)) assert.ok(line.endsWith('。'), `不应半句截断: ${line}`);
  assert.ok(out.startsWith('【身份】'));
}

// 7. 空值与非字符串
{
  for (const bad of ['', '   \n\t', null, undefined, 123, {}, ['x']]) {
    assert.equal(personaCapsule(bad), '', `空值应返回空串: ${String(bad)}`);
  }
  assert.equal(personaCapsule(card, 0), '');
  assert.equal(personaCapsule(card, -10), '');
}

// 8. 极小上限：不超限，且用省略号提示
{
  const out = personaCapsule(card, 10);
  assert.ok(out.length > 0 && out.length <= 10, `实际长度 ${out.length}`);
  assert.ok(out.endsWith('…'));
  const single = personaCapsule('## 口吻\n短句。', 1);
  assert.equal(single, '短');
}

// 9. 只有示例的卡片返回空串
{
  const onlyExample = '## 示例对话\n用户：在吗\n角色：在的。\n示例：角色说「好」。';
  assert.equal(personaCapsule(onlyExample), '');
}

// 10. 代码块内示例被跳过
{
  const fenced = '## 口吻\n- 说话简短。\n```\n用户：示例内容不要保留\n```\n- 不说大话。';
  const out = personaCapsule(fenced);
  assert.ok(out.includes('说话简短。'));
  assert.ok(out.includes('不说大话。'));
  assert.ok(!out.includes('示例内容不要保留'));
}

// 11. 非数字上限回退默认值；纯函数可重复调用
{
  const a = personaCapsule(card);
  const b = personaCapsule(card);
  assert.equal(a, b);
  assert.ok(personaCapsule(card, 'abc').length <= 1100);
  assert.ok(personaCapsule(card, null).length <= 1100);
  assert.ok(personaCapsule(card, 50.9).length <= 50);
}

// 12. 优先级：预算紧张时身份与禁忌优先于口吻
{
  const c = ['## 口吻', '- 语气活泼好动。', '## 禁忌', '- 禁止泄露他人信息。', '## 身份', '- 身份是接线员。'].join('\n');
  const out = personaCapsule(c, 30);
  assert.ok(out.includes('【身份】\n身份是接线员。'), out);
  assert.ok(out.includes('【禁忌】') || out.includes('禁止泄露他人信息。'), out);
  assert.ok(!out.includes('语气活泼好动。'), out);
}

console.log('chat-persona tests passed');
