import { offlinePython } from './offline-python.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const probe = String.raw`
import sys, time, tempfile, pathlib
from unittest.mock import patch
sys.path.insert(0, 'tools')
import draw_batch, draw_jobs, draw_policy
g = {'1':dict(class_type='KSampler',inputs=dict(seed=11,model=['0',0],steps=12)),
     '2':dict(class_type='VAEDecode',inputs=dict(samples=['1',0])),
     '3':dict(class_type='SaveImage',inputs=dict(images=['2',0],filename_prefix='draft'))}
seeds = list(range(11,17))
ids = draw_batch.expand(g,'3',seeds)
assert len(set(ids))==6
for key,seed in zip(ids,seeds):
    sampler=g[g[g[key]['inputs']['images'][0]]['inputs']['samples'][0]]['inputs']
    assert sampler == dict(seed=seed,model=['0',0],steps=12)
outs = {i:dict(images=[dict(filename=i+'.png')]) for i in reversed(ids)}
h = {'p':dict(outputs=outs,status=dict(completed=True))}
def wait():
    return draw_policy.wait_for_images(lambda *a,**kw:h,'p',ids,time.monotonic()+2,strict_batch=True)[0]
assert [i['filename'] for i in wait()]==[k+'.png' for k in ids]
last = outs.pop(ids[-1])
try: wait()
except RuntimeError: pass
else: raise AssertionError('partial batch')
with tempfile.TemporaryDirectory() as t:
    f=str(pathlib.Path(t)/'ledger')
    draw_jobs.append_job(dict(prompt_id='p',draft=True,seeds=seeds,save_ids=ids,seed=11,out_dir=t),file=f)
    def reconcile():
        return draw_jobs.reconcile_pending(file=f,fetch=lambda pid:h,download=lambda img:img['filename'])
    with patch.object(draw_jobs,'stamp_reconciled') as stamp:
        assert not reconcile()
        outs[ids[-1]]=last
        assert reconcile()
        assert [(c.args[0],c.args[1]['seed']) for c in stamp.call_args_list]==[(k+'.png',s) for k,s in zip(ids,seeds)]
`;
const r = spawnSync(offlinePython(), ['-c',probe], {
  windowsHide:true, cwd:fileURLToPath(new URL('../',import.meta.url)), encoding:'utf8', env:{...process.env,PYTHONUTF8:'1'}
});
assert.equal(r.status,0,r.stderr);
