import fs from 'node:fs';
const p = 'E:/qq-bridge/config.json';
const c = JSON.parse(fs.readFileSync(p, 'utf8'));
c.socialV2 = c.socialV2 || {};
c.socialV2.voice = c.socialV2.voice || {};
c.socialV2.voice.maxPerMinute = 15;
c.socialV2.voice.maxPerHour = 120;
fs.writeFileSync(p, JSON.stringify(c, null, 2) + '\n');
console.log(JSON.stringify({ maxPerMinute: c.socialV2.voice.maxPerMinute, maxPerHour: c.socialV2.voice.maxPerHour }));
