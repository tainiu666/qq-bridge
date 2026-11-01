import fs from 'node:fs';
const p = 'E:/qq-bridge/config.json';
const c = JSON.parse(fs.readFileSync(p, 'utf8'));
c.socialV2 = c.socialV2 || {};
c.socialV2.qqPacing = Object.assign({ enabled: true, voiceGapMinMs: 6000, voiceGapMaxMs: 14000, sendGapMinMs: 1200, sendGapMaxMs: 3200, riskCooldownMs: 300000 }, c.socialV2.qqPacing || {});
fs.writeFileSync(p, JSON.stringify(c, null, 2) + '\n');
console.log(JSON.stringify(c.socialV2.qqPacing));
