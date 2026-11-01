const fs = require('fs');
const p = 'E:/qq-bridge/src/bridge.js';
let s = fs.readFileSync(p, 'utf8');
const NL = String.fromCharCode(10);
fs.writeFileSync(p + '.bak-studyreport5-' + Date.now() + '.js', s);
let lines = s.split(NL);
let n = 0;
lines = lines.map((l) => {
  if (l.includes("bot.sendPrivateMessage(ownerQQ, text('自习时间到了")) {
    n += 1;
    return "      sendToQQ('private:' + ownerQQ, '自习时间到了，我去刷一圈看看今天有什么～');";
  }
  if (l.includes("bot.sendPrivateMessage(ownerQQ, text('自习汇报：'")) {
    n += 1;
    return "      sendToQQ('private:' + ownerQQ, '自习汇报：' + cut);";
  }
  return l;
});
console.log('rewrote', n);
fs.writeFileSync(p, lines.join(NL));
console.log('DONE');