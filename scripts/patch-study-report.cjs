const fs = require('fs');
const p = 'E:/qq-bridge/src/bridge.js';
let s = fs.readFileSync(p, 'utf8');
const NL = String.fromCharCode(10);
const BS = String.fromCharCode(92);
fs.writeFileSync(p + '.bak-studyreport-' + Date.now() + '.js', s);

const A_FROM = '发送类工具（qq_send_message / qq_send_group_message / qq_send_burst / qq_reply / qq_send_sticker / qq_send_poke / qq_send_local_image）也全部不要调用。';
const A_TO = A_FROM + '唯一例外是下面那条「到站报备」：只允许调 qq_send_private_message 发给爸爸（userId=2861213709），整轮只发一次、两句以内。';

const B_FROM = "'【第三步·记下来】";
const B_TO = "'【报备·只发这一次】挑定要看什么之后、真正开始细看或看视频之前，先私聊爸爸报备：调 qq_send_private_message(userId=2861213709, message=\"今天去XX站看XX\", token=上面的会话令牌)。一句话说清去哪个网站、看什么，语气自然像随口说，别解释别客套；发完这条立刻继续看，看完不用再报。" + BS + 'n' + "' +" + NL + "        " + "'【第三步·记下来】";

const C_FROM = "需要登录态的站点桥接会自动读 state/cookies/ 里对应的 cookies 文件' +";
const C_TO = "需要登录态的站点桥接会自动读 state/cookies/ 里对应的 cookies 文件。' + '" + BS + "n' +";

const step = (name, from, to) => {
  const n = s.split(from).length - 1;
  if (n !== 1) { console.log('MISS ' + name + ' (' + n + ')'); return; }
  s = s.split(from).join(to);
  console.log('APPLIED ' + name);
};
step('report-exception', A_FROM, A_TO);
step('report-step', B_FROM, B_TO);
step('newline-fix', C_FROM, C_TO);
fs.writeFileSync(p, s);
console.log('DONE');