
const fs=require('fs');
const st=JSON.parse(fs.readFileSync('E:/qq-bridge/state/social-v2.json','utf8'));
const key='group:780075412';
const agentToken=st.conversations[key].agentToken;
const consoleToken=fs.readFileSync('E:/qq-bridge/state/console-token','utf8').trim();
(async()=>{
  const r=await fetch('http://127.0.0.1:3100/api/socialV2/prompt?key='+encodeURIComponent(key),{headers:{'x-agent-token':agentToken,'x-console-token':consoleToken}});
  const j=await r.json();
  const hint=j.role&&j.role.hint||'';
  console.log('status',r.status,'role',j.role&&j.role.name,'scope',j.role&&j.role.scope,'len',hint.length);
  console.log('hasToolLine',hint.includes('工具名·逐字复制'),'hasLuma',hint.includes('mcp__snowluma__（是 luma'));
  console.log('head', hint.slice(0,90).replace(/\n/g,' | '));
})();
