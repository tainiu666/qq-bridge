
const fs=require('fs'), path=require('path');
const src=fs.readFileSync('E:/qq-bridge/src/bridge.js','utf8');
const A='  function officialLookHintV2() {';
const B='  function buildWakePromptV2(key, reason) {';
const body=src.slice(src.indexOf(A), src.indexOf(B));
const fn=new Function('cfg','path','STATE_DIR','fs', body + '\nreturn officialLookHintV2();');
const out=fn({sessionCwd:'E:/qq-bridge/state/agents'}, path, 'E:/qq-bridge/state', fs);
console.log('LEN', out.length, 'hasLiteralBackslashN', /\\\\n/.test(out), 'realNewlines', (out.match(/\n/g)||[]).length);
console.log('----- 渲染预览 -----');
console.log(out);
