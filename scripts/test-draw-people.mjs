// 离线单测：只 mock 检测数据，不加载模型、不绘图、不联网、不写质量账本。
// 运行：node --test scripts/test-draw-people.mjs
// Python 可用 PYTHON 环境变量指定；否则依次尝试 PATH 和同机 ComfyUI venv 的解释器（只跑 -B 内联 mock）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PYTHON_CANDIDATES = [
  process.env.PYTHON,
  'python',
  'python3',
  'py',
  'F:/Comfy-Desktop/ComfyUI-Installs/ComfyUI/ComfyUI/.venv/Scripts/python.exe',
  'F:/Comfy-Desktop/ComfyUI-Installs/ComfyUI/.venv/Scripts/python.exe',
  'F:/Comfy-Desktop/ComfyUI-Shared/.venv/Scripts/python.exe',
].filter(Boolean);
let pythonExe = null;

function resolvePython() {
  if (pythonExe) return pythonExe;
  for (const candidate of PYTHON_CANDIDATES) {
    const probe = spawnSync(candidate, ['-B', '--version'], { encoding: 'utf8', timeout: 15000 });
    if (!probe.error && probe.status === 0) return (pythonExe = candidate);
  }
  throw new Error(`找不到可用的 Python，可用 PYTHON 环境变量指定。尝试过: ${PYTHON_CANDIDATES.join(', ')}`);
}

function py(code) {
  const python = resolvePython();
  const r = spawnSync(python, ['-B', '-c', code], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1', PYTHONUTF8: '1' },
    timeout: 30000,
  });
  if (r.error) throw new Error(`无法启动 ${python}: ${r.error.message}`);
  assert.equal(r.status, 0, `python exited ${r.status}\nstdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
  return r.stdout.trim();
}
const pyJSON = (code) => JSON.parse(py(code));

const EXPECTED_FACES_CODE = `
import json, sys
sys.path.insert(0, 'tools')
import qa
cases = [
    ('1girl, 1girl', 1),
    ('masterpiece, 1girl, 1girl, 1boy', 2),
    ('1girl, 1boy', 2),
    ('2girls, 1boy', 3),
    ('2girls, 2girls', 2),
    ('two adults', 2),
    ('2 adults', 2),
    ('two adults standing together', 2),
    ('three people', 3),
    ('two adults and two children', 4),
    ('两位旅客', 2),
    ('两位旅客并肩合照', 2),
    ('三人合照', 3),
    ('三个女孩的合照', 3),
    ('两个成年人并肩合照', 2),
    ('2个人', 2),
    ('一对耳朵', None),
    ('一对眼睛', None),
    ('一对情侣', 2),
    ('情侣合照', 2),
    ('多人合照', None),
    ('group of friends', None),
    ('1girl, solo', 1),
]
out = {}
for prompt, _ in cases:
    qa.png_positive_text = lambda _p, _t=prompt, **_kwargs: _t
    out[prompt] = qa.expected_faces('mock.png')
qa.png_positive_text = lambda _p, **_kwargs: ''
out['__empty__'] = qa.expected_faces('mock.png')
print(json.dumps(out, ensure_ascii=False))
`;

test('expected_faces：明确人数优先、同标签去重、一对耳朵/眼睛不算双人', () => {
  const got = pyJSON(EXPECTED_FACES_CODE);
  const want = {
    '1girl, 1girl': 1,
    'masterpiece, 1girl, 1girl, 1boy': 2,
    '1girl, 1boy': 2,
    '2girls, 1boy': 3,
    '2girls, 2girls': 2,
    'two adults': 2,
    '2 adults': 2,
    'two adults standing together': 2,
    'three people': 3,
    'two adults and two children': 4,
    '两位旅客': 2,
    '两位旅客并肩合照': 2,
    '三人合照': 3,
    '三个女孩的合照': 3,
    '两个成年人并肩合照': 2,
    '2个人': 2,
    '一对耳朵': null,
    '一对眼睛': null,
    '一对情侣': 2,
    '情侣合照': 2,
    '多人合照': null,
    'group of friends': null,
    '1girl, solo': 1,
    '__empty__': null,
  };
  assert.deepEqual(got, want);
});

const JUDGE_CODE = `
import json, sys
sys.path.insert(0, 'tools')
import qa

def make_face(i):
    x, y = 250 + (i % 2) * 180, 250 + (i // 2) * 60
    return {'box': [x, y, x + 220, y + 220]}

def make_hand(i):
    return {'box': [60 + i * 15, 60 + i * 10, 150 + i * 15, 150 + i * 10], 'conf': 0.9}

def verdict(want_faces, want_hands, n_faces, n_hands, flags=None, crop=False):
    p = {'size': [1200, 1200],
         'faces': [make_face(i) for i in range(n_faces)],
         'hands': [make_hand(i) for i in range(n_hands)],
         'flags': list(flags or [])}
    f = {'score': 90.0, 'diagnostics': []}
    v, reasons, warns = qa.judge(f, p, want_faces, want_hands, crop)
    return {'verdict': v, 'reasons': reasons, 'warns': warns}

cases = [
    ('two_people_3_hands', 2, 0, 2, 3),
    ('two_people_4_hands', 2, 0, 2, 4),
    ('two_people_5_hands', 2, 0, 2, 5),
    ('three_people_4_hands', 3, 0, 3, 4),
    ('three_people_6_hands', 3, 0, 3, 6),
    ('three_people_7_hands', 3, 0, 3, 7),
    ('single_person_3_hands', 1, 0, 1, 3),
    ('unknown_two_faces_3_hands', None, 0, 2, 3),
    ('unknown_three_faces_4_hands', None, 0, 3, 4),
    ('single_explicit_hands_4', 1, 4, 1, 4),
    ('two_people_explicit_hands_lower', 2, 3, 2, 4),
    ('two_people_explicit_hands_higher', 2, 5, 2, 5),
    ('two_people_two_hands', 2, 0, 2, 2),
    ('two_people_crop_extra_face_and_4_hands', 2, 0, 3, 4),
]
out = {}
for name, wf, wh, nf, nh in cases:
    out[name] = verdict(wf, wh, nf, nh, crop=(name == 'two_people_crop_extra_face_and_4_hands'))
out['legacy_flags_filtered'] = verdict(2, 0, 2, 3, flags=[
    '检测到 3 只手（置信度≥0.50 且已去重）：疑似多手，重画',
    '检测到 2 张脸：确认是否多人，单人图出现多脸=重画',
    '另有 1 个低置信度疑似手框（0.40）已忽略：这类多半是手臂/膝盖/交叠误检，不据此判多手',
    '检测到 2 张脸：提示词没说人数，先确认是双人/合照还是多脸（不据此硬判多脸）',
    '检测到 3 只手（置信度≥0.50 且已去重）：超过上限 2，疑似多手',
])
out['hand_policy'] = [list(qa.hand_policy(wf, wh)) for wf, wh in [
    (None, 0), (1, 0), (2, 0), (3, 0), (2, 3), (1, 4), (None, 4), (0, 0),
]]
print(json.dumps(out, ensure_ascii=False))
`;

test('judge：明确多人默认上限=人数×2，超2未超限 NEED_EYES，显式 hands 优先，未知人数不放宽', () => {
  const r = pyJSON(JUDGE_CODE);
  const expected = {
    two_people_3_hands: 'NEED_EYES',
    two_people_4_hands: 'NEED_EYES',
    two_people_5_hands: 'FAIL',
    three_people_4_hands: 'NEED_EYES',
    three_people_6_hands: 'NEED_EYES',
    three_people_7_hands: 'FAIL',
    single_person_3_hands: 'FAIL',
    unknown_two_faces_3_hands: 'FAIL',
    unknown_three_faces_4_hands: 'FAIL',
    single_explicit_hands_4: 'WARN',
    two_people_explicit_hands_lower: 'FAIL',
    two_people_explicit_hands_higher: 'NEED_EYES',
    two_people_two_hands: 'WARN',
    two_people_crop_extra_face_and_4_hands: 'NEED_EYES',
    legacy_flags_filtered: 'NEED_EYES',
  };
  for (const [name, verdict] of Object.entries(expected)) {
    assert.equal(r[name].verdict, verdict, `${name}: ${JSON.stringify(r[name])}`);
  }
  for (const name of ['two_people_3_hands', 'two_people_4_hands', 'three_people_4_hands', 'three_people_6_hands', 'two_people_explicit_hands_higher']) {
    assert.ok(r[name].warns.some((w) => w.includes('需人眼核实')), `${name} 应有归属核实提示`);
  }
  for (const name of ['two_people_5_hands', 'three_people_7_hands', 'unknown_two_faces_3_hands']) {
    assert.ok(r[name].reasons.some((x) => x.includes('上限')), `${name} 应超上限 FAIL`);
  }
  assert.equal(r.unknown_two_faces_3_hands.reasons.some((x) => x.includes('上限 2')), true);
  assert.equal(r.legacy_flags_filtered.warns.some((w) => w.includes('重画')), false);
  assert.equal(r.legacy_flags_filtered.warns.some((w) => w.includes('低置信度')), true);
  assert.equal(r.legacy_flags_filtered.warns.some((w) => w.includes('超过上限 2')), false);
  assert.equal(r.legacy_flags_filtered.warns.some((w) => w.includes('提示词没说人数')), false);
  assert.deepEqual(r.hand_policy, [[2, false], [2, false], [4, true], [6, true], [3, true], [4, false], [4, false], [2, false]]);
});

const PRESCREEN_CODE = `
import json, sys
sys.path.insert(0, 'tools')
import detail_prescreen as dp
cases = {}
for name, wf, wh, nf, nh in [
    ('pair_3_hands', 2, 0, 2, 3),
    ('pair_4_hands', 2, 0, 2, 4),
    ('pair_5_hands', 2, 0, 2, 5),
    ('unknown_2_faces_3_hands', None, 0, 2, 3),
    ('explicit_hands_lower', 2, 3, 2, 4),
    ('single_3_hands', 1, 0, 1, 3),
    ('unknown_no_faces_no_hands', None, 0, 0, 0),
]:
    cases[name] = {'flags': dp.build_flags(nf, nh, [], 0.5, want_faces=wf, want_hands=wh),
                   'limit': dp.hand_policy(wf, wh)}
print(json.dumps(cases, ensure_ascii=False))
`;

test('detail_prescreen：提示与总检人数/手数约定一致，不再越权写重画', () => {
  const r = pyJSON(PRESCREEN_CODE);
  for (const name of ['pair_3_hands', 'pair_4_hands']) {
    const flags = r[name].flags.join(' | ');
    assert.match(flags, /超过 2 只但未超上限 4/, name);
    assert.match(flags, /需人眼核实/, name);
    assert.doesNotMatch(flags, /重画|超过上限/, name);
  }
  assert.match(r.pair_5_hands.flags.join(' | '), /超过上限 4.*疑似多手/);
  assert.deepEqual(r.explicit_hands_lower.limit, [3, true]);
  assert.match(r.explicit_hands_lower.flags.join(' | '), /超过上限 3/);
  assert.match(r.single_3_hands.flags.join(' | '), /超过上限 2/);
  assert.match(r.unknown_2_faces_3_hands.flags.join(' | '), /提示词没说人数/);
  assert.match(r.unknown_2_faces_3_hands.flags.join(' | '), /超过上限 2/);
  assert.doesNotMatch(r.unknown_2_faces_3_hands.flags.join(' | '), /重画/);
  assert.doesNotMatch(r.unknown_no_faces_no_hands.flags.join(' | '), /重画/);
  assert.deepEqual(r.unknown_2_faces_3_hands.limit, [2, false]);
});
const CHARACTER_CARD_CODE = `
import json, sys
sys.path.insert(0, 'tools')
import draw_character as dc
sunna = next(k for k in dc._CARDS if 'sunna' in k)
traits = list(dc.character_traits(sunna))
missing = dc.missing_traits('1girl, solo, sunna, standing, city street', '', [(sunna, 0.8)])
outfit = dc.outfit_negative('1girl, solo, sunna, completely nude', '', [(sunna, 0.8)])
conflict = dc.missing_traits('1girl, solo, sunna, mint green hair, green eyes, standing', '', [(sunna, 0.8)])
noacc = dc.missing_traits('1girl, sunna, no accessories', '', [(sunna, 0.8)])
info = dc.card_info(sunna)
print(json.dumps({'traits': traits, 'missing': missing, 'outfit': outfit, 'conflict': conflict, 'noacc': noacc, 'hasCard': info['hasCard'], 'issues': info['issues']}, ensure_ascii=False))
`;

test('draw_character：千夏(Sunna) 角色卡（绿发/绿眼）与服装表，冲突外观不会硬覆盖', () => {
  const r = pyJSON(CHARACTER_CARD_CODE);
  for (const t of ['green hair', 'long wavy hair', 'green eyes', 'pink pupils', 'black hairpins', 'green shuriken hair ornament', 'black choker', 'musical note earring', 'pink nails'])
    assert.ok(r.traits.includes(t), t);
  assert.ok(!r.traits.includes('blonde hair'));
  assert.ok(!r.traits.includes('hazel eyes'));
  for (const t of ['green hair', 'green eyes', 'black hairpins', 'green shuriken hair ornament']) assert.ok(r.missing.includes(t), t);
  assert.match(r.outfit, /white shirt/);
  assert.match(r.outfit, /pink boots/);
  assert.ok(!r.conflict.includes('green hair'), 'prompt 已写绿发时 green hair 按冲突跳过');
  assert.ok(!r.conflict.includes('green eyes'), 'prompt 已写绿眼时 green eyes 按冲突跳过');
  assert.ok(r.conflict.includes('long wavy hair'), '未给出的外观照常补');
  for (const t of ['black hairpins', 'green shuriken hair ornament', 'black choker', 'musical note earring'])
    assert.ok(!r.noacc.includes(t), '不要饰品时不补：' + t);
  assert.ok(r.noacc.includes('green hair'));
  assert.equal(r.hasCard, true);
  assert.deepEqual(r.issues, []);
});

const CARD_OVERRIDE_CODE = `
import json, os, shutil, sys, tempfile
d = tempfile.mkdtemp(prefix='qqb-card-')
try:
    p = os.path.join(d, 'override.json')
    with open(p, 'w', encoding='utf-8') as f:
        json.dump({'version': 1, 'cards': {'zzz_sunna_ilv1.0.safetensors': {'identity': ['blue hair', 'blue eyes'], 'notes': 'override note'}}}, f, ensure_ascii=False)
    os.environ['QQB_LORA_CARD_OVERRIDES'] = p
    sys.path.insert(0, 'tools')
    import draw_character as dc
    sunna = next(k for k in dc._CARDS if 'sunna' in k)
    info = dc.card_info(sunna)
    print(json.dumps({'traits': list(dc.character_traits(sunna)), 'outfit': info['outfit'][:3], 'notes': info['notes'], 'issues': info['issues']}, ensure_ascii=False))
finally:
    shutil.rmtree(d, ignore_errors=True)
`;

test('draw_character：state 覆盖层只改指定字段，原服装保留', () => {
  const r = pyJSON(CARD_OVERRIDE_CODE);
  assert.deepEqual(r.traits, ['blue hair', 'blue eyes']);
  assert.ok(r.outfit.includes('white shirt'));
  assert.equal(r.notes, 'override note');
  assert.deepEqual(r.issues, []);
});

const CARD_SCHEMA_CODE = `
import json, os, shutil, sys, tempfile
from types import SimpleNamespace
d = tempfile.mkdtemp(prefix='qqb-card-schema-')
try:
    p = os.path.join(d, 'cards.json')
    with open(p, 'w', encoding='utf-8') as f:
        json.dump({'version': 2, 'cards': {
            'hero.safetensors': {
                'identity': ['green hair', 'green eyes', 'long hair'],
                'outfit': ['white dress'],
                'triggers': ['hero trigger'],
                'aliases': ['英雄', 'Hero'],
                'recommended_weight': 0.75,
                'weight_range': [0.65, 0.9],
                'outfit_trigger': 'hero_maid',
                'avoid': ['extra ears'],
                'variants': [{'name': 'moonout', 'trigger': 'hero trigger, moonout', 'aliases': ['月装', 'moonout']}],
                'notes': '测试形态'
            }
        }}, f, ensure_ascii=False)
    os.environ['QQB_LORA_CARDS_FILE'] = p
    sys.path.insert(0, 'tools')
    import draw_character as dc
    info = dc.card_info('hero.safetensors')
    variants = dc.variant_triggers('1girl, 月装, smile', 'hero.safetensors')
    no_variant = dc.variant_triggers('1girl, smile', 'hero.safetensors')
    print(json.dumps({'info': info, 'variants': variants, 'no_variant': no_variant,
                      'issues': dc.card_issues('hero.safetensors')}, ensure_ascii=False))
finally:
    shutil.rmtree(d, ignore_errors=True)
`;

test('draw_character：角色卡 v2 可选字段与形态触发词', () => {
  const r = pyJSON(CARD_SCHEMA_CODE);
  assert.deepEqual(r.issues, []);
  assert.deepEqual(r.info.triggers, ['hero trigger']);
  assert.deepEqual(r.info.aliases, ['英雄', 'Hero']);
  assert.equal(r.info.recommended_weight, 0.75);
  assert.deepEqual(r.info.weight_range, [0.65, 0.9]);
  assert.equal(r.info.outfit_trigger, 'hero_maid');
  assert.deepEqual(r.info.avoid, ['extra ears']);
  assert.equal(r.info.variants[0].name, 'moonout');
  assert.deepEqual(r.variants, ['hero trigger, moonout']);
  assert.deepEqual(r.no_variant, []);
});

const CARD_RESOLVE_CODE = `
import json, sys
sys.path.insert(0, 'tools')
import comfy_flow as cf
opts = ['角色/原神/nahida.safetensors', '角色/绝区零/jane.safetensors']
cf.options = lambda kind: list(opts)
cf._lora_cn_map = lambda: {
    'nahida.safetensors': '角色·纳西妲（原神）',
    'jane.safetensors': '角色·简·杜（绝区零）',
}
cf.lora_tuning = lambda name: {'aliases': [], 'trigger': ''}
cf.lora_alias = lambda name: {}
print(json.dumps({
    'nahida': cf.resolve('lora', '纳西妲'),
    'jane_dot': cf.resolve('lora', '简·杜'),
    'jane_flat': cf.resolve('lora', '简杜'),
}, ensure_ascii=False))
`;

test('comfy_flow：中文角色名/省略间隔号别名可解析', () => {
  const r = pyJSON(CARD_RESOLVE_CODE);
  assert.match(r.nahida, /nahida\.safetensors$/);
  assert.match(r.jane_dot, /jane\.safetensors$/);
  assert.match(r.jane_flat, /jane\.safetensors$/);
});

