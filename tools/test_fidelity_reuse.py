# -*- coding: utf-8 -*-
"""fidelity_check 的精简离线测试：验证 whole 复用 s、分栏仍独立计算。

覆盖：
  - whole：ssim_map 只调用 1 次，whole_ssim 直接复用 ssim（不重复计算）；
  - left/right/auto 分栏：ssim_map 调用 2 次，栏内 ssim 与整图 whole_ssim 各自独立；
  - compose 图显式 --src-panel whole：仍只算 1 次，whole_ssim == ssim。
合成图全程用 numpy/PIL 在 .dispatch-tmp 下生成，测试结束清理。
"""
import io
import json
import os
import shutil
import sys
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout

import numpy as np
from PIL import Image, PngImagePlugin

TOOLS = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(TOOLS)
if TOOLS not in sys.path:
    sys.path.insert(0, TOOLS)
import fidelity_check as fc  # noqa: E402

LEFT_W, H = 40, 64
GAP = 20
RIGHT_W = 56
KEY = 'qq_reference_left_size'


def pattern(w, h, seed):
    rng = np.random.default_rng(seed)
    return Image.fromarray(rng.integers(0, 256, (h, w, 3), dtype=np.uint8), 'RGB')


def save_compose(path, left, right):
    full = Image.new('RGB', (left.width + GAP + right.width, H), (255, 255, 255))
    full.paste(left, (0, 0))
    full.paste(right, (left.width + GAP, 0))
    info = PngImagePlugin.PngInfo()
    info.add_text(KEY, '%dx%d' % (left.width, left.height))
    full.save(path, pnginfo=info)
    return full


class FidelityReuseTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        tmp_root = os.path.join(ROOT, '.dispatch-tmp')
        os.makedirs(tmp_root, exist_ok=True)
        cls.tmp = tempfile.mkdtemp(prefix='fidelity-reuse-', dir=tmp_root)
        cls.left = pattern(LEFT_W, H, 1)
        cls.right = pattern(RIGHT_W, H, 2)
        cls.gen_same = pattern(LEFT_W, H, 1)
        cls.compose_path = os.path.join(cls.tmp, 'combo.png')
        cls.full = save_compose(cls.compose_path, cls.left, cls.right)
        cls.plain_path = os.path.join(cls.tmp, 'plain.png')
        cls.left.save(cls.plain_path)
        cls.gen_path = os.path.join(cls.tmp, 'gen.png')
        cls.gen_same.save(cls.gen_path)
        cls.hits = 0

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def run_cli(self, *args):
        original = fc.ssim_map
        calls = {'n': 0}

        def counting(a, b, *rest, **kw):
            calls['n'] += 1
            return original(a, b, *rest, **kw)

        fc.ssim_map = counting
        out, err = io.StringIO(), io.StringIO()
        old_argv = sys.argv
        sys.argv = ['fidelity_check.py'] + list(args)
        try:
            with redirect_stdout(out), redirect_stderr(err):
                code = fc.main()
        finally:
            sys.argv = old_argv
            fc.ssim_map = original
        return code, out.getvalue(), err.getvalue(), calls['n']

    def direct_whole(self, gen_img):
        si = Image.open(self.compose_path).convert('RGB')
        gi = gen_img.convert('RGB')
        return float(fc.ssim_map(fc.gray_arr(si, si.size),
                                  fc.gray_arr(gi, si.size)).mean())

    def test_whole_reuses_single_computation(self):
        code, out, err, n = self.run_cli('--src', self.plain_path, '--gen',
                                        self.gen_path, '--src-panel', 'whole', '--json')
        self.assertEqual(code, 0, err)
        self.assertEqual(n, 1, 'whole 不应重复计算整图 SSIM')
        rep = json.loads(out)
        self.assertEqual(rep['panel'], 'whole')
        self.assertEqual(rep['ssim'], rep['whole_ssim'])
        self.assertEqual(rep['ssim'], 1.0)

    def test_whole_default_on_plain_image_also_single(self):
        code, out, err, n = self.run_cli('--src', self.plain_path, '--gen',
                                        self.gen_path, '--json')
        self.assertEqual(code, 0, err)
        self.assertEqual(n, 1)
        rep = json.loads(out)
        self.assertEqual(rep['panel'], 'whole')
        self.assertEqual(rep['ssim'], rep['whole_ssim'])

    def test_panel_left_independent_from_whole(self):
        gen = pattern(LEFT_W, H, 7)
        gpath = os.path.join(self.tmp, 'gen_left.png')
        gen.save(gpath)
        expected_whole = self.direct_whole(gen)
        code, out, err, n = self.run_cli('--src', self.compose_path, '--gen', gpath,
                                        '--src-panel', 'left', '--json')
        self.assertEqual(code, 0, err)
        self.assertEqual(n, 2, '分栏需要：栏内 1 次 + 整图参考 1 次')
        rep = json.loads(out)
        self.assertEqual(rep['panel'], 'left')
        self.assertAlmostEqual(rep['whole_ssim'], round(expected_whole, 4), places=4)
        self.assertNotEqual(rep['ssim'], rep['whole_ssim'],
                            '左栏分数不应等于整图分数')

    def test_panel_right_differs_from_left_and_auto(self):
        gen = pattern(LEFT_W, H, 7)
        gpath = os.path.join(self.tmp, 'gen_right.png')
        gen.save(gpath)
        # refs.reference_panels 对右栏返回的 box 不是 PIL crop 的 (l,t,r,b) 语义，
        # 这里注入正确的合成图几何来单独验证 fidelity_check 的 right 分支行为。
        boxes = ((0, 0, LEFT_W, H), (LEFT_W + GAP, 0, LEFT_W + GAP + RIGHT_W, H))
        original_panels = fc.reference_panels
        fc.reference_panels = lambda *a, **k: boxes
        try:
            c1, o1, e1, n1 = self.run_cli('--src', self.compose_path, '--gen', gpath,
                                         '--src-panel', 'left', '--json')
            c2, o2, e2, n2 = self.run_cli('--src', self.compose_path, '--gen', gpath,
                                         '--src-panel', 'right', '--json')
            c3, o3, e3, n3 = self.run_cli('--src', self.compose_path, '--gen', gpath,
                                         '--json')
        finally:
            fc.reference_panels = original_panels
        self.assertEqual((c1, c2, c3), (0, 0, 0), e1 + e2 + e3)
        self.assertEqual((n1, n2, n3), (2, 2, 2))
        r1, r2, r3 = json.loads(o1), json.loads(o2), json.loads(o3)
        self.assertEqual(r3['panel'], 'left', 'auto 应取左栏')
        self.assertEqual(r3['ssim'], r1['ssim'])
        self.assertNotEqual(r1['ssim'], r2['ssim'])
        self.assertEqual(r1['whole_ssim'], r2['whole_ssim'],
                         '整图参考值不应随分栏选择变化')

    def test_compose_explicit_whole_reuses_s(self):
        gen = pattern(self.full.width, self.full.height, 9)
        gpath = os.path.join(self.tmp, 'gen_whole.png')
        gen.save(gpath)
        code, out, err, n = self.run_cli('--src', self.compose_path, '--gen', gpath,
                                        '--src-panel', 'whole', '--json')
        self.assertEqual(code, 0, err)
        self.assertEqual(n, 1)
        rep = json.loads(out)
        self.assertEqual(rep['panel'], 'whole')
        self.assertEqual(rep['ssim'], rep['whole_ssim'])


class FidelityBackendTest(unittest.TestCase):
    def test_backend_matches_numpy_and_missing_library_falls_back(self):
        from unittest.mock import patch
        self.assertIsNone(fc.load_ssim(os.path.join(ROOT, '.tmp', 'no-such-kernel.dll')))
        rng = np.random.default_rng(611)
        a, b = rng.integers(0, 256, size=(2, 257, 269)).astype(np.float64)
        im = Image.fromarray(rng.integers(0, 256, (257, 269, 3), dtype=np.uint8))
        with patch.dict(os.environ, QQB_NATIVE_SSIM='0'):
            expected = fc.ssim_map(a, b)
            stats = fc.color_stats(im, im.size)
        with patch.dict(os.environ, QQB_NATIVE_SSIM='1'):
            np.testing.assert_array_equal(expected, fc.ssim_map(a, b))
            actual = fc.color_stats(im, im.size)
            for key in stats:
                np.testing.assert_array_equal(actual[key], stats[key])
            with patch.object(fc, 'load_ssim', return_value=None):
                np.testing.assert_array_equal(expected, fc.ssim_map(a, b))


if __name__ == '__main__':
    unittest.main(verbosity=2)