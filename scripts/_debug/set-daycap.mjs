import fs from 'node:fs';
const p = 'E:/qq-bridge/config.json';
const c = JSON.parse(fs.readFileSync(p, 'utf8'));
c.socialV2 = c.socialV2 || {}; c.socialV2.voice = c.socialV2.voice || {};
const v = c.socialV2.voice;
const mode = process.argv[2] || 'apply';
if (mode === 'apply') {
  v.maxPerDayGroup = 60; v.maxPerDayPrivate = 100;
  v.maxPerMinute = v.maxPerMinute || 15; v.maxPerHour = v.maxPerHour || 120;
} else if (mode === 'test') {
  v.maxPerDayPrivate = 1;
} else if (mode === 'restore') {
  v.maxPerDayPrivate = 100;
}
fs.writeFileSync(p, JSON.stringify(c, null, 2) + '\n');
console.log(mode, JSON.stringify({ min: v.maxPerMinute, hour: v.maxPerHour, dayG: v.maxPerDayGroup, dayP: v.maxPerDayPrivate }));
