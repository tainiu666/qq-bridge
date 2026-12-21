#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""身份/保真画图链路离线回归（合成图，不联网、不碰正式 state/服务）。

覆盖：
  - identity_check.py：同图分数高、明显不同图更低、无脸 UNKNOWN/NO_FACE、
    --min-identity 达标/不达标/算不出分的退出码、--json 字段、可选 --hand-probe。
  - fidelity_check.py：旧字段与旧判定/退出码仍在；新增抗画幅辅助指标；
    源图/成图比例差异 > 2% 时给出「比例不同，SSIM 参考性下降，看辅助指标」。
  - 缺 cv2/torch/ultralytics 时相关子测跳过并说明，经典后备用 numpy/PIL 照常测。
"""
import importlib.util
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

try:
    import numpy as np
    from PIL import Image, ImageDraw, ImageEnhance
except Exception as e:  # 极简环境：没有 numpy/PIL 时优雅跳过，不把「没跑」当通过也不误报失败
    print('SKIP: 缺少 numpy/PIL，身份/保真图测无法运行：%s' % e)
    sys.exit(0)

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, HERE)
import identity_check as ic  # noqa: E402
import fidelity_check as fc  # noqa: E402

IDENTITY = os.path.join(HERE, 'identity_check.py')
FIDELITY = os.path.join(HERE, 'fidelity_check.py')


def make_face(bg=(210, 190, 170), skin=(238, 200, 170), hair=(60, 40, 30),
              shirt=(50, 90, 160), eyes=(30, 30, 60), shift=0):
    im = Image.new('RGB', (512, 512), bg)
    d = ImageDraw.Draw(im)
    x = shift
    d.rectangle((0, 0, 512, 110), fill=hair)
    d.ellipse((126 + x, 90, 386 + x, 380), fill=skin)
    d.ellipse((160 + x, 70, 360 + x, 170), fill=hair)
    d.ellipse((190 + x, 195, 235 + x, 230), fill=(255, 255, 255))
    d.ellipse((277 + x, 195, 322 + x, 230), fill=(255, 255, 255))
    d.ellipse((205 + x, 204, 225 + x, 224), fill=eyes)
    d.ellipse((287 + x, 204, 307 + x, 224), fill=eyes)
    d.polygon([(256 + x, 225), (245 + x, 285), (267 + x, 285)], fill=(210, 160, 130))
    d.arc((210 + x, 290, 305 + x, 345), 10, 170, fill=(170, 40, 60), width=7)
    d.rectangle((120, 380, 392, 512), fill=shirt)
    return im


def run_script(script, *args, env=None):
    e = dict(os.environ, QQB_IDENTITY_BACKEND='classic_cv')
    e['PYTHONIOENCODING'] = 'utf-8'
    e['PYTHONUTF8'] = '1'
    e['PYTHONDONTWRITEBYTECODE'] = '1'
    if env:
        e.update(env)
    return subprocess.run([sys.executable, script, *args], capture_output=True,
                          text=True, encoding='utf-8', cwd=ROOT, env=e)


class IdentityCheckTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp(prefix='identity-check-test-')
        cls.same_img = make_face()
        cls.other_img = make_face(bg=(40, 80, 120), skin=(160, 110, 90),
                                  hair=(200, 190, 60), shirt=(150, 40, 90),
                                  eyes=(0, 0, 0), shift=12)
        rng = np.random.default_rng(7)
        noisy = np.asarray(cls.same_img, dtype=np.int16)
        noisy = np.clip(noisy + rng.normal(0, 12, noisy.shape).astype(np.int16), 0, 255).astype(np.uint8)
        cls.noisy_img = Image.fromarray(noisy)
        cls.blank_img = Image.new('RGB', (512, 512), (128, 128, 128))

        cls.same_path = os.path.join(cls.tmp, 'same.png')
        cls.other_path = os.path.join(cls.tmp, 'other.png')
        cls.noisy_path = os.path.join(cls.tmp, 'noisy.png')
        cls.blank_path = os.path.join(cls.tmp, 'blank.png')
        cls.same_img.save(cls.same_path)
        cls.other_img.save(cls.other_path)
        cls.noisy_img.save(cls.noisy_path)
        cls.blank_img.save(cls.blank_path)

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def json_run(self, *args, env=None):
        r = run_script(IDENTITY, *args, env=env)
        try:
            data = json.loads(r.stdout) if r.stdout.strip() else None
        except Exception as e:
            self.fail('stdout 不是合法 JSON（exit=%s）：%s\n%s' % (r.returncode, e, r.stdout[:800]))
        return r, data

    def test_thresholds_and_classifier(self):
        self.assertEqual(ic.THRESHOLDS['standard'], {'keep': 0.78, 'warn': 0.55})
        self.assertEqual(ic.THRESHOLDS['classic'], {'keep': 0.85, 'warn': 0.65})
        self.assertEqual(ic.classify_verdict(0.78, 'insightface'), 'KEEP')
        self.assertEqual(ic.classify_verdict(0.77, 'insightface'), 'WARN')
        self.assertEqual(ic.classify_verdict(0.55, 'insightface'), 'WARN')
        self.assertEqual(ic.classify_verdict(0.54, 'insightface'), 'DIFFERENT')
        self.assertEqual(ic.classify_verdict(0.85, 'classic_cv'), 'KEEP')
        self.assertEqual(ic.classify_verdict(0.84, 'classic_cv'), 'WARN')
        self.assertEqual(ic.classify_verdict(0.65, 'classic_cv'), 'WARN')
        self.assertEqual(ic.classify_verdict(0.64, 'classic_cv'), 'DIFFERENT')
        self.assertEqual(ic.classify_verdict(None, 'classic_cv'), 'UNKNOWN')
        self.assertEqual(ic.classify_verdict(None, 'insightface'), 'UNKNOWN')

    def test_same_high_different_lower_with_classic_backend(self):
        r_same, same = self.json_run('--src', self.same_path, '--gen', self.same_path,
                                     '--face-model', 'none', '--json')
        self.assertEqual(r_same.returncode, 0, r_same.stderr)
        for key in ('available', 'backend', 'identity', 'verdict', 'faces_src', 'faces_gen', 'note', 'reasons'):
            self.assertIn(key, same)
        self.assertTrue(same['available'])
        self.assertEqual(same['backend'], 'classic_cv')
        self.assertEqual(same['verdict'], 'KEEP')
        self.assertGreaterEqual(same['identity'], 0.85)
        self.assertEqual(same['faces_src'], [])
        self.assertEqual(same['faces_gen'], [])
        self.assertEqual(same['face_regions']['src']['mode'], 'center')
        self.assertIn('区分力有限', same['note'])

        r_other, other = self.json_run('--src', self.same_path, '--gen', self.other_path,
                                       '--face-model', 'none', '--json')
        self.assertEqual(r_other.returncode, 0, r_other.stderr)
        self.assertEqual(r_other.returncode, 0, '不给 --min-identity 时只报告不拦截')
        self.assertLess(other['identity'], same['identity'] - 0.25)
        self.assertLess(other['identity'], 0.65)
        self.assertEqual(other['verdict'], 'DIFFERENT')

        r_noisy, noisy = self.json_run('--src', self.same_path, '--gen', self.noisy_path,
                                       '--face-model', 'none', '--json')
        self.assertEqual(r_noisy.returncode, 0, r_noisy.stderr)
        self.assertGreater(noisy['identity'], other['identity'] + 0.25)
        self.assertGreaterEqual(noisy['identity'], 0.65)

        # 文本模式保留可读字段
        r_text = run_script(IDENTITY, '--src', self.same_path, '--gen', self.same_path,
                            '--face-model', 'none')
        self.assertEqual(r_text.returncode, 0, r_text.stderr)
        self.assertIn('IDENTITY=', r_text.stdout)
        self.assertIn('VERDICT=KEEP', r_text.stdout)
        self.assertIn('BACKEND=classic_cv', r_text.stdout)

    def test_min_identity_gate_exit_codes(self):
        r, report = self.json_run('--src', self.same_path, '--gen', self.other_path,
                                  '--face-model', 'none', '--json', '--min-identity', '0.99')
        self.assertEqual(r.returncode, 1, '低于 --min-identity 必须退出 1')
        self.assertFalse(report['passed'])
        self.assertIn('min_identity', report)
        self.assertTrue(any('门禁' in x for x in report['reasons']))
        self.assertTrue(('不达标' in r.stderr) or ('min-identity' in r.stderr))

        r_ok, ok = self.json_run('--src', self.same_path, '--gen', self.same_path,
                                 '--face-model', 'none', '--json', '--min-identity', '0.90')
        self.assertEqual(r_ok.returncode, 0, r_ok.stderr)
        self.assertTrue(ok['passed'])

        r_missing = run_script(IDENTITY, '--src', os.path.join(self.tmp, 'missing.png'),
                               '--gen', self.same_path, '--min-identity', '0.5', '--json')
        self.assertEqual(r_missing.returncode, 2, '源图读不出来应为 2')

        r_bad = run_script(IDENTITY, '--src', self.same_path, '--gen', self.same_path,
                           '--face-model', 'none', '--min-identity', '1.5')
        self.assertEqual(r_bad.returncode, 2, '--min-identity 超出 0..1 应为 2')

    def test_no_face_returns_unknown_not_pass(self):
        has_torch = importlib.util.find_spec('torch') is not None
        has_ultra = importlib.util.find_spec('ultralytics') is not None
        model, note = ic.resolve_model_path(None, 'QQB_FACE_MODEL', ic.DEFAULT_FACE_MODEL)
        if not (has_torch and has_ultra and model):
            self.skipTest('没有 torch/ultralytics 或本地人脸模型，跳过真实无脸检测：%s' % note)
        r, report = self.json_run('--src', self.same_path, '--gen', self.blank_path,
                                  '--json', '--face-model', model)
        self.assertEqual(r.returncode, 0, '没给 --min-identity 只报告不拦截：' + r.stderr)
        self.assertFalse(report['available'])
        self.assertIsNone(report['identity'])
        self.assertEqual(report['verdict'], 'UNKNOWN')
        self.assertEqual(report['backend'], 'none')
        self.assertTrue(report['detector']['face']['used'])
        self.assertTrue(any('NO_FACE' in x for x in report['reasons']))
        self.assertEqual(report['faces_src'], [])
        self.assertEqual(report['faces_gen'], [])

        r_gate, report_gate = self.json_run('--src', self.same_path, '--gen', self.blank_path,
                                            '--json', '--face-model', model,
                                            '--min-identity', '0.5')
        self.assertEqual(r_gate.returncode, 1, '算不出分又给了 --min-identity 应退出 1')
        self.assertIsNone(report_gate['identity'])
        self.assertEqual(report_gate['verdict'], 'UNKNOWN')
        self.assertTrue(('不达标' in r_gate.stderr) or ('min-identity' in r_gate.stderr))

    def test_hand_probe_is_optional_and_graceful(self):
        # 不带 --hand-probe 时 JSON 里不该多出字段（保持向后兼容）
        r_plain, plain = self.json_run('--src', self.same_path, '--gen', self.same_path,
                                       '--face-model', 'none', '--json')
        self.assertEqual(r_plain.returncode, 0, r_plain.stderr)
        self.assertNotIn('hand_probe', plain)

        r_h, report = self.json_run('--src', self.same_path, '--gen', self.other_path,
                                    '--face-model', 'none', '--json', '--hand-probe')
        self.assertEqual(r_h.returncode, 0, r_h.stderr)
        hp = report.get('hand_probe')
        self.assertIsInstance(hp, dict)
        self.assertIn('available', hp)
        self.assertIn('flag' + 's', hp)
        self.assertIn('note', hp)
        self.assertIn('关键点', hp['note'])
        if hp['available']:
            for key in ('count_src', 'count_gen', 'hands_src', 'hands_gen'):
                self.assertIn(key, hp)
            self.assertTrue(os.path.isfile(hp['model']))
        else:
            self.assertTrue(hp.get('skipped'), '手部模型不可用时必须写明 skipped 原因')
        self.assertFalse(hp['finger_anomaly']['checked'])

    def test_fidelity_old_fields_and_aspect_warning(self):
        # 旧字段齐全、旧判定/退出码语义不变
        r_same = run_script(FIDELITY, '--src', self.same_path, '--gen', self.same_path, '--json')
        self.assertEqual(r_same.returncode, 0, r_same.stderr)
        same = json.loads(r_same.stdout)
        old_keys = {'src', 'gen', 'denoise', 'ssim', 'whole_ssim', 'panel', 'scored',
                    'edge_f1', 'worst_cell', 'worst_ssim', 'blocks', 'rgb_shift',
                    'sat_shift', 'verdict', 'advice'}
        self.assertTrue(old_keys <= set(same), '缺少旧 JSON 字段：%s' % (old_keys - set(same)))
        for key in ('histogram_similarity', 'phash_similarity', 'edge_structure', 'aspect_warning'):
            self.assertIn(key, same)
        self.assertAlmostEqual(same['ssim'], 1.0, places=3)
        self.assertEqual(same['verdict'], 'KEEP')
        self.assertFalse(same['aspect_warning'])

        # 画幅比例 4:3 vs 1:1（差异 33% > 2%）→ 标注，但旧 verdict 阈值不因此改动
        aspect_path = os.path.join(self.tmp, 'aspect_43.png')
        self.same_img.resize((512, 384), Image.LANCZOS).save(aspect_path)
        r_asp = run_script(FIDELITY, '--src', self.same_path, '--gen', aspect_path, '--json')
        self.assertEqual(r_asp.returncode, 0, r_asp.stderr)
        asp = json.loads(r_asp.stdout)
        self.assertTrue(old_keys <= set(asp))
        self.assertTrue(asp['aspect_warning'])
        self.assertIn('比例不同，SSIM 参考性下降，看辅助指标', asp.get('aspect_note', ''))
        self.assertGreaterEqual(asp['histogram_similarity'], 0.8)
        self.assertGreaterEqual(asp['phash_similarity'], 0.8)
        self.assertGreaterEqual(asp['edge_structure'], 0.7)

        r_txt = run_script(FIDELITY, '--src', self.same_path, '--gen', aspect_path)
        self.assertEqual(r_txt.returncode, 0, r_txt.stderr)
        self.assertIn('比例不同，SSIM 参考性下降，看辅助指标', r_txt.stdout)
        self.assertIn('HIST_SIM=', r_txt.stdout)

        # 旧退出码：硬门槛不达标 1；源图不存在 2；verdict 线不变
        r_hard = run_script(FIDELITY, '--src', self.same_path, '--gen', self.other_path,
                            '--min-ssim', '0.99', '--json')
        self.assertEqual(r_hard.returncode, 1, '旧硬门槛语义应保持')
        hard = json.loads(r_hard.stdout)
        self.assertEqual(hard['verdict'], 'FAIL')
        r_missing = run_script(FIDELITY, '--src', os.path.join(self.tmp, 'missing.png'),
                               '--gen', self.same_path, '--min-ssim', '0.8')
        self.assertEqual(r_missing.returncode, 2, '读不出源图应为 2')
        self.assertEqual(fc.verdict_of(0.88), 'KEEP')
        self.assertEqual(fc.verdict_of(0.72), 'WARN')
        self.assertEqual(fc.verdict_of(0.7199), 'FAIL')


if __name__ == '__main__':
    unittest.main(verbosity=2)
