import fs from 'node:fs';
const p = 'E:/qq-bridge/src/web-browse.js';
const s = fs.readFileSync(p, 'utf8');
const lines = s.split(String.fromCharCode(10));
lines.forEach((l, i) => {
  if (l.includes('send(') && (l.includes('url') || l.includes('navigate') || l.includes('Qsxx'))) {
    console.log((i + 1) + ': ' + l.trim().slice(0, 120));
  }
});
const cnt = (re) => (s.match(re) || []).length;
console.log('---');
console.log('含 Page.navigate 次数 =', cnt(/Page\.navigate/g));
console.log('含 Qsxx 次数 =', cnt(/Qsxx/g));
console.log('总行数 =', lines.length);
