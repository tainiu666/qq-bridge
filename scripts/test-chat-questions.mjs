import assert from 'node:assert/strict';
import { pendingQuestions } from '../src/chat-questions.js';

const T0 = 1_700_000_000_000;
const NOW = T0 + 60_000;
let seq = 0;
const user = (o = {}) => ({ seq: ++seq, sender: o.sender || '群友', userId: o.userId || 'U1', text: '', time: T0 + seq * 1000, isSelf: false, isOwner: false, ...o });
const bot = (o = {}) => ({ sender: '我', isSelf: true, text: '', time: T0 + 50_000, ...o });
const ask = (o = {}) => user({ text: '明天北京天气怎么样？', address: 'self', ...o });

// 1. 只收定向问题；陈述、对别人、讨论机器人都不算；返回原始对象且不改输入
{
  const q = ask();
  const stmt = user({ text: '今天好热', address: 'self' });
  const other = user({ userId: 'U2', text: '你吃了吗？', address: 'other' });
  const disc = user({ userId: 'U3', text: '大肥鱼在吗？', address: 'discussion' });
  const input = [q, stmt, other, disc];
  const snap = JSON.stringify(input);
  const r = pendingQuestions(input, { now: NOW });
  assert.deepEqual(r, [q]);
  assert.equal(r[0], q);
  assert.equal(JSON.stringify(input), snap);
}

// 2. 别人说话不算已答；机器人无引用发言保守视为疑似已答
{
  const q = ask();
  const chat = user({ userId: 'U2', text: '哈哈哈' });
  assert.deepEqual(pendingQuestions([q, chat], { now: NOW }), [q]);
  const b = bot({ text: '好的' });
  assert.deepEqual(pendingQuestions([q, b], { now: NOW }), []);
  const bRecalled = bot({ text: '好的', recalled: true });
  assert.deepEqual(pendingQuestions([q, bRecalled], { now: NOW }), [q]);
}

// 3. 引用答复只关闭目标槽位；引用追问/同槽补充同样算答
{
  const a = ask({ userId: 'A', sender: 'A' });
  const b = ask({ userId: 'B', sender: 'B', text: '那上海呢？' });
  const ansA = bot({ inReplyToSeq: a.seq, text: '北京晴' });
  assert.deepEqual(pendingQuestions([a, b, ansA], { now: NOW }), [b]);

  const a1 = ask({ userId: 'A' });
  const f = ask({ userId: 'A', text: '那上海呢？', previousBySender: a1.seq });
  const ansF = bot({ inReplyToSeq: f.seq, text: '上海雨' });
  assert.deepEqual(pendingQuestions([a1, f, ansF], { now: NOW }), []);

  const s1 = ask({ userId: 'A' });
  const add = user({ userId: 'A', text: '还有后天', address: 'self' });
  const ansAdd = bot({ inReplyToSeq: add.seq, text: '后天阴' });
  assert.deepEqual(pendingQuestions([s1, add, ansAdd], { now: NOW }), []);

  const u1 = ask({ userId: 'A' });
  const u2 = ask({ userId: 'B' });
  const ansOther = bot({ inReplyToSeq: u2.seq });
  assert.deepEqual(pendingQuestions([u1, u2, ansOther], { now: NOW }), [u1]);
}

// 4. 撤回问题排除；撤回的答复不算答
{
  assert.deepEqual(pendingQuestions([ask({ recalled: true })], { now: NOW }), []);
  const q = ask();
  const ans = bot({ inReplyToSeq: q.seq, recalled: true });
  assert.deepEqual(pendingQuestions([q, ans], { now: NOW }), [q]);
}

// 5. 拒绝与改口取消；取消后带问号的新请求重新开槽
{
  const a = ask({ userId: 'A' });
  const declined = user({ userId: 'A', text: '没问你，别回了', address: 'declined' });
  assert.deepEqual(pendingQuestions([a, declined], { now: NOW }), []);

  const b = ask({ userId: 'B' });
  const cancel = user({ userId: 'B', text: '算了，不用了' });
  assert.deepEqual(pendingQuestions([b, cancel], { now: NOW }), []);

  const c = ask({ userId: 'C', text: '帮我查北京天气' });
  const change = user({ userId: 'C', text: '不用查北京了，查上海天气？', address: 'self' });
  assert.deepEqual(pendingQuestions([c, change], { now: NOW }), [change]);

  const d = ask({ userId: 'D' });
  const cancelNoAsk = user({ userId: 'D', text: '不用查了' });
  assert.deepEqual(pendingQuestions([d, cancelNoAsk], { now: NOW }), []);
}

// 6. 超时排除；缺省 now 时也可用
{
  const old = ask({ time: NOW - 11 * 60 * 1000 });
  const fresh = ask({ userId: 'U2', time: NOW - 9 * 60 * 1000 });
  assert.deepEqual(pendingQuestions([old, fresh], { now: NOW }), [fresh]);
  assert.equal(Array.isArray(pendingQuestions([ask()])), true);
}

// 7. 同人追问合并为一条（保留最新原消息），机器人答过之后的新问题单独算
{
  const a1 = ask({ userId: 'A', text: '在吗？' });
  const a2 = ask({ userId: 'A', text: '帮我画只猫', address: 'self' });
  const r = pendingQuestions([a1, a2], { now: NOW });
  assert.deepEqual(r, [a2]);
  assert.equal(r[0], a2);

  const b1 = ask({ userId: 'B', text: '帮我画只狗' });
  const ans = bot({ inReplyToSeq: b1.seq, text: '画好了' });
  const b2 = ask({ userId: 'B', text: '再画只猫？' });
  assert.deepEqual(pendingQuestions([b1, ans, b2], { now: NOW }), [b2]);

  // 追问被撤回后，前一条问题仍在槽位中
  const c1 = ask({ userId: 'C', text: '在吗？' });
  const c2 = ask({ userId: 'C', text: '帮我画只猫', recalled: true });
  assert.deepEqual(pendingQuestions([c1, c2], { now: NOW }), [c1]);
}

// 8. 多人公平：按最早待答时间排序；追问不插队；limit 生效
{
  const a = ask({ userId: 'A', sender: 'A', time: T0 + 1000 });
  const b = ask({ userId: 'B', sender: 'B', time: T0 + 2000 });
  const c = ask({ userId: 'C', sender: 'C', time: T0 + 3000 });
  const a2 = ask({ userId: 'A', sender: 'A', text: '那明天呢？', time: T0 + 4000 });
  assert.deepEqual(pendingQuestions([a, b, c, a2], { now: NOW }), [a2, b, c]);
  assert.deepEqual(pendingQuestions([a, b, c, a2], { now: NOW, limit: 2 }), [a2, b]);
  assert.deepEqual(pendingQuestions([a, b, c], { now: NOW, limit: 0 }), []);
  const many = ['A', 'B', 'C', 'D', 'E'].map((id, i) => ask({ userId: id, sender: id, time: T0 + (i + 1) * 1000 }));
  assert.equal(pendingQuestions(many, { now: NOW }).length, 4);
}

// 9. owner 布尔严格限定槽位
{
  const own = ask({ userId: 'OWNER', sender: '爸爸', isOwner: true, time: T0 + 1000 });
  const other = ask({ userId: 'U9', sender: '群友', time: T0 + 2000 });
  assert.deepEqual(pendingQuestions([own, other], { now: NOW }), [own, other]);
  assert.deepEqual(pendingQuestions([own, other], { now: NOW, owner: true }), [own]);
  assert.deepEqual(pendingQuestions([own, other], { now: NOW, owner: false }), [other]);
}

// 10. 引用机器人的消息 / quoteTargetIsSelf 的定向问题；引用非机器人消息不算定向
{
  const bseq = bot({ seq: 9000, text: '上图' });
  const quoteBot = user({ userId: 'Q1', text: '这个怎么弄？', quoteTargetIsSelf: true });
  const replySelf = user({ userId: 'Q2', text: '什么时候发？', replyToSeq: 9000 });
  assert.deepEqual(pendingQuestions([bseq, quoteBot, replySelf], { now: NOW }), [quoteBot, replySelf]);

  const plain = user({ seq: 8000, userId: 'X', text: '今天吃啥' });
  const notDirected = user({ userId: 'Q3', text: '你吃了吗？', replyToSeq: 8000 });
  assert.deepEqual(pendingQuestions([plain, notDirected], { now: NOW }), []);
}

// 11. 空输入与非数组
{
  assert.deepEqual(pendingQuestions([], { now: NOW }), []);
  assert.deepEqual(pendingQuestions(undefined, { now: NOW }), []);
  assert.deepEqual(pendingQuestions(null), []);
}

console.log('chat-questions tests: all passed');
