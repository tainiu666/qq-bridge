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
