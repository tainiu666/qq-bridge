const fs = require('fs');
const NL = String.fromCharCode(10);
const p = 'E:/qq-bridge/src/bridge.js';
let s = fs.readFileSync(p, 'utf8');
fs.writeFileSync(p + '.bak-cards-' + Date.now(), s);
const OLD = "          let items = extractItems(result.apis || []);" + NL + "          if (items.length < 3) items = items.concat(itemsFromText(result.text));";
const NEW = [
  "          let items = extractItems(result.apis || []);",
  "          if (items.length < 3 && Array.isArray(result.cards) && result.cards.length) {",
  "            items = items.concat(result.cards.map((c) => ({ site: '页面卡片', title: String(c.text || ''), href: String(c.href || '') })));",
  "          }",
  "          if (items.length < 3) items = items.concat(itemsFromText(result.text));",
].join(NL);
if (s.includes("site: '页面卡片'")) console.log('SKIP bridge cards');
else if (!s.includes(OLD)) console.log('MISS bridge items anchor');
else { s = s.replace(OLD, NEW); fs.writeFileSync(p, s); console.log('OK bridge cards fallback'); }
console.log('DONE');
