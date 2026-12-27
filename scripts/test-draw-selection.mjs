// Synthetic, no ComfyUI, QA worker or live ledger.
import { spawnSync } from 'node:child_process';
import { strict as assert } from 'node:assert';
import path from 'node:path';
import { homedir } from 'node:os';
import { existsSync } from 'node:fs';
const python = [process.env.COMFY_PY, process.env.PYTHON, process.env.DSH_PYTHON,
  path.join(homedir(), '.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/python/python.exe')]
  .find(p => p && existsSync(p)) || 'python3';
const r = spawnSync(python, ['-B', '-'], {
  encoding:'utf8', windowsHide:true, timeout:30000,
  env:{...process.env, QQB_QA_WORKER:'0', PYTHONUTF8:'1'},
  input:String.raw`
import sys, json, tempfile, os
from types import SimpleNamespace
sys.path.insert(0, 'tools')
from PIL import Image
import draw_selection as ds, pose_local as pose, draw_repair as repair
from unittest.mock import patch
import draw_hq2 as hq
def run(original, allow=False):
    a = SimpleNamespace(seed=17, check=True, retry=3, retry_on_quality_failure=allow)
    return list(ds.attempts(a,original,[17,19,21]))
assert [x[2] for x in run(-1)] == [17,19,21]
assert len(run(17)) == 1 and len(run(17,True)) == 3
rows = [dict(review=dict(seed=i, total=s, base_total=t, reject=bad, pose=p)) for
        i,s,t,bad,p in [(17,99,85,False,None),(19,94,91,False,.9),(21,100,100,True,.99)]]
assert ds.ordered(rows) == [19,17]
assert all(r['review']['partial_comparison'] for r in rows)
# Technical scores tie. Aesthetic and target similarity should decide, never rescue a reject.
comp = [dict(review=dict(seed=i,total=95,base_total=95,reject=i==3,
        aesthetic=4+i,semantic=.2+i*.04,hands=dict(penalty=0))) for i in (1,2,3)]
assert ds.ordered(comp) == [2,1] and ds.ordered(comp) == [2,1]
del comp[0]['review']['semantic']
del comp[1]['review']['aesthetic']
assert ds.ordered(comp) == [1,2]
comp[0]['review']['hands']['penalty'] = 6
assert ds.ordered(comp) == [2,1]
import art_quality
with patch.object(art_quality,'backend',side_effect=OSError('offline')):
    assert art_quality.assess('missing')['backend']=='unavailable'
a = SimpleNamespace(draft_variants=2, seed=17,deadline=200.,tag='test')
with patch.object(hq,'run',side_effect=TimeoutError('timeout')) as mock:
    try:
        hq.prepare_drafts(a,clock=lambda:0,log=lambda _:None)
        raise AssertionError('continued after timeout')
    except SystemExit:
        assert mock.call_count == 1 and a.seed == 17
points = [[i*5,i*7,.95] for i in range(17)]
assert pose.usable(points) and not pose.usable(points[:10])
p = dict(width=100,height=150,poses=[points])
assert pose.similarity(p,p) == 1 and pose.similarity(p,dict(poses=[])) is None
q = dict(p, poses=[[[x,150-y,c] for x,y,c in points]])
assert pose.similarity(p,q) < .5
with tempfile.TemporaryDirectory() as tmp:
    dest = os.path.join(tmp,'pose.png')
    Image.new('RGB',(64,64),(81,17,65)).save(dest)
    assert art_quality.hand_tones(dest,[[0,0,64,64]]) == ['偏紫红 #511141']
    import draft_sheet
    a = SimpleNamespace(draft_variants=2, draft_only=True, multidimensional=True,
                        seed=41, deadline=900., tag='offline', out_dir=tmp)
    def mock_review(path, score, args):
        return dict(seed=args.seed, total=score, base_total=score, reject=args.seed==41,
                    hands=dict(boxes=[[0,0,64,64]],center_colors=['偏紫红 #511141']))
    with patch.object(ds,'evaluate',side_effect=mock_review), patch.object(draft_sheet,'_prescreen',return_value={}):
        result=hq.prepare_drafts(a,run_fn=lambda a:dict(path=dest, check=98),
            cleanup_fn=lambda *args:[],clock=lambda:0,log=lambda _:None)
    assert result['sheet']['seeds']=={'A':42} and result['ranked']==[42]
    assert result['sheet']['hand_colors']=={'A':['偏紫红 #511141']}
    assert os.path.exists(result['sheet']['path'])
    a2 = SimpleNamespace(prompt='prompt A, 1girl, standing', alt_prompts=['prompt B, 1girl, soft light'],
                         draft_variants=2, draft_only=False, multidimensional=True,
                         seed=7, deadline=900., tag='ab', out_dir=tmp)
    with patch.object(ds,'evaluate',side_effect=mock_review), patch.object(draft_sheet,'_prescreen',return_value={}):
        result2=hq.prepare_drafts(a2,run_fn=lambda a:dict(path=dest, check=95 if a.prompt.startswith('prompt B') else 80),
            cleanup_fn=lambda *args:[],clock=lambda:0,log=lambda _:None)
    assert result2['chosen_prompt_index']==1 and result2['variants']==2
    assert a2.prompt.startswith('prompt B') and a2.seed==7
    pose.render(p, dest)
    with Image.open(dest) as im:
        assert im.size == (100,150) and im.getbbox()
    assert ds.regions('[{"kind":"face","box":[0,0,99,149]}]',dest)
    try:
        ds.regions('[{"kind":"hand","box":[0,0,150,149]}]',dest)
        raise AssertionError('out of bounds')
    except ValueError:
        pass
    im=Image.effect_noise((200,200),64)
    im.save(dest)
    box=[50,50,150,150]
    assert not repair._localized_blur(dest,box)
    im.paste(127,tuple(box))
    im.save(dest)
    assert repair._localized_blur(dest,box)
print('OK retry, timeout, ranking, pose, regions, blur')
`
});
assert.equal(r.status, 0, String(r.error || r.stderr));
console.log(r.stdout.trim());
