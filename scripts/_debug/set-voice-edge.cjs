const fs=require('fs');const p='E:/qq-bridge/config.json';
const j=JSON.parse(fs.readFileSync(p,'utf8'));
j.socialV2=j.socialV2||{};j.socialV2.voice=j.socialV2.voice||{};const v=j.socialV2.voice;
v.tts=Object.assign({},v.tts,{enabled:true,engine:'edge',voice:'zh-CN-XiaoyiNeural',edgeRate:'+3%',pitch:'+8Hz',pythonPath:'F:/tts/venv/Scripts/python.exe',maxChars:200,keep:60});
fs.writeFileSync(p,JSON.stringify(j,null,2),'utf8');
console.log('voice.tts=',JSON.stringify(v.tts));
