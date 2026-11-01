import fs from 'node:fs';
const src = fs.readFileSync('E:/qq-bridge/src/bridge.js', 'utf8');
function extractFn(s, name) {
  const i = s.indexOf('function ' + name + '(');
  if (i < 0) throw new Error('no fn ' + name);
  let d = 0, j = s.indexOf('{', i);
  for (; j < s.length; j++) {
    if (s[j] === '{') d++;
    else if (s[j] === '}') { d--; if (d === 0) { j++; break; } }
  }
  return s.slice(i, j);
}
const code = ['wakeReasonSeq', 'findV2MessageBySeq', 'scopeOwnerFor'].map((n) => extractFn(src, n)).join(String.fromCharCode(10));
let ST = null;
const f = new Function('getSocialV2State', code + String.fromCharCode(10) + 'return { wakeReasonSeq, findV2MessageBySeq, scopeOwnerFor };')((k) => ST);
const assert = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) process.exitCode = 1; };
const msgs = [
  { seq: 3344, isOwner: false, sender: '月生幽兰' },
  { seq: 3345, isOwner: false, sender: '滴阁楼北丐洪七公' },
  { seq: 3347, isOwner: true, sender: 'Liberation' },
];
ST = { recentMessages: msgs, unread: [] };
assert(f.scopeOwnerFor('group:1', 'atMention@seq3345') === false, '群友@她(seq3345) -> 群友档');
assert(f.scopeOwnerFor('group:1', 'atMention@seq3347') === true, '管理员@她(seq3347) -> 管理员档');
assert(f.scopeOwnerFor('group:1', 'probability') === true, '无seq兜底取最后一条(管理员) -> 管理员档');
assert(f.scopeOwnerFor('group:1', 'atMention@seq9999') === true, 'seq不存在 -> 兜底最后一条');
ST = { recentMessages: [msgs[0], msgs[1]], unread: [] };
assert(f.scopeOwnerFor('group:1', 'probability') === false, '最后一条是群友 -> 群友档');
ST = { recentMessages: [{ seq: 5000, isOwner: true }], unread: [{ seq: 4999, isOwner: false }] };
assert(f.scopeOwnerFor('group:1', 'question@seq4999') === false, 'unread 里的群友消息可用');
assert(f.wakeReasonSeq('atMention@seq3345') === 3345, 'seq 解析');
assert(f.wakeReasonSeq('atMention@3345') === null, '旧格式解析为空(这是上轮测试姿势错的原因)');
