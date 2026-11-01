const fs = require('fs');
const NL = String.fromCharCode(10);
const D = 'E:/qq-bridge/scripts/_debug/';
const p = 'E:/qq-bridge/src/web-browse.js';
let s = fs.readFileSync(p, 'utf8');
fs.writeFileSync(p + '.bak-cards-' + Date.now(), s);

// 1) DOM 卡片表达式常量
if (s.includes('DOM_CARDS_EXPR')) console.log('SKIP expr');
else {
  const anchor = 'export async function browseWithCookies(';
  s = s.replace(anchor, fs.readFileSync(D + 'domcards.txt', 'utf8') + anchor);
  console.log('OK expr');
}

// 2) 抓 DOM 卡片
const callAnchor = "    let title = '';";
if (s.includes('let cards = [];')) console.log('SKIP cards');
else if (!s.includes(callAnchor)) console.log('MISS cards anchor');
else {
  s = s.replace(callAnchor, fs.readFileSync(D + 'cards-call.txt', 'utf8'));
  console.log('OK cards');
}

// 3) 返回值带上 cards
const retAnchor = '      text: text.slice(0, 6000),';
if (s.includes('      cards,')) console.log('SKIP ret');
else if (!s.includes(retAnchor)) console.log('MISS ret anchor');
else { s = s.replace(retAnchor, retAnchor + NL + '      cards,'); console.log('OK ret cards'); }

// 4) itemsFromText 整函数替换（去掉会吐垃圾的旧版）
const i0 = s.indexOf('export function itemsFromText(text) {');
if (i0 < 0) console.log('MISS itemsFromText');
else {
  s = s.slice(0, i0) + fs.readFileSync(D + 'itemsfromtext.txt', 'utf8');
  console.log('OK itemsFromText rewritten');
}
fs.writeFileSync(p, s);
console.log('DONE');
