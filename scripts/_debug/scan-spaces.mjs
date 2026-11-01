import fs from 'node:fs';
const F = 'E:/qq-bridge/roles/小鲸鱼-微骚.md';
const src = fs.readFileSync(F, 'utf8');
const lines = src.split(String.fromCharCode(10));
const CJK = '[\\u4e00-\\u9fff]';
const re1 = new RegExp('(' + CJK + ')[ \\u3000]+(' + CJK + ')');
const re2 = new RegExp('([，。！？～、；：》《（）…—])[ \\u3000]+(' + CJK + ')');
const re3 = new RegExp('(' + CJK + ')[ \\u3000]+([《（])');
const re4 = new RegExp('([》）》])[ \\u3000]+(' + CJK + ')');
let hits = 0;
lines.forEach((l, i) => {
  if (re1.test(l) || re2.test(l) || re3.test(l) || re4.test(l)) {
    hits++;
    console.log((i + 1) + ': ' + l);
  }
});
console.log('---SPACE_LINES=' + hits + ' chars=' + src.length);
