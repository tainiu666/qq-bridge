const fs = require('fs');
const p = 'E:/qq-bridge/src/bridge.js';
let s = fs.readFileSync(p, 'utf8');
const re = /qq_watch_video\(视频链接, cookiesFromBrowser="chrome"\)——[^']*/;
const NEW = 'qq_watch_video(视频链接)——直接喊就行，不要带 cookiesFromBrowser：Chrome 新版把 cookie 加密了，带这个参数反而必报错；需要登录态的站点桥接会自动读 state/cookies/ 里对应的 cookies 文件';
const before = s;
s = s.replace(re, NEW);
fs.writeFileSync(p, s);
console.log('changed', before !== s, 'stillHasOld', s.includes('cookiesFromBrowser="chrome"'));