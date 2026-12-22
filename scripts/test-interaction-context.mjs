import assert from 'node:assert/strict';
import { relevantGroupUpdate, groupLinks } from '../src/group-context.js';

// 离线回归：只合成消息对象，不读真实状态、不联网。
const target = (over = {}) => ({ seq: 10, userId: 'u1', plain: '今天晚饭吃火锅吗', ...over });
const next = (over = {}) => ({ seq: 11, userId: 'u1', plain: '', ...over });
const check = (label, t, m, expected, previous) => assert.equal(relevantGroupUpdate(t, m, previous), expected, label);

// 同人无关插话、明确转向第三人、纯无关内容：不拦截。
check('同人纯无关插话', target(), next({ plain: '刚看到个搞笑视频笑死我了' }), false);
check('无共同话题的插话', target({ plain: '这个 Redis 缓存方案怎么样' }), next({ plain: '楼下超市鸡蛋打折了' }), false);
check('空消息', target(), next({ plain: '' }), false);
check('同人换题', target({ plain: '今天午饭吃啥' }), next({ plain: '我想去看电影' }), false);
check('显式 @ 第三人', target({ plain: '这个 Redis 缓存方案怎么样' }), next({ plain: '@张三 你觉得呢' }), false);
check('明确转向第三人', target({ plain: '这个 Redis 缓存方案怎么样' }), next({ plain: '张三，你来说说', address: 'other' }), false);
check('明确换题语句', target(), next({ plain: '换个话题，聊聊游戏吧' }), false);
check('转向大家', target({ plain: '今天午饭吃啥' }), next({ plain: '你们觉得打游戏怎么样' }), false);
check('其他群员无关消息', target(), next({ userId: 'u2', plain: '随便说一句' }), false);

// 保护项不能削弱：纠正、叫停/拒绝、实质补充、引用/线程、点名机器人、撤回判断。
check('纠正', target({ plain: '这个方案用 MySQL' }), next({ plain: '不对，我说的是 PostgreSQL，不是 MySQL' }), true);
check('叫停', target(), next({ plain: '先别发了' }), true);
check('停止指令', target(), next({ plain: '停一下，别画了' }), true);
check('同话题实质补充', target({ plain: '这个方案用 Redis 缓存' }), next({ plain: 'Redis 记得加过期时间' }), true);
check('同话题桶补充', target(), next({ plain: '晚饭我想吃辣的' }), true);
check('补充引导词', target({ plain: '这个方案用 Redis 缓存' }), next({ plain: '再补充一下，集群要三个节点' }), true);
check('引用目标消息', target(), next({ plain: '楼下超市打折了', replyToSeq: 10 }), true);
check('同线程', target({ threadSeq: 77 }), next({ plain: '楼下超市打折了', threadSeq: 77 }), true);
check('回复别人的引用', target(), next({ plain: '这楼歪了', replyToSeq: 99 }), false);
check('谈论机器人', target(), next({ address: 'discussion', plain: '大肥鱼刚才说的' }), false);
check('同人拒绝', target(), next({ address: 'declined', plain: '没问你' }), true);
check('他人拒绝', target(), next({ userId: 'u2', address: 'declined', plain: '没问你' }), false);
check('点名机器人', target(), next({ address: 'name', plain: '大肥鱼帮我看看' }), true);
check('引用且纠正', target({ plain: '这个方案用 Redis' }), next({ userId: 'u2', address: 'other', plain: '纠正一下，是 PostgreSQL', replyToSeq: 10 }), true);
check('已撤回铺垫不拦截', target({ plain: '这个方案用 Redis' }), next({ userId: 'u2', plain: '人家是弄错了' }), false,
  { seq: 11, recalled: true, plain: '你搞错了' });
check('未撤回铺垫仍拦截', target({ plain: '这个方案用 Redis' }), next({ userId: 'u2', plain: '人家是弄错了' }), true,
  { seq: 11, recalled: false, plain: '你搞错了' });

const request = target({ time: 1000, messageId: 'm1', plain: '画一张猫咪头像' });
function follow(plain, extra = {}) {
  const links = groupLinks([request], { plain, now: 2000, userId: 'u1', ...extra });
  return next({ plain, ...links });
}
check('自动串联不等于显式引用', request, follow('刚看到个搞笑视频笑死我了'), false);
check('短参数仍需补读', request, follow('白色背景'), true);
check('改要求仍需补读', request, follow('改成黑底的像素风格'), true);
check('明确引用不能忽略', request, follow('刚看到个搞笑视频笑死我了', { replyId: 'm1' }), true);
check('他人另行点名不阻塞当前回复', request, next({ userId: 'u2', address: 'self', plain: '你吃饭了吗' }), false);
console.log('test-interaction-context: ok');
