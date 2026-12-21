// 夜煞 · analyzeMeaning 离线合成测试（不读写状态、不启动桥接）
import assert from 'node:assert/strict';
import { analyzeMeaning, EMPATHY_TAGS, HINT_INTENTS } from '../src/emotion/semantics.js';
import { appraise, DEFAULT_EMOTION } from '../src/emotion.js';

let passed = 0;
const failures = [];

function test(name, fn) {
  try {
    fn();
    passed++;
  } catch (err) {
    failures.push({ name, message: err && err.message ? err.message : String(err) });
  }
}

function analyze(text, extra = {}) {
  return analyzeMeaning({ text, targeted: true, ...extra });
}

function eventsOf(result, targeted = true) {
  const input = { text: result.text, targeted, addressedToSelf: targeted };
  return appraise(input, {...DEFAULT_EMOTION,mode:'legacy'}, { affinity: 0 }).events.map((e) => e.id);
}

function noEvents(result) {
  assert.deepEqual(eventsOf(result), [], '不应产生任何旧 appraise 事件，text=' + JSON.stringify(result.text));
}

// ---- 形状、纯函数、字段约束
test('返回结构完整且类型正确', () => {
  for (const text of ['', '你好', '你真蠢', '今天好累', '我没说你真蠢']) {
    const r = analyze(text);
    assert.deepEqual(Object.keys(r).sort(), ['confidence', 'empathy', 'reason', 'text', 'uncertain'].sort());
    assert.equal(typeof r.text, 'string');
    assert.equal(typeof r.confidence, 'number');
    assert.ok(r.confidence >= 0 && r.confidence <= 1);
    assert.equal(typeof r.reason, 'string');
    assert.equal(typeof r.uncertain, 'boolean');
    assert.ok(r.empathy === '' || EMPATHY_TAGS.includes(r.empathy), 'empathy 必须在白名单内');
  }
});

test('纯函数：重复调用一致、不修改入参和 hint', () => {
  const hint = Object.freeze({ intent: 'attack', confidence: 0.9, senderEmotion: 'sad', extra: 'x' });
  const input = Object.freeze({ text: '今天天气不错', targeted: true, context: '随便聊聊', hint });
  const a = analyzeMeaning(input);
  const b = analyzeMeaning(input);
  assert.deepEqual(a, b);
  assert.equal(input.text, '今天天气不错');
  assert.equal(hint.intent, 'attack');
  assert.equal(hint.senderEmotion, 'sad');
});

test('空消息与非法入参', () => {
  const r = analyzeMeaning({});
  assert.equal(r.text, '');
  assert.equal(r.confidence, 0);
  assert.equal(r.empathy, '');
  assert.equal(r.uncertain, true);
  const r2 = analyzeMeaning(null);
  assert.equal(r2.text, '');
  assert.equal(r2.confidence, 0);
});

// ---- 任务点名的四句
test('我没说你真蠢：否定转述，不产生攻击', () => {
  const r = analyze('我没说你真蠢');
  assert.doesNotMatch(r.text, /蠢|笨|傻/);
  assert.ok(!eventsOf(r).includes('insult'));
  assert.equal(r.empathy, '');
  assert.equal(r.uncertain, false);
  assert.ok(r.confidence > 0.7);
  assert.match(r.reason, /否定|转述/);
});

test('别抱抱我：拒绝，不触发抱抱/调情', () => {
  const r = analyze('别抱抱我');
  assert.doesNotMatch(r.text, /抱|亲|贴|摸/);
  assert.ok(!eventsOf(r).includes('hug'));
  assert.ok(!eventsOf(r).includes('flirt'));
  assert.equal(r.uncertain, false);
  assert.match(r.reason, /拒绝/);
});

test('我不喜欢你：否定亲密表达，不触发夸奖/调情', () => {
  const r = analyze('我不喜欢你');
  assert.doesNotMatch(r.text, /喜欢|爱你/);
  assert.ok(!eventsOf(r).includes('praise'));
  assert.ok(!eventsOf(r).includes('flirt'));
  assert.equal(r.empathy, '');
  assert.equal(r.uncertain, false);
  assert.match(r.reason, /拒绝|否定/);
});

test('你一点也不可爱：否定夸奖，不触发 praise', () => {
  const r = analyze('你一点也不可爱');
  assert.doesNotMatch(r.text, /可爱/);
  assert.ok(!eventsOf(r).includes('praise'));
  assert.equal(r.uncertain, false);
  assert.ok(r.confidence > 0.7);
  assert.match(r.reason, /否定/);
});

// ---- 否定
test('否定夸奖/攻击/调情不误判', () => {
  for (const text of ['我不觉得你可爱', '你不可爱', '你不笨', '你不是真蠢', '你没说你真蠢', '我不认为你聪明', '我不喜欢抱抱', '我没夸你可爱']) {
    const r = analyze(text);
    assert.ok(!eventsOf(r).includes('praise'), text + ' -> ' + r.text);
    assert.ok(!eventsOf(r).includes('insult'), text + ' -> ' + r.text);
    assert.ok(!eventsOf(r).includes('flirt'), text + ' -> ' + r.text);
  }
});

test('否定作品负评：我没说你画得不好', () => {
  const r = analyze('我没说你画得不好');
  assert.ok(!eventsOf(r).includes('feedback'));
  assert.doesNotMatch(r.text, /画得不好/);
});

test('反问式夸奖保留：你不觉得你很可爱吗', () => {
  const r = analyze('你不觉得你很可爱吗');
  assert.match(r.text, /可爱/);
  assert.ok(eventsOf(r).includes('praise'));
});

test('分句：否定一截不影响另一截', () => {
  const r = analyze('我不觉得你可爱，但你画得真好');
  assert.doesNotMatch(r.text, /可爱/);
  assert.match(r.text, /画得真好/);
  assert.ok(!eventsOf(r).includes('praise'));
  assert.ok(eventsOf(r).includes('praise_work'));
});

// ---- 转述/引用
test('第三方转述不记成攻击/夸奖/情绪', () => {
  for (const text of ['我朋友说你真蠢', '他说「你真蠢」', '网上说你真蠢', '谁说你真蠢', '我妈说你可爱', '老板说你废物']) {
    const r = analyze(text);
    assert.doesNotMatch(r.text, /蠢|废物|可爱/);
    assert.ok(!eventsOf(r).includes('insult'));
    assert.ok(!eventsOf(r).includes('praise'));
    assert.match(r.reason, /转述|引用/);
  }
  const r = analyze('他说他很难过');
  assert.equal(r.empathy, '');
  assert.equal(r.text, '');
});

test('直接说的攻击仍保留，不被误当转述', () => {
  for (const text of ['我说你真蠢', '老实说你真蠢', '说白了，你就是个废物']) {
    const r = analyze(text);
    assert.ok(eventsOf(r).includes('insult'), text + ' -> ' + r.text);
    assert.match(r.reason, /攻击/);
  }
  assert.doesNotMatch(analyze('我说你真蠢').text, /^$/);
});

test('单独引用攻击：剥离引号内容', () => {
  const r = analyze('「你真蠢」');
  assert.equal(r.text, '');
  assert.ok(!eventsOf(r).includes('insult'));
});

// ---- 日常词误判
test('骑车腿疼插书签：不触发黄腔/调情', () => {
  const r = analyze('今天骑车骑到腿疼，插个书签');
  assert.doesNotMatch(r.text, /骑|腿|插/);
  noEvents(r);
  assert.match(r.reason, /日常/);
});

test('腿酸、插队、火腿等日常词', () => {
  const r = analyze('今天腿酸死了，插队买了个火腿');
  assert.doesNotMatch(r.text, /腿|插/);
  noEvents(r);
});

test('要我帮忙 / 需要我帮忙不是黄腔', () => {
  for (const text of ['要我帮忙吗', '需要我帮忙画一张吗', '你要我做什么', '要你帮忙看一下', '我想你帮我改改']) {
    const r = analyze(text);
    assert.doesNotMatch(r.text, /要我|要你|想你帮/);
    assert.ok(!eventsOf(r).includes('dirty_talk'), text + ' -> ' + r.text);
    assert.ok(!eventsOf(r).includes('flirt'), text + ' -> ' + r.text);
  }
});

test('蹭网/摸鱼/抱抱枕/rua猫等日常词', () => {
  for (const text of ['我蹭WiFi，摸摸鱼', '抱抱枕睡觉', '我rua猫', '摸摸猫']) {
    const r = analyze(text);
    assert.doesNotMatch(r.text, /蹭|摸摸|抱抱枕|rua/i);
    assert.ok(!eventsOf(r).includes('flirt'), text + ' -> ' + r.text);
    assert.ok(!eventsOf(r).includes('dirty_talk'), text + ' -> ' + r.text);
  }
});

test('胸口/高潮/湿了/硬了/干你什么事/上你的课/穴位/骚扰', () => {
  const cases = ['胸口痛，电影高潮来了', '我手湿了，饼干硬了', '干你什么事', '上你的课去了', '穴位按摩，发牢骚', '别骚扰我'];
  for (const text of cases) {
    const r = analyze(text);
    assert.ok(!eventsOf(r).includes('dirty_talk'), text + ' -> ' + r.text);
    assert.ok(!eventsOf(r).includes('flirt'), text + ' -> ' + r.text);
  }
  assert.doesNotMatch(analyze('我不要你了').text, /要我/);
});

// ---- 真实攻击保留
test('真实攻击原样保留并触发 insult', () => {
  for (const text of ['你真蠢', '你这傻逼', '谢谢，你真蠢', '你就是个废物', '你真蠢！']) {
    const r = analyze(text);
    assert.match(r.text, /蠢|傻逼|废物/);
    assert.ok(eventsOf(r).includes('insult'), text + ' -> ' + r.text);
    assert.equal(r.uncertain, false);
    assert.match(r.reason, /攻击/);
  }
});

test('非指向消息也保留真实攻击原文', () => {
  const r = analyze('你真蠢', { targeted: false });
  assert.match(r.text, /蠢/);
  assert.match(r.reason, /攻击/);
});

// ---- 作品反馈保留
test('作品负评保留为 feedback，不当攻击', () => {
  for (const text of ['这张图不行，画得有点歪', '这张图腿画歪了', '画得不好看', '这张图不好看']) {
    const r = analyze(text);
    assert.doesNotMatch(r.text, /^$/);
    assert.ok(eventsOf(r).includes('feedback'), text + ' -> ' + r.text);
    assert.ok(!eventsOf(r).includes('insult'), text + ' -> ' + r.text);
    assert.ok(!eventsOf(r).includes('dirty_talk'), text + ' -> ' + r.text);
    assert.match(r.reason, /作品/);
  }
});

test('作品夸奖保留为 praise_work', () => {
  const r = analyze('画得真好');
  assert.match(r.text, /画得真好/);
  assert.ok(eventsOf(r).includes('praise_work'));
  assert.match(r.reason, /作品/);
});

test('作品点评与人身攻击分句各自保留', () => {
  const r = analyze('这张图不行，你真蠢');
  assert.match(r.text, /这张图不行/);
  assert.match(r.text, /你真蠢/);
  const ev = eventsOf(r);
  assert.ok(ev.includes('feedback'));
  assert.ok(ev.includes('insult'));
  assert.match(r.reason, /作品/);
  assert.match(r.reason, /攻击/);
});

// ---- 反讽
test('反讽夸奖被削弱，不触发 praise', () => {
  for (const text of ['你可真聪明，连这都搞砸了', '真厉害啊，又崩了', '呵呵，你真棒', '你真可爱😅', '画得真好，笑死我了']) {
    const r = analyze(text);
    assert.ok(!eventsOf(r).includes('praise'), text + ' -> ' + r.text);
    assert.ok(!eventsOf(r).includes('praise_work'), text + ' -> ' + r.text);
    assert.match(r.reason, /反讽/);
  }
  assert.doesNotMatch(analyze('你可真聪明，连这都搞砸了').text, /聪明/);
  assert.doesNotMatch(analyze('真厉害啊，又崩了').text, /厉害/);
});

// ---- 友好玩笑
test('明确玩笑标记：净化攻击词，不触发 insult', () => {
  for (const text of ['哈哈，你真蠢，开玩笑的', '你个笨蛋，逗你玩的', '你就是个废物（狗头）']) {
    const r = analyze(text);
    assert.doesNotMatch(r.text, /蠢|笨蛋|废物/);
    assert.ok(!eventsOf(r).includes('insult'), text + ' -> ' + r.text);
    assert.match(r.reason, /玩笑/);
    assert.equal(r.uncertain, false);
  }
});

test('不是开玩笑时仍保留攻击', () => {
  const r = analyze('我不是开玩笑，你真蠢');
  assert.match(r.text, /真蠢/);
  assert.ok(eventsOf(r).includes('insult'));
  assert.match(r.reason, /攻击/);
});

test('笑声 + 轻谩骂按友好玩笑净化，标记不确定', () => {
  const r = analyze('哈哈哈你好笨');
  assert.doesNotMatch(r.text, /笨/);
  assert.ok(!eventsOf(r).includes('insult'));
  assert.equal(r.uncertain, true);
  assert.ok(r.confidence <= 0.5);
  assert.match(r.reason, /玩笑/);
});

test('笑声 + 强攻击词仍保留攻击，但标记不确定', () => {
  const r = analyze('哈哈，你个傻逼');
  assert.match(r.text, /傻逼/);
  assert.ok(eventsOf(r).includes('insult'));
  assert.equal(r.uncertain, true);
  assert.ok(!appraise({text:r.text,addressedToSelf:true}).events.some(e => e.id==='insult'));
});

// ---- 拒绝
test('拒绝类表达不触发 insult/hug/flirt', () => {
  for (const text of ['别亲亲我', '别碰我，离我远点', '别烦我，我不想抱抱', '别再说喜欢我', '不要你管', '走开']) {
    const r = analyze(text);
    const ev = eventsOf(r);
    assert.ok(!ev.includes('hug'), text + ' -> ' + r.text);
    assert.ok(!ev.includes('flirt'), text + ' -> ' + r.text);
    assert.ok(!ev.includes('insult'), text + ' -> ' + r.text);
    assert.ok(!ev.includes('praise'), text + ' -> ' + r.text);
  }
});

// ---- 共情
test('七类共情标签识别', () => {
  const cases = [
    ['我好难过', 'sad'], ['今天好累', 'tired'], ['有点焦虑', 'anxious'],
    ['气死我了', 'angry'], ['好孤独', 'lonely'], ['今天好开心', 'happy'], ['想吐槽一下', 'vent'],
    ['我不开心', 'sad'], ['我不高兴', 'sad'], ['你让我好累', 'tired']
  ];
  for (const [text, tag] of cases) {
    const r = analyze(text);
    assert.equal(r.empathy, tag, text + ' -> ' + r.reason);
    assert.match(r.reason, /共情/);
  }
});

test('否定情绪、安慰、问别人情绪不误判共情', () => {
  for (const text of ['我不难过', '我不累', '我不生气', '别难过', '我不焦虑', '我不孤单', '你难过吗', '累不累', '别担心', '他说他很难过', '我没说我难过']) {
    const r = analyze(text);
    assert.equal(r.empathy, '', text + ' -> ' + r.reason);
  }
});

// ---- hint 白名单与“不增加攻击”
test('hint 未知取值/低置信/非对象全部忽略', () => {
  const baseline = analyze('今天天气不错');
  for (const hint of [
    { intent: 'bogus', confidence: 0.99 },
    { intent: 'ATTACK', confidence: 0.99 },
    { intent: 'attack', confidence: 0.2 },
    { intent: 'attack', confidence: '0.99' },
    { senderEmotion: 'evil' },
    { senderEmotion: 'sad', confidence: 0.1 },
    null, 'attack', 42, [], { foo: 'bar' }
  ]) {
    const r = analyze('今天天气不错', { hint });
    assert.deepEqual(r, baseline, JSON.stringify(hint));
  }
});

test('hint attack 不能在普通文本上增加攻击', () => {
  const r = analyze('今天天气不错', { hint: { intent: 'attack', confidence: 1 } });
  assert.equal(r.text, '今天天气不错');
  assert.doesNotMatch(r.text, /蠢|傻|废|垃圾|滚|死/);
  assert.ok(!eventsOf(r).includes('insult'));
  assert.ok(!eventsOf(r).includes('dirty_talk'));
  assert.equal(r.uncertain, true);
  assert.ok(r.confidence <= 0.5);
  assert.match(r.reason, /未增加攻击/);
});

test('hint attack 不能把夸奖改成攻击', () => {
  const r = analyze('你真可爱', { hint: { intent: 'attack', confidence: 0.9 } });
  assert.match(r.text, /可爱/);
  assert.ok(eventsOf(r).includes('praise'));
  assert.ok(!eventsOf(r).includes('insult'));
  assert.equal(r.uncertain, true);
});

test('hint 支持已有攻击，但不篡改文本', () => {
  const r = analyze('你真蠢', { hint: { intent: 'insult', confidence: 0.9 } });
  assert.equal(r.text, '你真蠢');
  assert.ok(eventsOf(r).includes('insult'));
  assert.match(r.reason, /hint/);
  assert.equal(r.uncertain, false);
});

test('hint joke 可辅助消歧玩笑', () => {
  const r = analyze('你真蠢', { hint: { intent: 'joke', confidence: 0.9 } });
  assert.equal(r.text, '');
  assert.ok(!eventsOf(r).includes('insult'));
  assert.match(r.reason, /玩笑/);
});

test('hint senderEmotion 白名单兜底与冲突处理', () => {
  const r = analyze('今天就这样吧', { hint: { senderEmotion: 'sad' } });
  assert.equal(r.empathy, 'sad');
  assert.match(r.reason, /hint 情绪/);
  const conflict = analyze('我好累', { hint: { senderEmotion: 'angry', confidence: 0.9 } });
  assert.equal(conflict.empathy, 'tired');
  assert.equal(conflict.uncertain, true);
  assert.match(conflict.reason, /以文本为准/);
});

test('白名单常量包含情绪与 intent 定义', () => {
  assert.ok(Array.isArray(EMPATHY_TAGS));
  assert.ok(HINT_INTENTS.includes('attack'));
  assert.ok(HINT_INTENTS.includes('joke'));
});

// ---- context 消歧
test('context 提供玩笑/反讽语气时辅助净化', () => {
  const joke = analyze('你真蠢', { context: '我们在开玩笑' });
  assert.equal(joke.text, '');
  assert.ok(!eventsOf(joke).includes('insult'));
  const irony = analyze('你真可爱', { context: '他明显在阴阳怪气' });
  assert.doesNotMatch(irony.text, /可爱/);
  assert.ok(!eventsOf(irony).includes('praise'));
});

// ---- 幂等与组合
test('净化结果再次分析保持稳定', () => {
  for (const text of ['你真蠢', '这张图不行，你真蠢', '今天骑车骑到腿疼，插个书签', '哈哈，你真蠢，开玩笑的', '我不喜欢你']) {
    const a = analyze(text);
    const b = analyzeMeaning({ text: a.text, targeted: true });
    assert.equal(b.text, a.text, text + ' -> ' + a.text + ' -> ' + b.text);
  }
});

test('多句混合：拒绝 + 情绪 + 作品反馈', () => {
  const r = analyze('别抱抱我，我今天好累，这张图不行，画得有点歪');
  assert.doesNotMatch(r.text, /抱/);
  assert.equal(r.empathy, 'tired');
  assert.match(r.text, /这张图不行/);
  const ev = eventsOf(r);
  assert.ok(ev.includes('feedback'));
  assert.ok(!ev.includes('hug'));
  assert.ok(!ev.includes('flirt'));
});

test('作品负评的否定式（不难看/不差）不误判为 feedback', () => {
  for (const text of ['这张图不难看', '画得一点都不差', '画得不太差', '这张图没有不好']) {
    const r = analyze(text);
    assert.ok(!eventsOf(r).includes('feedback'), text + ' -> ' + r.text);
    assert.ok(!eventsOf(r).includes('praise'), text + ' -> ' + r.text);
    assert.match(r.reason, /否定/);
  }
  // 真负评仍保留
  assert.ok(eventsOf(analyze('画得不好看')).includes('feedback'));
  assert.ok(eventsOf(analyze('这张图不行')).includes('feedback'));
});

test('第三方“觉得/认为”也算转述；第一人称真心夸奖保留', () => {
  for (const text of ['我朋友觉得你可爱', '他觉得你可爱', '大家都认为你真聪明']) {
    const r = analyze(text);
    assert.ok(!eventsOf(r).includes('praise'), text + ' -> ' + r.text);
    assert.match(r.reason, /转述|引用/);
  }
  for (const text of ['我真心觉得你可爱', '我总感觉你可爱', '我觉得你可爱']) {
    const r = analyze(text);
    assert.ok(eventsOf(r).includes('praise'), text + ' -> ' + r.text);
  }
});

test('开个玩笑 / 不想要抱抱 / 别抱我', () => {
  const joke = analyze('开个玩笑，你真蠢');
  assert.doesNotMatch(joke.text, /蠢/);
  assert.ok(!eventsOf(joke).includes('insult'));
  for (const text of ['我不想要抱抱', '别抱我']) {
    const r = analyze(text);
    assert.ok(!eventsOf(r).includes('hug'), text + ' -> ' + r.text);
    assert.ok(!eventsOf(r).includes('flirt'), text + ' -> ' + r.text);
  }
});

test('更多反讽句式不触发 praise', () => {
  for (const text of ['你可真厉害，这都做不好', '你真聪明，这题都不会']) {
    const r = analyze(text);
    assert.ok(!eventsOf(r).includes('praise'), text + ' -> ' + r.text);
    assert.match(r.reason, /反讽/);
  }
});

test('hint 的 refusal/negation/reported 只削弱不增加', () => {
  const neg = analyze('你真可爱', { hint: { intent: 'negation', confidence: 0.9 } });
  assert.doesNotMatch(neg.text, /可爱/);
  assert.ok(!eventsOf(neg).includes('praise'));
  const negAtk = analyze('你真蠢', { hint: { intent: 'negation', confidence: 0.9 } });
  assert.equal(negAtk.text, '');
  assert.ok(!eventsOf(negAtk).includes('insult'));
  const ref = analyze('抱抱', { hint: { intent: 'refusal', confidence: 0.9 } });
  assert.equal(ref.text, '');
  assert.ok(!eventsOf(ref).includes('flirt'));
  assert.match(ref.reason, /hint/);
  const rep = analyze('你真蠢', { hint: { intent: 'reported', confidence: 0.9 } });
  assert.equal(rep.text, '');
  assert.ok(!eventsOf(rep).includes('insult'));
  assert.match(rep.reason, /转述/);
});

test('未知 intent 不影响合法的 senderEmotion', () => {
  const r = analyze('今天就这样吧', { hint: { intent: 'bogus', confidence: 0.9, senderEmotion: 'sad' } });
  assert.equal(r.empathy, 'sad');
});

// ---- 汇总
if (failures.length) {
  for (const f of failures) console.error('FAIL ' + f.name + '\n  ' + f.message);
  console.error('\n' + passed + ' passed, ' + failures.length + ' failed');
  process.exit(1);
}
console.log('test-emotion-v3-semantics: ' + passed + ' passed');
