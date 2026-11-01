const fs = require('fs');
const p = 'E:/qq-bridge/src/bridge.js';
let s = fs.readFileSync(p, 'utf8');
const NL = String.fromCharCode(10);
fs.writeFileSync(p + '.bak-studyreport2-' + Date.now() + '.js', s);
const lines = s.split(NL);
const i = lines.findIndex((l) => l.includes('【报备·只发这一次】'));
if (i < 0) { console.log('MISS report-line'); } else {
  lines[i] = "        '【报备·每轮必须做一次】第二步挑定方向之后、开始细看内容之前，立刻私聊爸爸报备：调 qq_send_private_message(userId=2861213709, message=…, token=上面的会话令牌)。内容就一句话：今天去哪个网站或平台、看什么，像随口说，别解释别客套，两句以内。这是硬性要求，漏了这轮就算没完成；发完立刻继续看，看完不用再报。" + String.fromCharCode(92) + "n' +";
  console.log('REPLACED report-line at ' + (i + 1));
}
s = lines.join(NL);
fs.writeFileSync(p, s);
console.log('DONE');