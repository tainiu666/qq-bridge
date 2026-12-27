import assert from 'node:assert/strict';
import { empathyHint } from '../src/chat-empathy.js';

const now = 1_800_000_000_000;
const msg = (over = {}) => ({ userId: 'u1', seq: 1, time: now - 5 * 60_000, plain: '', ...over });
const hint = (message, extra = {}) => empathyHint({ message, now, ...extra });
const okHint = (text) => {
  assert.equal(typeof text, 'string');
  assert.ok([...text].length > 0 && [...text].length <= 135, `length: ${[...text].length}`);
  assert.match(text, /[\u4e00-\u9fff]/u);
  return text;
};

// 1. 四类基本语气 + 情绪求助混合
assert.match(okHint(hint('今天被老板骂了，好委屈，我真的撑不住了')), /倾诉/u);
assert.match(okHint(hint('这道报错怎么解决？认真求助')), /认真求助/u);
assert.match(okHint(hint('早上好，今天天气不错')), /闲聊/u);
assert.match(okHint(hint('要不要一起吃饭')), /闲聊/u);
assert.match(okHint(hint('今天好开心~')), /闲聊/u);
assert.match(okHint(hint('笑死，这个抽象梗我能玩一年')), /玩梗/u);
assert.match(okHint(hint('hahaha')), /玩梗/u);
assert.match(okHint(hint('我真的好难过，可是现在该怎么办')), /情绪.*求助|求助/u);
// 紧急情绪优先于玩笑/闲聊，且给安全承接
assert.match(okHint(hint('哈哈我活不下去了')), /自伤|轻生|安全/u);
assert.match(okHint(hint('我想死', { kind: '玩梗' })), /自伤|轻生|安全/u);

// 2. 不复述原文（提示只描述回应方式）
{
  const original = '今天被老板骂了，好委屈，我真的撑不住了';
  const out = hint(original);
  assert.doesNotMatch(out, /老板|委屈|撑不住/u);
  assert.ok(!out.includes(original));
}

// 3. 拒绝不纠缠，且优先于未说完等信号
for (const text of ['不用回了，别烦我', '算了不说了', '闭嘴', '没问你', '停一下别继续了']) {
  assert.match(okHint(hint(text)), /拒绝|收住|不追问|不纠缠/u);
}
assert.match(okHint(hint('别问了……', { kind: 'refusal' })), /不追问|不纠缠/u);

// 4. 未说完自然续接：省略号、连接词、未闭合引号、明确 kind
for (const text of ['我跟你讲，今天其实……', '然后就是', '因为', '我想说“其实', '我跟你说']) {
  assert.match(okHint(hint(text)), /没说完|补充/u);
}
assert.match(okHint(hint('真的很难受，但是', {})), /没说完|补充/u);
assert.match(okHint(hint('完整的一句话', { kind: 'unfinished' })), /没说完|补充/u);
assert.equal(hint('我跟你讲，今天其实……'), hint('我跟你讲，今天其实……'));

// 5. 同一人最近情绪连续性：同 ID 延续；换人、换题、已恢复、过时不串联
const sadRecent = [msg({ userId: 'u1', seq: 1, plain: '最近真的好累，压力好大' })];
{
  const out = okHint(hint('帮我看看这个报错怎么办', { recent: sadRecent }));
  assert.match(out, /同一人|延续关心/u);
  assert.match(out, /认真求助/u);
  const other = okHint(hint('帮我看看这个报错怎么办', { recent: sadRecent, userId: 'u2' }));
  assert.doesNotMatch(other, /同一人|延续关心/u);
  const switched = okHint(hint('换个话题，帮我看看这个报错怎么办', { recent: sadRecent, userId: 'u1' }));
  assert.doesNotMatch(switched, /同一人|延续关心/u);
  const resolvedRecent = [msg({ userId: 'u1', seq: 1, plain: '已经好多了，没事了' })];
  assert.doesNotMatch(okHint(hint('帮我看看这个报错怎么办', { recent: resolvedRecent, userId: 'u1' })), /同一人|延续关心/u);
  const oldRecent = [msg({ userId: 'u1', seq: 1, time: now - 2 * 60 * 60_000, plain: '最近真的好累，压力好大' })];
  assert.doesNotMatch(okHint(hint('帮我看看这个报错怎么办', { recent: oldRecent, userId: 'u1' })), /同一人|延续关心/u);
  const light = okHint(hint('哈哈哈这个梗太抽象了', { recent: sadRecent, userId: 'u1' }));
  assert.match(light, /同一人|当下话题/u);
  assert.match(light, /不追问|不说教/u);
}
{
  const current = msg({ userId: 'u1', seq: 2, plain: '还是很难受，想哭' });
  const out = okHint(empathyHint({ message: current, recent: [...sadRecent, current], now }));
  assert.match(out, /同一人|延续关心/u);
  assert.match(out, /倾诉/u);
}
{
  const recent = [msg({ userId: 'u1', seq: 1, plain: '今天好累' })];
  assert.doesNotMatch(okHint(hint('我也有点难受', { recent, userId: 'u2' })), /同一人/u);
}

// 6. kind 覆盖低把握文本，但紧急情绪与拒绝不被玩笑覆盖
assert.match(okHint(hint('啊这', { kind: '玩梗' })), /玩梗/u);
assert.match(okHint(hint('这个怎么选', { kind: '认真求助' })), /认真求助/u);
assert.match(okHint(hint('不想说', { kind: 'chat' })), /不追问|不纠缠/u);

// 7. 无把握返回空串：空输入、纯符号、单语气词、乱码
for (const bad of ['', '   ', '？？？', '😂😂', '嗯', '哦', '嗯嗯', '哦哦', '好的', 'asdfgh', '...', null, undefined]) {
  assert.equal(empathyHint({ message: bad, now }), '');
}
assert.equal(empathyHint(), '');
assert.equal(empathyHint({ message: '', kind: 'chat', recent: sadRecent, now }), '');

// 8. 纯函数与输出上限：冻结输入不变，输出稳定且 <=135 字
{
  const recent = Object.freeze([Object.freeze(msg({ userId: 'u1', plain: '最近真的好累，压力好大' }))]);
  const args = Object.freeze({ recent, message: '还是很难受，想哭', kind: '', now });
  const a = empathyHint(args);
  const b = empathyHint(args);
  assert.equal(a, b);
  okHint(a);
  assert.ok([...a].length <= 135);
}

console.log('chat-empathy tests passed');
