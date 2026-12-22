// Synthetic, no ComfyUI, QA worker, model weights, or live state.
import { spawnSync } from 'node:child_process';
import { strict as assert } from 'node:assert';
import { offlinePython } from './offline-python.mjs';
const python = offlinePython();
for (const file of ['scripts/test-draw-reconcile-terminal.py','tools/test_pose_fill_merge.py']) {
  const result = spawnSync(python,['-B', file], { encoding: 'utf8', windowsHide: true, timeout: 15000, env: {...process.env, PYTHONUTF8:'1'} });
  assert.equal(result.status, 0, String(result.error || result.stderr));
}
const r = spawnSync(python, ['-B', '-'], {
  encoding: 'utf8',
  windowsHide: true,
  timeout: 30000,
  env: { ...process.env, QQB_QA_WORKER: '0', PYTHONUTF8: '1' },
  input: String.raw`
import sys, types
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, 'tools')
import draw_selection as ds

draft = types.ModuleType('draft_rank')
def fake_evaluate(path, score, people=1, identity_src=None, pose_src=None, prompt=''):
    return {'path': path, 'total': float(score), 'reject': False}
draft.evaluate = fake_evaluate
draft.rank = lambda rows: sorted(
    range(len(rows)),
    key=lambda i: (-rows[i].get('total', 0), rows[i].get('seed', 0)),
)
art = types.ModuleType('art_quality')
art.review_art = lambda *a, **k: {}
qa = types.ModuleType('qa')
qa.expected_faces = lambda path: None

reports = {
    'degraded.png': {'backend': 'insightface', 'identity': .99,
                     'detector': {'face': {'degraded': True}}},
    'legacy.png': {'backend': 'insightface', 'identity': .99,
                   'detector': {'degraded': True}},
    'valid.png': {'backend': 'insightface', 'identity': .5,
                  'detector': {'face': {'degraded': False}}},
    'plain.png': {'backend': 'insightface', 'identity': .5},
}
identity = types.ModuleType('identity_check')
identity.evaluate = lambda ref, path: reports[path]

args = SimpleNamespace(seed=17, prompt='offline', visual_target='',
                       rank_refs=['ref.png'], pose_ref=None)

with patch.dict(sys.modules, {
    'draft_rank': draft, 'art_quality': art, 'qa': qa, 'identity_check': identity,
}):
    for name in ('degraded.png', 'legacy.png'):
        row = ds.evaluate(name, 80, args)
        assert row['references'] == [], (name, row)
        assert row['total'] == 80, (name, row)

    for name in ('valid.png', 'plain.png'):
        row = ds.evaluate(name, 80, args)
        assert row['references'] == [{'score': .5, 'backend': 'insightface'}], (name, row)
        assert abs(row['total'] - 76.4) < 1e-6, (name, row)

    rows = [{'review': ds.evaluate('valid.png', 80, args)},
            {'review': ds.evaluate('degraded.png', 80, args)}]
    order = ds.ordered(rows)
    assert all(r['review'].get('partial_comparison') is True for r in rows), rows
    assert all(r['review']['total'] == 80 for r in rows), rows
    assert len(order) == 2, order

print('OK degraded identity excluded; candidates compared on fair fallback')
`
});
assert.equal(r.status, 0, String(r.error || r.stderr));
console.log(r.stdout.trim());
