const fs = require('fs');
const p = 'E:/qq-bridge/src/bridge.js';
let s = fs.readFileSync(p, 'utf8');
fs.writeFileSync(p + '.bak-studyfocus4-' + Date.now() + '.js', s);
const oldPool = "      const pool = ['抖音', 'B站', '贴吧', '知乎', '小红书'];";
const newPool = "      const pool = ['抖音', 'B站', '贴吧', '知乎'];";
if (!s.includes(oldPool)) { console.log('POOL_MISSING'); process.exit(1); }
s = s.replace(oldPool, newPool);
console.log('pool -> 4 sites');
const oldHint = "'——先把这一站逛透，逛完还有时间再顺手看别的；不要每轮都只去同一个地方，也不要因为这一步就只搜标题不点开内容。'";
const newHint = "'——这一站是主战场：能点开就点开、能看视频就抽帧看，别只搜标题。要是这个站要登录、打不开、或者内容全在外链里，立刻换『抖音/B站/贴吧/知乎』里的下一个，别在一个啃不动的地方耗完一整轮；换站了也要在输出第一行写清你实际去了哪。'";
if (!s.includes(oldHint)) { console.log('HINT_MISSING'); process.exit(1); }
s = s.replace(oldHint, newHint);
console.log('hint updated');
fs.writeFileSync(p, s);
console.log('DONE');