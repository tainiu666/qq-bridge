const {spawn}=require('child_process');
function t(label, opts){
  return new Promise(res=>{
    const c=spawn('E:/program/tools/yt-dlp.exe',['--no-playlist','-f','bestaudio/best','--extract-audio','--audio-format','wav','--audio-quality','0','-o','E:/qq-bridge/state/_yt/%(ext)s','https://www.bilibili.com/video/av883945086'],Object.assign({windowsHide:true},opts));
    let o='';c.stdout.on('data',b=>o+=b);c.stderr.on('data',b=>o+=b);
    c.on('close',k=>{console.log('['+label+'] EXIT',k,(o.trim().split('\n').slice(-2).join(' | ')).slice(0,200));res();});
  });
}
(async()=>{
  require('fs').mkdirSync('E:/qq-bridge/state/_yt',{recursive:true});
  await t('default',{});
  await t('cwd-bridge',{cwd:'E:/qq-bridge'});
  await t('env-tmp',{cwd:'E:/qq-bridge',env:Object.assign({},process.env,{TMP:'E:/qq-bridge/state/sing-work',TEMP:'E:/qq-bridge/state/sing-work'})});
})();
