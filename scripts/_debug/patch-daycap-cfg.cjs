const fs = require('fs');
const p = 'E:/qq-bridge/src/bridge.js';
let s = fs.readFileSync(p, 'utf8');
if (s.includes('maxPerDayGroup:')) { console.log('ALREADY'); process.exit(0); }
// 1) 默认配置块
s = s.replace("    maxPerMinute: 15,\n    maxPerHour: 120,", "    maxPerMinute: 15,\n    maxPerHour: 120,\n    maxPerDayGroup: 60,\n    maxPerDayPrivate: 100,");
// 2) voiceCfg() 透传（不在这里取出来，调用方就永远拿不到，日额度形同虚设）
s = s.replace("      maxPerHour: Number(v.maxPerHour) >= 0 ? Number(v.maxPerHour) : 120,", "      maxPerHour: Number(v.maxPerHour) >= 0 ? Number(v.maxPerHour) : 120,\n      maxPerDayGroup: Number(v.maxPerDayGroup) > 0 ? Number(v.maxPerDayGroup) : 60,\n      maxPerDayPrivate: Number(v.maxPerDayPrivate) > 0 ? Number(v.maxPerDayPrivate) : 100,");
fs.writeFileSync(p, s);
console.log('PATCHED', s.includes('maxPerDayPrivate: Number(v.maxPerDayPrivate)') ? 'cfg-ok' : 'cfg-miss');
