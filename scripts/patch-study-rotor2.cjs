const fs = require('fs');
const p = 'E:/qq-bridge/src/bridge.js';
let s = fs.readFileSync(p, 'utf8');
const NL = String.fromCharCode(10);
fs.writeFileSync(p + '.bak-studydeterministic-' + Date.now() + '.js', s);
const a = s.indexOf('  function nextStudyFocusV2() {');
if (a < 0) { console.log('FN_MISSING'); process.exit(1); }
// 找到函数结尾：从 a 开始找第一个 行首两空格 + } + 换行
const b = s.indexOf(NL + '  }' + NL, a);
if (b < 0) { console.log('END_MISSING'); process.exit(1); }
const fn = [
  '  function nextStudyFocusV2() {',
  '    try {',
  '      const now = new Date();',
  '      const yearStart = new Date(now.getFullYear(), 0, 0);',
  '      const dayOfYear = Math.floor((now.getTime() - yearStart.getTime()) / 86400000);',
  '      const slot = now.getHours() >= 18 ? 1 : 0;',
  "      const pool = ['抖音', 'B站', '贴吧', '知乎', '小红书'];",
  '      const focus = pool[(dayOfYear * 2 + slot) % pool.length];',
  '      try {',
  "        fs.writeFileSync(path.join(STATE_DIR, 'study-rotor.json'), JSON.stringify({ dayOfYear, slot, focus, at: now.toISOString() }, null, 2));",
  '      } catch {}',
  '      return focus;',
  "    } catch { return ''; }",
  '  }',
].join(NL);
s = s.slice(0, a) + fn + s.slice(b + (NL + '  }' + NL).length);
fs.writeFileSync(p, s);
console.log('DONE');