const fs = require('fs');
const p = 'E:/qq-bridge/src/bridge.js';
let s = fs.readFileSync(p, 'utf8');
const from = "    const lastAt = isVoice ? qqLastVoiceAt : qqLastAnySendAt;\n    if (!lastAt) return;";
const to = "    const lastAt = isVoice ? qqLastVoiceAt : qqLastAnySendAt;\n    if (!lastAt) {\n      // 第一条没有参照点，但必须在这里记时间戳，否则下一条永远拿不到 lastAt（护栏形同虚设）\n      const now = Date.now();\n      if (isVoice) qqLastVoiceAt = now;\n      qqLastAnySendAt = now;\n      return;\n    }";
if (!s.includes(from)) { console.log(s.includes('第一条没有参照点') ? 'ALREADY' : 'NOT_FOUND'); process.exit(0); }
s = s.replace(from, to);
fs.writeFileSync(p, s);
console.log('FIXED');
