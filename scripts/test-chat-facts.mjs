// 离线合成数据验收：只 import 本模块，不调用任何真实服务、不联网。
import assert from 'node:assert/strict';
import { memoryPolicy, supersededBy } from '../src/chat-facts.js';

const HOUR = 3600_000;
const DAY = 24 * HOUR;
const NOW = 1_700_000_000_000;
let passed = 0;

function policy(text, expected, extra = {}, label = '') {
  const input = { text, now: NOW, ...extra };
  assert.deepEqual(memoryPolicy(input), expected, `memoryPolicy(${JSON.stringify(text)}) ${label}`);
  passed += 1;
}

function sup(oldText, newText, expected) {
  assert.equal(supersededBy(oldText, newText), expected, `supersededBy(${JSON.stringify(oldText)}, ${JSON.stringify(newText)})`);
  passed += 1;
}

// ---------- memoryPolicy：正常样例 ----------
policy('我喜欢喝美式咖啡', { kind: 'preference', expiresAt: null });
policy('我不吃香菜', { kind: 'preference', expiresAt: null });
policy('我平时不怎么喝奶茶', { kind: 'preference', expiresAt: null });
policy('我每天跑半小时', { kind: 'preference', expiresAt: null }, {}, '习惯不算临时');
policy('我叫小明，在北京做程序员', { kind: 'fact', expiresAt: null });
policy('我养了一只猫', { kind: 'fact', expiresAt: null });
policy('我住在上海', { kind: 'fact', expiresAt: null });
policy('我今晚要加班', { kind: 'temporary', expiresAt: NOW + DAY });
policy('我一会儿要去开会', { kind: 'temporary', expiresAt: NOW + HOUR });
policy('我暂时不想说话', { kind: 'temporary', expiresAt: NOW + 2 * HOUR });
policy('我最近喜欢喝奶茶', { kind: 'temporary', expiresAt: NOW + 3 * DAY });
policy('我最近一直失眠', { kind: 'temporary', expiresAt: NOW + 3 * DAY });
policy('2小时后我要出门', { kind: 'temporary', expiresAt: NOW + 2 * HOUR });
policy('半小时后我去拿快递', { kind: 'temporary', expiresAt: NOW + 30 * 60_000 });
policy('3天内我要交稿', { kind: 'temporary', expiresAt: NOW + 3 * DAY });
policy('哈哈哈我其实不喜欢咖啡', { kind: 'joke', expiresAt: null });
policy('我喜欢你，开玩笑的', { kind: 'joke', expiresAt: null });
policy('别当真，我随口说的', { kind: 'joke', expiresAt: null });
policy('我喜欢猫', { kind: 'temporary', expiresAt: NOW + 5000 }, { expiresAt: NOW + 5000 }, '显式 expiresAt 生效');
policy('我今晚要加班', { kind: 'temporary', expiresAt: NOW + DAY }, { recent: [] }, '接受 recent 参数');

// ---------- memoryPolicy：反例 / 边界 ----------
policy('我喜欢咖啡吗？', { kind: 'unknown', expiresAt: null }, {}, '疑问句不落事实');
policy('这个东西挺复杂的', { kind: 'unknown', expiresAt: null });
policy('我昨天去了趟超市', { kind: 'unknown', expiresAt: null });
policy('', { kind: 'unknown', expiresAt: null });
policy(null, { kind: 'unknown', expiresAt: null });
policy(undefined, { kind: 'unknown', expiresAt: null });
policy('我不是开玩笑的', { kind: 'unknown', expiresAt: null }, {}, '否定玩笑不算玩笑');
policy('开玩笑的', { kind: 'joke', expiresAt: null }, { expiresAt: NOW + 5000 }, '玩笑优先于显式过期');
policy('我今晚要加班', { kind: 'temporary', expiresAt: NOW + DAY }, { expiresAt: 0 }, '0/非法 expiresAt 回退到文本规则');
policy('我今晚要加班', { kind: 'temporary', expiresAt: NOW + DAY }, { expiresAt: 'soon' });
assert.deepEqual(memoryPolicy({ now: NOW }), { kind: 'unknown', expiresAt: null });
passed += 1;

// ---------- supersededBy：明确纠错/替换 → true ----------
sup('我喜欢喝咖啡', '我不喜欢喝咖啡了', true);
sup('我喜欢咖啡', '我讨厌咖啡了', true);
sup('我不吃香菜', '我现在吃香菜了', true);
sup('我不爱吃辣', '我爱吃辣了', true);
sup('我住在北京', '我搬到上海了', true);
sup('我叫小明', '我其实叫大明', true);
sup('我是学生', '我是老师', true);
sup('张三喜欢咖啡', '张三不喜欢咖啡了', true);
sup('我讨厌咖啡', '我现在喜欢咖啡了', true);

// ---------- supersededBy：保守边界 → false ----------
sup('我喜欢咖啡', '我喜欢喝茶', false);
sup('我喜欢咖啡', '我现在更喜欢咖啡了', false);
sup('我喜欢咖啡', '我其实喜欢咖啡', false);
sup('我养了一只猫', '我养了一只狗', false);
sup('我喜欢咖啡', '我朋友喜欢咖啡', false);
sup('我住在北京', '我朋友住在上海', false);
sup('我喜欢咖啡', '我们都喜欢咖啡', false);
sup('我和小王都喜欢咖啡', '我不喜欢咖啡了', false);
sup('张三喜欢咖啡', '李四不喜欢咖啡了', false);
sup('我喜欢咖啡', '我不喜欢奶茶了', false);
sup('我喜欢咖啡', '我喜欢咖啡吗？', false);
sup('我喜欢咖啡', '我喜欢咖啡，开玩笑的', false);
sup('我喜欢咖啡', '不是这样的', false);
sup('我喜欢咖啡', '我没有说过', false);
sup('我喜欢咖啡', '如果我不喜欢咖啡了', false);
sup('我喜欢咖啡', '我可能不喜欢咖啡了', false);
sup('我喜欢咖啡', '我喜欢咖啡', false);
sup('', '我不喜欢咖啡了', false);
sup('我喜欢咖啡', '', false);
sup('我喜欢咖啡', '我昨天去了北京', false);
sup(null, undefined, false);

console.log(`chat-facts: ${passed} 项断言全部通过`);
