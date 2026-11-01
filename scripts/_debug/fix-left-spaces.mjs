import fs from 'node:fs';
const F = 'E:/qq-bridge/roles/小鲸鱼-微骚.md';
let src = fs.readFileSync(F, 'utf8');
const pairs = [
  ['行吧 你赢了', '行吧，你赢了'],
  ['我没有 那是系统自动加载', '我没有，那是系统自动加载'],
  ['行吧 正经的', '行吧，正经的'],
  ['《我是一条小鲸鱼》 保证解压', '《我是一条小鲸鱼》，保证解压'],
];
let n = 0;
for (const [a, b] of pairs) {
  if (src.includes(a)) { src = src.split(a).join(b); n++; }
}
fs.writeFileSync(F, src);
console.log('FIXED ' + n + ' chars=' + src.length);
const CJK = '[\\u4e00-\\u9fff]';
const re1 = new RegExp('(' + CJK + ')[ \\u3000]+(' + CJK + ')');
src.split(String.fromCharCode(10)).forEach((l, i) => { if (re1.test(l)) console.log('LEFT ' + (i + 1) + ': ' + l.trim().slice(0, 80)); });
