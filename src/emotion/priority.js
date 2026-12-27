// ---------------------------------------------------------------- 事件优先级真值表
//
// 以前冲突裁决散在 appraisal.js（攻击压制道歉、低置信度只留结构化事件）与
// engine.js（攻击屏蔽同句正向关系收益）的隐式顺序里，改一处容易漏一处。
// 这里集中声明一次，所有消费方都从这里取，避免规则继续叠罗汉。

// 强信号先判、弱信号后判；appraisal 的 push 顺序就是这张表。
export const EVENT_PRECEDENCE = Object.freeze([
  'insult', 'rough_flirt', 'dirty_talk',
  'order', 'tool_use',
  'apology', 'hug', 'flirt', 'thanks',
  'praise_work', 'praise', 'feedback',
  'envy', 'gossip',
  'poke', 'sticker', 'media',
  'ignore_self', 'silence', 'late_night'
]);

// 冒犯：同类事件的名字只在这里出现一次，别在调用方再写一份。
export const ATTACK_IDS = Object.freeze(['insult', 'dirty_talk', 'rough_flirt']);
// 结构化互动：语义不确定时仍然保留，不靠任何词表判断。
export const STRUCTURAL_IDS = Object.freeze(['poke', 'sticker', 'media']);

export function isAttackEvent(id) {
  return ATTACK_IDS.includes(id);
}

export function isStructuralEvent(id) {
  return STRUCTURAL_IDS.includes(id);
}

// 同一句里的事件冲突裁决：
// 1) 有攻击时，道歉不能抵消失败（保留攻击本身）；
// 2) 语义不确定时，只保留结构化互动，其余带关系或情绪的事件全部丢弃。
export function resolveAppraisalConflicts(events, options = {}) {
  const list = Array.isArray(events) ? events : [];
  const uncertain = !!options.uncertain;
  const attack = list.some((e) => isAttackEvent(e?.id));
  return list.filter((e) => !(attack && e?.id === 'apology')
    && !(uncertain && !isStructuralEvent(e?.id) && (e?.rel || e?.id === 'apology' || e?.id === 'insult')));
}
