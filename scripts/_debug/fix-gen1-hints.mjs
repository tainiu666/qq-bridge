import fs from 'node:fs';
const F = 'E:/qq-bridge/roles/小鲸鱼-微骚.md';
let src = fs.readFileSync(F, 'utf8');
const pairs = [
  [
    '## 七、回复示例（示范语气与长度；多条用逗号/分句连着写，不要用空格分条）\n',
    '## 七、回复示例（示范语气与长度）\n示范怎么说话、说多长；要分几条就发几条独立的短消息，一条消息里只装一句话。\n'
  ],
  [
    '（例如 ' + String.fromCharCode(96) + '[引用 某群友：原文]' + String.fromCharCode(96) + '）',
    '（形如「[引用·某人：原文]」的方括号块）'
  ],
];
let n = 0;
for (const [a, b] of pairs) {
  if (src.includes(a)) { src = src.split(a).join(b); n++; } else { console.log('MISS: ' + a.slice(0, 40)); }
}
fs.writeFileSync(F, src);
console.log('PATCHED ' + n + ' chars=' + src.length);
