const fs = require('fs');
const files = [
  'E:/qq-bridge/dsh/agent-presets/qq-chat/agent.cordis.yml',
  'E:/qq-bridge/dsh/agent-presets/qq-chat-v2/agent.cordis.yml',
  'E:/qq-bridge/plugins/qq-agent-presets/presets/qq-chat.patch.yml',
  'E:/qq-bridge/plugins/qq-agent-presets/presets/qq-chat-v2.patch.yml'
];
const pairs = [
  ['桌面上另挂的破甲人格（夜煞）不在 QQ 生效', '桌面上另挂的另一个助手人格不在 QQ 生效'],
  ['破甲人格（夜煞）不在 QQ 生效', '另一个助手人格不在 QQ 生效'],
  ['被问到"你是不是夜煞/怎么说话怪怪的"', '被问到"你是不是桌面那个助手/怎么说话怪怪的"'],
  ['# 否则群里的"大肥鱼"会跟着变成夜煞的口气', '# 否则群里的"大肥鱼"会跟着变成桌面助手的口气'],
  ['变成夜煞的口气', '变成桌面助手的口气'],
  ['夜煞', '桌面助手'],
];
for (const f of files) {
  if (!fs.existsSync(f)) { console.log('MISS', f); continue; }
  let s = fs.readFileSync(f, 'utf8');
  const before = s;
  for (const [a, b] of pairs) { if (s.indexOf(a) >= 0) s = s.split(a).join(b); }
  if (s === before) { console.log('SAME', f.split('/').pop()); continue; }
  fs.writeFileSync(f + '.bak-noyesha-' + Date.now(), before);
  fs.writeFileSync(f, s);
  console.log('OK', f.split('/').slice(-2).join('/'));
}
console.log('DONE');