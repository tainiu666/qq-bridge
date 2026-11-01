const fs = require('fs');
const path = require('path');
const social = JSON.parse(fs.readFileSync('E:/qq-bridge/state/social-v2.json', 'utf8'));
const conv = (social.conversations || {})['private:2861213709'] || {};
const agentTok = String(conv.agentToken || '');
const stateDir = 'E:/qq-bridge/state';
const tokFile = fs.readdirSync(stateDir).filter(function (n) { return /console.*token/i.test(n); })[0];
const consoleTok = tokFile ? fs.readFileSync(path.join(stateDir, tokFile), 'utf8').trim() : '';
const text = process.argv[2] || '爸爸你听，这是克隆出来的声音，像不像别人。';
(async () => {
  const res = await fetch('http://127.0.0.1:3100/api/socialV2/send-voice', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-agent-token': agentTok, 'x-console-token': consoleTok },
    body: JSON.stringify({ key: 'private:2861213709', text }),
    signal: AbortSignal.timeout(240000)
  });
  const b = await res.json().catch(() => ({}));
  console.log('HTTP', res.status, JSON.stringify(b).slice(0, 300));
})();
