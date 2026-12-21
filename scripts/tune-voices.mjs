// End-to-end local tuning; rerun the same batch ID to resume after interruption.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const root=fileURLToPath(new URL('../',import.meta.url));
const [id,mode]=process.argv.slice(2);
if(!/^[a-zA-Z0-9_-]+$/.test(id||'') || ![undefined,'--apply','--rollback'].includes(mode))
  throw Error('node scripts/tune-voices.mjs <batch> [--apply|--rollback]');
function run(cmd,args){
  const r=spawnSync(cmd,args,{cwd:root,windowsHide:true,stdio:'inherit'});
  if(r.error)throw r.error;
  if(r.status!==0)process.exit(r.status||1);
}
const batches=[id,id+'-refine'];
if(mode!=='--rollback'){
  for(const batch of batches){
    run(process.execPath,['scripts/voice-autotune.mjs',batch,...(batch===id?[]:['--refine'])]);
    run(process.env.VOICE_CLONE_PY || 'F:/tts/gsv/Scripts/python.exe',['-B','scripts/voice-tune-measure.py',batch]);
  }
}
run(process.execPath,['scripts/voice-tune-select.mjs',...batches,...(mode?[mode]:[])]);
