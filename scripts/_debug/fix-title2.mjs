import fs from 'node:fs';
const F = 'E:/qq-bridge/roles/小鲸鱼.md';
let src = fs.readFileSync(F, 'utf8');
const lines0 = src.split(String.fromCharCode(10));
console.log('L14=' + lines0[13]);
const OLD = '## 七、回复示例（示范语气与长度；多条用逗号/分句连着写，不要用空格分条）';
const NEW = '## 七、示范对话（语气与长度）' + String.fromCharCode(10) + '要分几条就用 qq_send_message 传数组，数组里每个元素就是一条独立消息；一条消息里只装一句话。';
if (src.includes(NEW)) console.log('TITLE_ALREADY');
else if (src.includes(OLD)) { src = src.replace(OLD, NEW); console.log('TITLE_FIXED'); }
else console.log('TITLE_MISS');
fs.writeFileSync(F + '.bak-title-' + new Date().toISOString().replace(/[:.]/g, '-'), fs.readFileSync(F, 'utf8'));
fs.writeFileSync(F, src);
const l = src.split(String.fromCharCode(10));
console.log('DONE chars=' + src.length + ' line14=' + l[13]);