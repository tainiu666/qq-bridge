
const fs=require('fs');
const src=fs.readFileSync('E:/qq-bridge/src/bridge.js','utf8').split('\n');
const names=['toolNameLine','roleLine','identityLine','officialLookLine','tokenLine','initialPromptLine','antiAiLine','pathLine','proactiveLine','stickerLine','replyLine','statusLine','attitudeLine','wakeLine','memoryLine','participationLine','preSleepLine','stickerNudge','timeSenseLine'];
let total=0; const rows=[];
for(const n of names){
  // 抓最后一个 const n = ... ; 的字面量近似长度
  let len=0;
  for(let i=0;i<src.length;i++){
    if(src[i].includes('const '+n+' =')){
      len=Math.max(len, src[i].length);
    }
  }
  rows.push([n,len]); total+=len;
}
rows.sort((a,b)=>b[1]-a[1]);
for(const [n,l] of rows) console.log(String(l).padStart(6), n);
console.log('--- 源码行长度合计(近似注入体积):', total);
