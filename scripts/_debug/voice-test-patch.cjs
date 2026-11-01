const fs=require('fs');const p='E:/qq-bridge/scripts/voice-test.mjs';
let s=fs.readFileSync(p,'utf8');
s=s.replace("const token = conv.agentToken;", "const token = conv.agentToken;\nconst consoleToken = fs.readFileSync('E:/qq-bridge/state/console-token', 'utf8').trim();");
s=s.replace("headers: { 'content-type': 'application/json', 'x-agent-token': token },", "headers: { 'content-type': 'application/json', 'x-agent-token': token, 'x-console-token': consoleToken },");
fs.writeFileSync(p,s);console.log('OK');
