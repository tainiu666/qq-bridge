import fs from 'node:fs';
import path from 'node:path';
const ROOT = 'E:/qq-bridge';
const STATE = path.join(ROOT, 'state');
const CT = fs.readFileSync(path.join(STATE, fs.readdirSync(STATE).find((f) => /console.*token/i.test(f))), 'utf8').trim();
const sv = JSON.parse(fs.readFileSync(path.join(STATE, 'social-v2.json'), 'utf8'));
const AT = sv.conversations['private:2861213709'].agentToken;
const t0 = Date.now();
const r = await fetch('http://127.0.0.1:3100/api/socialV2/send-voice', { method: 'POST', headers: { 'x-console-token': CT, 'x-agent-token': AT, 'content-type': 'application/json' }, body: JSON.stringify({ key: 'private:2861213709', text: '显卡在转圈了吧，我这句话是刚算出来的，你听得出快慢吗？' }) });
const txt = await r.text();
let d = {}; try { d = JSON.parse(txt); } catch {}
console.log('OK', d.ok, Math.round((Date.now() - t0) / 100) / 10 + 's', d.file || d.error);