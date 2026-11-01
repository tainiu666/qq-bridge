import fs from 'node:fs';
const l = fs.readFileSync('E:/qq-bridge/src/web-browse.js', 'utf8').split(String.fromCharCode(10));
for (const i of [53, 203]) {
  const s = l[i] || '';
  let n = 0;
  for (const ch of s) if (ch === String.fromCharCode(92)) n += 1;
  console.log(i + 1, 'bs=' + n, JSON.stringify(s.slice(0, 220)));
}
