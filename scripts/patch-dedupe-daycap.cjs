const fs = require('fs');
const p = 'E:/qq-bridge/src/bridge.js';
let s = fs.readFileSync(p, 'utf8');
if (s.includes('varyIfRepeated')) { console.log('ALREADY'); process.exit(0); }
const bak = p + '.bak-dedupe-' + new Date().toISOString().replace(/[:.]/g, '-');
fs.copyFileSync(p, bak);

// 1) 每日语音上限：加计数器 + 检查 + 记账
s = s.replace("  const voiceSendTimes = new Map();", "  const voiceSendTimes = new Map();\n  const voiceDayCounter = new Map(); // key -> { day: 'YYYY-MM-DD', n: 次数 }");

const checkAnchor = "    if (cfgV.maxPerHour > 0 && inHour.length + 1 > cfgV.maxPerHour) {";
const dayCheck = `    // 每日总上限：分钟/小时是「别刷屏」，天级是「别累计触发」。按会话分桶，跨天自动归零。
    const nowD = new Date();
    const dayKey = nowD.getFullYear() + '-' + (nowD.getMonth() + 1) + '-' + nowD.getDate();
    const dayRec = voiceDayCounter.get(scopeKey);
    const usedToday = dayRec && dayRec.day === dayKey ? dayRec.n : 0;
    const isGroupKey = String(scopeKey).startsWith('group:');
    const capBase = isGroupKey
      ? (Number(cfgV.maxPerDayGroup) > 0 ? Number(cfgV.maxPerDayGroup) : 60)
      : (Number(cfgV.maxPerDayPrivate) > 0 ? Number(cfgV.maxPerDayPrivate) : 100);
    const nightQuiet = nowD.getHours() >= 23 || nowD.getHours() < 8;
    const dayCap = Math.max(1, Math.floor(capBase * (nightQuiet ? 0.5 : 1)));
    if (usedToday + 1 > dayCap) {
      throw new Error(\`语音今日额度用完了（今天最多 \${dayCap} 条\${nightQuiet ? '，夜间减半' : ''}），明天再来\`);
    }
`;
if (!s.includes(checkAnchor)) { console.log('ANCHOR_CHECK_MISS'); process.exit(1); }
s = s.replace(checkAnchor, dayCheck + checkAnchor);

s = s.replace("    voiceSendTimes.set(scopeKey, bucket);", "    voiceSendTimes.set(scopeKey, bucket);\n    const d = new Date(at);\n    const dk = d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate();\n    const rec = voiceDayCounter.get(scopeKey);\n    voiceDayCounter.set(scopeKey, rec && rec.day === dk ? { day: dk, n: rec.n + 1 } : { day: dk, n: 1 });");

// 2) 复读护栏：插入 helper + 发送点改写
const helper = fs.readFileSync('E:/qq-bridge/scripts/_debug/qq-dedupe.txt', 'utf8');
const anchor = "  function sendToQQ(key, msg) {";
const i = s.indexOf(anchor);
if (i < 0) { console.log('ANCHOR_SENDTOQQ_MISS'); process.exit(1); }
s = s.slice(0, i) + helper + s.slice(i);

const c1 = s.split("text(escapeCqText(part))").length - 1;
const c2 = s.split("text(escapeCqText(stickerSplit.text))").length - 1;
s = s.split("text(escapeCqText(part))").join("text(escapeCqText(varyIfRepeated(key, part)))");
s = s.split("text(escapeCqText(stickerSplit.text))").join("text(escapeCqText(varyIfRepeated(key, stickerSplit.text)))");
fs.writeFileSync(p, s);
console.log('PATCHED part=' + c1 + ' burst=' + c2 + ' backup=' + bak.split(/[\\\\/]/).pop());
