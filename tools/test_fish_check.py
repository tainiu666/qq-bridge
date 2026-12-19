# -*- coding: utf-8 -*-
import tempfile
import unittest
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageEnhance, ImageFilter, ImageOps
from PIL.PngImagePlugin import PngInfo

from fish_check import evaluate, exposure_points, side_hues, edge_samples
from draw_policy import retry_adjustment


class FishCheckTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name, "sample.png")
        gradient = Image.linear_gradient("L").resize((768, 768))
        self.image = ImageOps.colorize(gradient, "#162548", "#f0d2a1")
        draw = ImageDraw.Draw(self.image)
        for y in range(45, 745, 100):
            for x in range(45, 745, 100):
                draw.ellipse((x, y, x + 50, y + 50), fill="#9b3145", outline="#f6ba8a", width=3)
                draw.line((x + 10, y + 22, x + 42, y + 30), fill="#1b2580", width=2)

    def grade(self, image, style="standard"):
        image.save(self.path)
        return evaluate(self.path, style)

    def test_side_hues_ignore_neutrals_occlusion_and_scarce_samples(self):
        for color in ("gray", "white", "#180001"):
            self.assertIsNone(side_hues(Image.new("RGB", (200, 200), color)))
        self.assertIsNone(side_hues(Image.new("RGB", (32, 32), "gold")))
        sample = Image.new("RGB", (200, 200), "red")
        draw = ImageDraw.Draw(sample)
        draw.rectangle((40, 0, 159, 199), fill="blue")
        self.assertEqual(side_hues(sample), [0, 0])
        draw.rectangle((0, 40, 33, 199), fill="green")
        self.assertIsNone(side_hues(sample))
        self.assertIsNone(self.grade(sample, "monochrome")["sideHues"])

    def test_curtain_samples_need_two_matching_edges_and_one_wide_anchor(self):
        shot = Image.new("RGB", (400, 480), "#ffa523")
        brush = ImageDraw.Draw(shot)
        brush.rectangle((0, 0, 25, 479), fill="red")
        brush.rectangle((330, 0, 399, 479), fill="red")
        self.assertEqual(edge_samples(shot), (None, [0, 0]))
        self.assertIsNone(self.grade(shot, "monochrome")["curtainHues"])
        brush.rectangle((0, 0, 25, 479), fill="blue")
        self.assertEqual(edge_samples(shot), (None, None))
        brush.rectangle((0, 0, 25, 479), fill="red")
        brush.rectangle((330, 0, 374, 479), fill="#ffa523")
        self.assertEqual(edge_samples(shot), (None, None))

    def test_exposure_tapers_at_the_threshold_without_rescuing_extremes(self):
        for floor in (60, 20, 12):
            self.assertEqual(exposure_points(floor, floor), 20)
            self.assertAlmostEqual(exposure_points(floor - .1, floor), 19.8)
            self.assertEqual(exposure_points(floor - 10, floor), 0)
            self.assertEqual(exposure_points(235, floor), 20)
            self.assertAlmostEqual(exposure_points(235.1, floor), 19.8)
            self.assertEqual(exposure_points(245, floor), 0)
        for light in (0, 8, 248, 255):
            result = self.grade(Image.new("RGB", (512, 512), (light,)*3))
            self.assertEqual(result["verdict"], "RETRY")

    def test_blur_and_deliberate_softness(self):
        sharp = self.grade(self.image)
        self.assertEqual(sharp["verdict"], "PASS")
        self.assertFalse(retry_adjustment("teapot", "illustrious", "standard", sharp))
        blurred = self.image.filter(ImageFilter.GaussianBlur(2.65))
        retry = self.grade(blurred)
        self.assertEqual(retry["verdict"], "RETRY")
        self.assertTrue(any(d["code"] == "blur" and d["severity"] == "high" for d in retry["diagnostics"]))
        self.assertEqual(retry_adjustment("teapot", "illustrious", "standard", retry)["issue"], "focus")
        self.assertFalse(retry_adjustment("teapot", "illustrious", "soft", retry))
        self.assertEqual(self.grade(blurred, "soft")["verdict"], "PASS")
        too_blurred = self.image.filter(ImageFilter.GaussianBlur(5))
        self.assertEqual(self.grade(too_blurred, "soft")["verdict"], "RETRY")

    def test_opposite_hard_mattes(self):
        for margin, color in [((0, 78, 0, 78), "black"), ((78, 0, 78, 0), "white")]:
            with self.subTest(color=color):
                expanded = ImageOps.expand(self.image, border=margin, fill=color)
                result = self.grade(expanded)
                self.assertEqual(result["verdict"], "RETRY")
                self.assertGreater(result["mattePct"], 15)
                self.assertIn("matte", {d["code"] for d in result["diagnostics"]})

    def test_intended_black_and_white_and_low_key(self):
        gray = self.grade(ImageOps.grayscale(self.image), "monochrome")
        self.assertEqual(gray["verdict"], "PASS")
        self.assertNotIn("palette", {d["code"] for d in gray["diagnostics"]})
        dark = self.grade(ImageEnhance.Brightness(self.image).enhance(0.38), "low_key")
        self.assertEqual(dark["verdict"], "PASS")

    def test_white_paper_inside_ink_outlines(self):
        drawing = Image.new("L", self.image.size, "white")
        draw = ImageDraw.Draw(drawing)
        for y in range(35, 735, 100):
            for x in range(35, 735, 100):
                draw.rectangle((x, y, x + 60, y + 60), outline="black", width=4)
        result = self.grade(drawing, "monochrome")
        self.assertGreater(result["whiteBlow"], 25)
        self.assertEqual(result["verdict"], "PASS")
        self.assertNotIn("exposure", {d["code"] for d in result["diagnostics"]})

    def test_use_the_style_stored_in_png(self):
        metadata = PngInfo()
        metadata.add_text("qq_check_style", '"monochrome"')
        ImageOps.grayscale(self.image).save(self.path, pnginfo=metadata)
        self.assertEqual(evaluate(self.path)["style"], "monochrome")
        self.assertEqual(evaluate(self.path, "standard")["style"], "standard")
        normal = evaluate(self.path, "standard")
        self.assertLess(normal["score"], 85)
        self.assertIn("low_saturation", [d.get("issue") for d in normal["diagnostics"]])

    def test_transparent_and_blank_images(self):
        for image in [
            Image.new("RGB", self.image.size, "white"),
            Image.new("RGBA", self.image.size, (240, 135, 80, 0)),
        ]:
            result = self.grade(image, "monochrome")
            self.assertEqual(result["verdict"], "RETRY")
            self.assertIn("empty", {d["code"] for d in result["diagnostics"]})

    def test_severe_color_noise(self):
        pixels = np.asarray(self.image, dtype=np.float32)
        noise = np.random.default_rng(82).normal(0, 25, pixels.shape)
        noisy = Image.fromarray(np.clip(pixels + noise, 0, 255).astype(np.uint8))
        result = self.grade(noisy)
        self.assertEqual(result["verdict"], "RETRY")
        self.assertTrue(any(d["code"] == "noise" and d["severity"] == "high" for d in result["diagnostics"]))


if __name__ == "__main__":
    unittest.main()
