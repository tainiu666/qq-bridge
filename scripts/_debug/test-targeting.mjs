import { detectTargeting, detectDisrespect, recordDisrespect, normalizeAttitude } from '../../src/attitude.js';
const cases = [
  ['在吗都没用', {}, 'no'],
  ['为啥分享完也没用', {}, 'no'],
  ['明天大傻逼才健身', {}, 'no'],
  ['滚你妈的', {}, 'no'],
  ['你这个臭彪子', {}, 'yes'],
  ['傻逼玩意', {}, 'no'],
  ['卧槽这么恶心', {}, 'no'],
  ['欧鲸鲸你就是个废物', {}, 'yes'],
  ['你这傻逼', {}, 'yes'],
  ['让你说话了吗操你妈', {}, 'yes'],
  ['你就是个傻逼', { addressedToSelf: true }, 'yes'],
  ['他这个人真是个傻逼', {}, 'no'],
];
let bad = 0;
for (const [t, o, want] of cases) {
  const r = detectTargeting(t, o);
  const d = detectDisrespect(t);
  const got = r.targeted && d.weight > 0 ? 'yes' : 'no';
  const ok = got === want;
  if (!ok) bad++;
  console.log((ok ? 'OK  ' : 'FAIL') + ' ' + JSON.stringify(t) + ' → targeted=' + r.targeted + '(' + r.via + ') weight=' + d.weight + ' 记=' + got + ' 期望=' + want);
}
// 端到端：recordDisrespect 门槛
const cfg = normalizeAttitude({});
const store = { version: 1, users: {} };
console.log('\n端到端:');
for (const [t, o] of [['滚你妈的', {}], ['你这个臭彪子', {}], ['欧鲸鲸傻逼', {}], ['随便', { addressedToSelf: true, targetText: '随便傻逼' }]]) {
  const r = recordDisrespect(store, { convKey: 'group:1', userId: 'u' + Math.random(), name: '测试', text: t, targetText: o.targetText ?? t, addressedToSelf: !!o.addressedToSelf, cfg });
  console.log(' ', JSON.stringify(t), '→', r.changed ? '记 ' + r.weight + ' 分' : '不记（' + r.reason + '）');
}
console.log(bad === 0 ? '\nALL PASS' : '\n' + bad + ' FAILED');
