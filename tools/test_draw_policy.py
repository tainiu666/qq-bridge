import contextlib
import io
import json
import sys
import tempfile
from pathlib import Path
import unittest
from unittest.mock import patch

import comfy_flow as flow
import draw_hq2 as hq
import qa
from draw_policy import resolve_style, retry_color, history_timing, RetryPrompt
import audit_sheet
import draw_spatial
import draw_hand
import draw_policy
import draw_character as character
import fish_check
import numpy as np
from PIL import Image
from PIL.PngImagePlugin import PngInfo


def report(score):
    return {"score": score, "issues": [], "meanSat": 6,
            "diagnostics": [{"code": "palette", "issue": "low_saturation"}]}


class DrawPolicyTest(unittest.TestCase):
    def test_background_color_hints_are_conditional_and_do_not_grade_the_picture(self):
        report = {"sideHues": [354, 4]}
        for target in ["dark violet velvet curtains", "(purple_backdrop:1.1)", "暗紫色天鹅绒幕布", "紫色背景"]:
            self.assertIn("指定紫色", qa.background_review(target, report))
        for target in ["crimson curtains", "紫色衣服，红色背景", "紫色衣服，背景柔和",
                       "gradient blue background", "blue and yellow gradient backdrop",
                       "blue curtain, red curtain", "不要蓝色背景", "no blue curtains", "双色蓝色幕布"]:
            self.assertIsNone(qa.background_review(target, report), target)
        for hues in [None, [], [20], [22, 170], [257, 290], [259, 265]]:
            self.assertIsNone(qa.background_review("紫色背景", {"sideHues": hues}), hues)
        edge = {"sideHues": None, "curtainHues": [354, 355]}
        for target in ("violet velvet curtains", "(purple curtains:1.25)", "暗紫色天鹅绒幕布"):
            self.assertIn("偏红", qa.background_review(target, edge))
        for target in ("purple background", "purple background, white curtains", "紫色背景",
                       "blue gradient curtains", "red velvet curtains", "紫色光，红色窗帘"):
            self.assertIsNone(qa.background_review(target, edge), target)
        self.assertIsNone(qa.background_review("purple curtains", {**edge, "sideHues":[278, 281]}))
        with tempfile.TemporaryDirectory() as folder, patch.object(qa, "sheet", return_value=None), \
                patch.object(qa, "fish", return_value={"score": 99.1, **report}):
            src = str(Path(folder) / "test.png")
            Image.new("RGB",(200, 200), "red").save(src)
            for color, mismatch in [("red", False), ("violet", True)]:
                with patch.object(qa, "png_positive_text", return_value=color + " curtains"), \
                        patch.object(sys, "argv", ["qa", "--explicit", "--json", "--no-prescreen", src]), \
                        contextlib.redirect_stdout(io.StringIO()) as output:
                    self.assertEqual(qa.main(), 2)
                row = json.loads(output.getvalue())[0]
                self.assertEqual(bool(row.get("backgroundReview")), mismatch)
                if mismatch:
                    self.assertEqual(row["warns"][0], row["backgroundReview"])
                self.assertEqual((row["score"], row["verdict"], row["sendable"]), (99.1, "NEED_EYES", False))

    def test_qwen_generation_and_grading_share_positive_style_evidence(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "style.png"
            for style, illustrated in [("平涂", True), ("(cel_shading:1.1)", True), ("cel-shaded", True),
                                       ("二次元", True), ("no anime", False), ("避免平涂", False),
                                       ("flat color background", False), ("photograph", False)]:
                graph = {"1": {"class_type":"TextEncodeQwenImage21",
                               "inputs":{"prompt": style, "negative_prompt": "anime"}},
                         "2": {"class_type":"KSampler", "inputs":{"positive": ["1", 0]}}}
                info = PngInfo()
                info.add_text("prompt", json.dumps(graph))
                Image.new("RGB",(128, 128)).save(path, pnginfo=info)
                self.assertEqual(fish_check.png_family(path), "anime" if illustrated else "real", style)
                self.assertEqual(flow.anime_intent(style), illustrated, style)

    def test_only_explicit_style_removes_default_conflicts(self):
        for tag in ("(clean_cel_shading:1.15)", "cel-shaded", "赛璐璐", "平涂", "flat colors"):
            neg = flow.illustration_negative("adult woman, " + tag, hq.NEG_BASE)
            for word in ("flat color", "cel shading", "plain shading"):
                self.assertNotIn(word, neg)
            self.assertIn("missing fingers", neg)
            self.assertIn("flat lighting", neg)
        for tag in ("no cel shading", "flat color background", "portrait", "anime", "避免平涂"):
            self.assertEqual(flow.illustration_negative(tag),flow.NEG_ILI)

    def test_rating_in_parentheses_and_review_flag_persistence(self):
        for tag in ["bare breasts", "(bare_breasts:1.1)", "topless"]:
            self.assertTrue(qa.has_review_marker(tag))
        self.assertFalse(qa.has_review_marker("bare shoulders"))
        with patch.object(qa, "png_positive_text", return_value="（Ｒ－１８：１.２）"):
            self.assertTrue(qa.is_explicit("fixture"))
        for tag in ["R18", "R-18", "成人向插画", "（nsfw:1.2）", "rating:explicit", "R18，插画", "来张色图"]:
            self.assertTrue(qa.EXPLICIT_RE.search(tag), tag)
        for tag in ["documentary", "裸妆", "红色图标", "R180", "snow", "unrated", "inexplicit"]:
            self.assertFalse(qa.EXPLICIT_RE.search(tag), tag)
        with tempfile.TemporaryDirectory() as folder, patch.object(qa, "QA_LEDGER", folder), \
                patch.object(qa, "fish", return_value={"score": 98}), patch.object(qa, "sheet", return_value=None):
            src = str(Path(folder) / "scene.png")
            Image.new("RGB", (240, 360), "blue").save(src)
            for extra in (["--explicit"], []):
                with patch.object(sys, "argv", ["qa","--json","--no-prescreen","--record",*extra,src]), \
                        contextlib.redirect_stdout(io.StringIO()) as output:
                    self.assertEqual(qa.main(),2)
                row = json.loads(output.getvalue())[0]
                self.assertTrue(row["explicit"])
                self.assertFalse(row["sendable"])
                self.assertEqual(row["verdict"],"NEED_EYES")
            with patch.object(qa, "fish", return_value={"score": 98, "params": {"dsh_parent_explicit": "1"}}), \
                    patch.object(qa, "read_record", return_value=None), \
                    patch.object(sys, "argv", ["qa","--json","--no-prescreen",src]), \
                    contextlib.redirect_stdout(io.StringIO()) as output:
                self.assertEqual(qa.main(),2)
                self.assertTrue(json.loads(output.getvalue())[0]["explicit"])
            with patch.object(qa, "fish", return_value={"score": 50}), \
                    patch.object(sys, "argv", ["qa","--json","--no-prescreen",src]), \
                    contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(qa.main(),1)

    def test_count_subjects_once_when_repeated_in_different_words(self):
        for text, count in [("两位旅客，两人并肩", 2), ("一对人耳", None),
                            ("solo, 36 year old adult woman", 1), ("illustration, solo", 1),
                            ("solo focus, portrait", None), ("solo, two adults", 2),
                            ("solo, no humans", None), ("solo, group of people", None),
                            ("two adults, one woman and one man", 2), ("2people, 1girl, 1boy", 2),
                            ("两位成年人和两个孩子", 4), ("一位男士和一位女士", 2)]:
            with patch.object(qa, "png_positive_text", return_value=text):
                self.assertEqual(qa.expected_faces("fixture"), count, text)

    def test_targeted_retry_and_rollback(self):
        blown = {"flatHi": 34, "diagnostics": [{"code": "exposure"}]}
        soft = {"diagnostics": [{"code": "sharp"}, {"code": "blur"}]}
        for base, clue in [("qwen21", "亮部"), ("illustrious", "highlights")]:
            retry = RetryPrompt("teapot", base, "standard")
            self.assertIn(clue, retry.next_prompt(70, blown))
            self.assertEqual(retry.receipt()["retry_adjustment"]["issue"], "highlights")
            self.assertEqual(retry.next_prompt(64, soft), "teapot")
            self.assertIsNone(retry.receipt()["retry_adjustment"])
        retry = RetryPrompt("teapot", "illustrious", "standard")
        adjusted = retry.next_prompt(59, soft)
        self.assertIn("focus", adjusted)
        self.assertEqual(retry.next_prompt(78, blown), adjusted)
        self.assertFalse(retry.receipt()["color_retry"])

    def test_retry_intent_and_uncertainty(self):
        for prompt, style, lock in [("暗调", "standard", False), ("灯塔", "low_key", False),
                                    ("灯塔", "soft", False), ("mist, sea", "standard", False),
                                    ("teapot", "standard", True), ("粉彩", "standard", False)]:
            retry = RetryPrompt(prompt, "qwen21", style, locked=lock)
            self.assertEqual(retry.next_prompt(62, report(62)), prompt)
        for flags in [["blur"], ["sharp", "blur", "noise"], ["empty"], ["exposure"]]:
            retry = RetryPrompt("teapot", "illustrious", "standard")
            self.assertEqual(retry.next_prompt(62, {"diagnostics": [{"code": k} for k in flags]}), "teapot")

    def test_grid_positions_and_review_crop_geometry(self):
        light = np.full((90, 120), 100.0)
        grad = np.zeros_like(light)
        self.assertEqual(fish_check.review_cells(light, grad), {})
        light[0:30, 80:] = 195
        grad[60:, 0:40] = 25
        self.assertEqual(fish_check.review_cells(light, grad), {"light": "g20", "edges": "g02"})
        im = Image.new("RGB", (60, 120), "white")
        tile = np.asarray(audit_sheet.tile(im, (0, 0, 60, 120), 100))
        self.assertEqual((tile[:, :, 0] == 255).sum(), 50 * 100)
        self.assertTrue((tile[:, 25:75] == 255).all())

    def test_audit_uses_boxes_only_for_the_reviewed_content(self):
        with tempfile.TemporaryDirectory() as folder, patch.object(qa, "QA_LEDGER", folder):
            src = str(Path(folder) / "scene.png")
            target = Path(folder) / "audit.jpg"
            Image.new("RGB", (240, 360), "blue").save(src)
            boxes = [[10, 20, 45, 55], [80, 50, 120, 120]]
            p = {"faces": [{"box": b} for b in boxes], "size": [240, 360],
                 "hands": [{"box": b, "conf": .91} for b in boxes + [[130, 250, 180, 320]]]}
            with patch.object(qa, "fish", return_value={"score": 96}), patch.object(qa, "prescreen", return_value=p), \
                    patch.object(qa, "png_positive_text", return_value="two adults"), \
                    patch.object(sys, "argv", ["qa", "--record", "--json", src]), contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(qa.main(), 2)
            sha = qa.file_sha256(src)
            self.assertEqual(qa.read_record(sha)["faceBoxes"], boxes)
            self.assertEqual(len(qa.read_record(sha)["handBoxes"]), 3)
            for count in (15, 13):
                out = io.StringIO()
                with patch.object(sys, "argv", ["audit", src, "--out=" + str(target)]), contextlib.redirect_stdout(out):
                    self.assertEqual(audit_sheet.main(), 0)
                self.assertIn("TILES=" + str(count), out.getvalue())
                if count == 15:
                    self.assertIn("HAND3", out.getvalue())
                    self.assertNotIn("SIDE1", out.getvalue())
                else:
                    self.assertIn("TOP,LOWER,SIDE1,SIDE2", out.getvalue())
                    self.assertNotIn("HAND", out.getvalue())
                self.assertFalse(qa.read_record(sha).get("auditedAt"))
                Image.new("RGB", (240, 360), "green").save(src)

    def test_missing_or_merged_hands_keep_the_exchange_in_one_tile(self):
        with tempfile.TemporaryDirectory() as folder:
            src = str(Path(folder) / "pair.png")
            target = str(Path(folder) / "sheet.jpg")
            Image.new("RGB", (400, 600), "blue").save(src)
            faces = [[30, 25, 100, 100], [300, 25, 370, 100]]
            hands = [[150, 245, 199, 274], [200, 240, 241, 278]]
            for nf, nh, handoff, center in [(2, 0, False, True), (2, 1, False, True),
                                            (2, 2, False, False), (1, 0, False, False), (2, 2, True, True)]:
                record = {"sha256": qa.file_sha256(src), "faceBoxes": faces[:nf], "handBoxes": hands[:nh],
                          "handoff": handoff}
                with patch.object(qa, "read_record", return_value=record), \
                        patch.object(sys, "argv", ["audit", src, "--out=" + target]), \
                        patch.object(audit_sheet, "tile", wraps=audit_sheet.tile) as tile, \
                        contextlib.redirect_stdout(io.StringIO()):
                    self.assertEqual(audit_sheet.main(), 0)
                    self.assertEqual((104, 156, 296, 456) in [c.args[1] for c in tile.call_args_list], center)

    def test_handoff_needs_joint_review_even_with_two_hands(self):
        near = {"score": 91, "diagnostics": [{"code": "exposure", "borderline": True}]}
        self.assertEqual(qa.judge(near, None, None, 0)[0], "NEED_EYES")
        self.assertEqual(qa.judge({**near, "score": 74}, None, None, 0)[0], "FAIL")
        for prompt in ("一男一女在递礼盒", "一位店员和另一位旅客在递礼盒", "一位成年女性与一位成年男性递礼盒"):
            with patch.object(qa, "png_positive_text", return_value=prompt):
                self.assertEqual(qa.expected_faces("mock"), 2, prompt)
                self.assertTrue(qa.needs_handoff_review(prompt, 2))
        self.assertTrue(qa.needs_handoff_review("两位旅客在交接一把伞", 2))
        self.assertFalse(qa.needs_handoff_review("two adults watching a passing train", 2))
        self.assertFalse(qa.needs_handoff_review("woman giving a gift box", 1))
        with tempfile.TemporaryDirectory() as folder, patch.object(qa, "QA_LEDGER", folder):
            src = str(Path(folder) / "pair.png")
            Image.new("RGB", (500, 500), "teal").save(src)
            box = {"box": [40, 40, 140, 140], "conf": .9}
            other = {"box": [300, 40, 400, 140], "conf": .9}
            p = {"faces": [box, other], "hands": [box, other], "size": [500, 500]}
            for prompt, verdict in [("two adults, giving a small yellow gift box", "NEED_EYES"),
                                    ("1woman, 1man, both holding the same small yellow gift box", "NEED_EYES"),
                                    ("two adults, holding hands", "WARN")]:
                out = io.StringIO()
                with patch.object(qa, "fish", return_value={"score": 100}), patch.object(qa, "prescreen", return_value=p), \
                        patch.object(qa, "png_positive_text", return_value=prompt), \
                        patch.object(sys, "argv", ["qa", "--record", "--json", src]), contextlib.redirect_stdout(out):
                    qa.main()
                row = json.loads(out.getvalue())[0]
                self.assertEqual(row["verdict"], verdict)
                self.assertEqual(row["sendable"], verdict == "WARN")
                self.assertEqual(qa.read_record(row["sha256"])["handoff"], verdict == "NEED_EYES")

    def test_catalog_trigger_matches_injection_and_review(self):
        fake = {"empty.safetensors": {"trigger": ""}, "tuned.safetensors": {"trigger": "tea cup"}}
        meta = {key: {"base": "sdxl_base_v1-0", "source": "test", "triggers": "3d, solo, red hair, teacup"}
                for key in [*fake, "default.safetensors"]}
        def options(kind):
            return list(meta) if kind == "lora" else []
        with patch.multiple(flow, _tuning_index=lambda: fake, lora_trigger_override=lambda name: "",
                            options=options, lora_meta=meta.get, lora_label=lambda n: n), \
                patch.object(qa, "_json_or", return_value=meta), \
                patch.object(sys, "argv", ["flow", "catalog", "--kind", "lora", "--json"]):
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                self.assertEqual(flow.main(), 0)
            rows = json.loads(out.getvalue())["loras"]
            self.assertEqual([row["triggers"] for row in rows], ["", "tea cup", "teacup"])
            for row in rows:
                self.assertEqual(row["triggers"], qa.effective_trigger(row["name"]))
                expected = (row["triggers"] + ", " if row["triggers"] else "") + "window"
                self.assertEqual(flow.lora_prompt("window", [(row["name"], .8)]), expected)
            self.assertEqual(flow.lora_prompt("(tea_cup:1.1)，window", [("tuned.safetensors", .8)]),
                             "(tea_cup:1.1)，window")
            with patch.object(qa, "png_positive_text", return_value="window"):
                self.assertEqual(qa.identity_warns("", {"dsh_loras": "tuned.safetensors:0"}), [])
                self.assertEqual(len(qa.identity_warns("", {"dsh_loras": "tuned.safetensors:0.8"})), 1)
            with patch.object(flow, "lora_trigger_override", return_value="override"):
                self.assertEqual(qa.effective_trigger("empty.safetensors"), "override")

    def test_character_card_names_and_identity_are_independent_of_outfit(self):
        ei = "raiden-shogun-officialart-illustriousxl-lora-nochekaiser.safetensors"
        yae = "yae-miko-officialart-illustriousxl-lora-nochekaiser.safetensors"
        with patch.object(flow, "lora_trigger_override", return_value=""), contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(flow.lora_prompt("solo", [(ei, .8)]), "raiden shogun, solo")
            for name, tags in character.LOOKS.items():
                self.assertTrue(flow.lora_tuning(name, metadata={}).get("trigger"), name)
                self.assertFalse(any("dress" in tag or "shirt" in tag or "outfit" in tag for tag in tags))
            self.assertEqual(flow.training_trigger("bangs, jewelry, necklace, twintails, horns, r1na"), "r1na")
            for name, first in [("Cantarella-ill-Tanger", "cantarella"), ("zani-ill-Tanger", "zani"),
                                ("ZZZ_Qingyi_ILv1.0", "q1ngyi")]:
                self.assertTrue(flow.lora_tuning(name+".safetensors")["trigger"].startswith(first))
            self.assertEqual(flow.lora_tuning("ZZZ_Lucy_IL.safetensors", metadata={"triggers":"jacket"})["trigger"], "")
            self.assertEqual(flow.lora_prompt("solo", [(ei, 0)], identity=True), "solo")
            mixed = flow.lora_prompt("solo", [(ei, .8), (yae, .7)], identity=True)
            self.assertNotIn("hair", mixed)
            for words in ["two women", "2girls", "two_adults", "1boy, 1girl", "双人", "a woman and a man"]:
                self.assertNotIn("hair", flow.lora_prompt(words, [(ei, .8)], identity=True))
            draft = "(raiden_shogun:1.15), short red hair, green eyes, white shirt"
            revised = flow.lora_prompt(draft, [(ei.upper(), .8)], identity=True, negative="hair flower, mole")
            self.assertTrue(revised.endswith(draft))
            self.assertNotRegex(revised, "purple|long hair|single braid|mole|hair flower|raiden shogun")
            only = flow.lora_prompt("solo, human ears", [(yae, .8)], identity=True)
            self.assertIn("pink hair", only)
            self.assertNotIn("fox ears", only)
            self.assertNotIn("kimono", only)
            self.assertEqual(flow.lora_prompt(only, [(yae, .8)], identity=True), only)
            tag = r"zani \(wuthering waves\)"
            self.assertTrue(character.has_identity("(zani (wuthering waves):1.2)", tag))
            self.assertEqual(flow.lora_prompt("zani (wuthering waves)", [("zani-ill-Tanger.safetensors", .8)]),
                             "zani (wuthering waves)")

    def test_outfit_exclusions_use_verified_single_card_only(self):
        prompt = "solo, adult woman, anime, nude, full body"
        self.assertEqual(len(character.COSTUMES), 6)
        with contextlib.redirect_stderr(io.StringIO()):
            for name, terms in character.COSTUMES.items():
                self.assertIn(name, character.LOOKS)
                layer = [(name.upper(), .8)]
                first = character.outfit_negative(prompt, terms[0], layer)
                self.assertEqual(first.split(", "), terms)
                self.assertEqual(character.outfit_negative(prompt, first, layer), first)
                self.assertTrue(set(terms).isdisjoint(character.character_traits(name)))
                for bad in [[(name, 0)], layer + [("other.safetensors", .7)], layer * 2]:
                    with self.assertRaises(SystemExit):
                        character.outfit_negative(prompt, "", bad)
                for extra in ("two women", "teen", "17 years old", "16岁", "十七岁", "underage", "realistic", "photo"):
                    with self.assertRaises(SystemExit):
                        character.outfit_negative(prompt + ", " + extra, "", layer)
                with self.assertRaises(SystemExit):
                    character.outfit_negative("adult woman, anime, dress", "", layer)
            layers = [("ZZZ_YanagiTsukishiro_ILv1.0.safetensors", .8)]
            text = character.outfit_negative(prompt + ", white gloves", "(black_skirt:1.1)", layers)
            self.assertNotIn("gloves", text)
            self.assertNotIn("black skirt", text)

    def test_full_body_sheet_includes_ground_and_seat(self):
        with tempfile.TemporaryDirectory() as root:
            src, dst = Path(root)/"frame.png", Path(root)/"sheet.jpg"
            Image.new("RGB", (128, 192), "#698abd").save(src)
            for scene, expected in (("solo, full_body", True), ("portrait", False)):
                buf = io.StringIO()
                with patch.object(audit_sheet, "png_positive_text", return_value=scene), \
                     patch.object(qa, "read_record", return_value={}), \
                     patch.object(sys, "argv", ["audit_sheet", str(src), "--out="+str(dst)]), \
                     contextlib.redirect_stdout(buf):
                    self.assertEqual(audit_sheet.main(), 0)
                self.assertEqual("HIPS,FEET-L,FEET-R" in buf.getvalue(), expected)
                self.assertTrue(dst.is_file())

    def test_ornament_and_dark_backdrop_cues_only_on_character_portraits(self):
        img = Image.new("RGB", (256, 320), (11, 5, 32))
        self.assertFalse(fish_check.portrait_top_edge(img)["touch"])
        img.paste((223, 197, 67), (110, 0, 124, 44))
        top = fish_check.portrait_top_edge(img)
        self.assertTrue(top["touch"])
        report = {"portraitTop": top, "params": {"dsh_loras": "role:0.8"}}
        text = "headroom, hair ornament, dark teal plain background"
        self.assertEqual(len(qa.portrait_warns(text, report)), 2)
        self.assertEqual(qa.portrait_warns("close-up, hair ornament", report), [])
        self.assertEqual(qa.portrait_warns(text, {"portraitTop": top}), [])
        self.assertEqual(qa.portrait_warns("empty room", report), [])
        img.paste((255, 255, 255), (0, 0, 30, 20))
        self.assertIsNone(fish_check.portrait_top_edge(img))

    def test_detail_slider_catalog_uses_guard_kind_even_when_header_is_unknown(self):
        slider = "add_detail_slider_illustrious_v1.2.safetensors"
        names = [slider, "other.safetensors"]
        meta = {"base": "unknown", "source": "unknown", "triggers": ""}
        with patch.multiple(flow, options=lambda kind: names if kind == "lora" else [],
                            lora_label=lambda n: n, lora_meta=lambda n: meta, lora_trigger_override=lambda n: ""):
            def catalog(*args):
                out = io.StringIO()
                with patch.object(sys, "argv", ["flow", "catalog", "--kind", "lora", *args]), contextlib.redirect_stdout(out):
                    self.assertEqual(flow.main(), 0)
                return out.getvalue()
            rows = json.loads(catalog("--json"))["loras"]
            self.assertEqual([r["baseKind"] for r in rows], ["illustrious", "unknown"])
            self.assertEqual(rows[0]["base"], "unknown")
            self.assertEqual((rows[0]["cel_weight"], rows[0]["recommended_weight"]), (.55, .9))
            self.assertEqual(json.loads(catalog("--base", "illustrious", "--json"))["loras"], rows[:1])
            self.assertNotIn("底座未知", catalog("--base", "illustrious"))
            self.assertIn("底座未知", catalog())

    def test_controlnet_short_names_require_unique_sdxl_model(self):
        options = ["controlnet-canny-sdxl.safetensors", "controlnet-depth-sdxl-1.0-fp16.safetensors",
                   "controlnet-openpose-sdxl.safetensors", "sd15-canny.safetensors"]
        with patch.object(flow, "options", return_value=options):
            for i, kind in enumerate(("canny", "depth", "openpose")):
                self.assertEqual(flow.resolve("cn", kind), options[i])
            options.append("other-canny-sdxl.safetensors")
            with self.assertRaisesRegex(RuntimeError, "匹配 2 个"):
                flow.resolve("cn", "canny")
            self.assertEqual(flow.resolve("cn", options[0]), options[0])
        with patch.object(flow, "options", return_value=["sd15-canny.safetensors"]):
            with self.assertRaisesRegex(RuntimeError, "匹配 0 个"):
                flow.resolve("cn", "canny")

    def test_spatial_region_geometry_and_positive_text(self):
        spec = draw_spatial.parse_spatial(json.dumps(dict(left="red coat", right="navy jacket",
                                                        center="one yellow gift box", split=.4)))
        graph = flow.Graph()
        negative = graph.add("CLIPTextEncode", text="3girls, solo, extra fingers")
        main = graph.add("CLIPTextEncode", text="1woman, 1man, giving a gift box")
        positive = draw_spatial.condition_regions(graph, ["model", 1], graph.out(main), 1000, 1200, spec)
        cn = graph.add("ControlNetApplyAdvanced", positive=positive, negative=graph.out(negative))
        graph.add("KSampler", positive=graph.out(cn), negative=graph.out(cn, 1))
        masks = [n["inputs"] for n in graph.dump().values() if n["class_type"] == "MaskComposite"]
        self.assertEqual([(m["x"], m["y"]) for m in masks], [(0, 0), (400, 0), (210, 468)])
        info = PngInfo()
        info.add_text("prompt", json.dumps(graph.dump()))
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "test.png"
            Image.new("RGB", (64, 64)).save(path, pnginfo=info)
            self.assertEqual(qa.png_positive_text(path).splitlines(), ["1woman, 1man, giving a gift box",
                                                                      "red coat", "navy jacket", "one yellow gift box"])
            self.assertEqual(qa.expected_faces(path), 2)
            self.assertEqual(fish_check.png_positive_text(path), qa.png_positive_text(path))

    def test_spatial_constraints_and_pose_alignment(self):
        self.assertIsNone(draw_spatial.parse_spatial(None))
        for change in (dict(split=.2), dict(strength=float("nan")), dict(left=" "), dict(right="x"*301),
                       dict(pose="other"), dict(pose="handoff_box", split=.6), dict(bogus=1)):
            with self.assertRaises(SystemExit):
                draw_spatial.parse_spatial(json.dumps({"left":"red", "right":"blue", **change}))
        for w, h in [(896, 1216), (1216, 896)]:
            guide = draw_spatial.handoff_guide(w, h)
            self.assertEqual(guide.size, (w, h))
            self.assertLess(np.asarray(guide)[int(h*.48):int(h*.59), w//2-12:w//2+12].min(), 32)
        spec = json.dumps({"left":"red", "right":"blue", "pose":"handoff_box"})
        for flags in (["--base", "qwen21"], ["--controlnet", "depth"], ["--image", "reference.png"],
                      ["--edit-mode", "pose"], ["--denoise", ".5"]):
            with patch.object(sys, "argv", ["flow", "draw", "--prompt", "test", "--spatial", spec, *flags]), \
                    patch.object(flow, "options", side_effect=AssertionError("unexpected model access")), \
                    self.assertRaises(SystemExit):
                flow.main()

    def test_spatial_timing_identity_and_repair_metadata(self):
        spec = draw_spatial.parse_spatial(json.dumps(dict(left="give", right="receive", shared_style="ink",
            left_identity="red coat", right_identity="navy jacket", region_end=.65)))
        self.assertEqual(draw_spatial.styled_text(spec,"left","give"), "ink, red coat, give")
        with self.assertRaises(SystemExit):
            draw_spatial.parse_spatial(json.dumps({**spec, "region_end": .1}))
        graph = flow.Graph()
        main = graph.add("CLIPTextEncode", text="two adults, giving a gift box")
        pos = draw_spatial.condition_regions(graph, ["model", 1], graph.out(main), 896, 1216, spec)
        graph.add("KSampler", positive=pos)
        with tempfile.TemporaryDirectory() as folder:
            info = PngInfo()
            info.add_text("prompt", json.dumps(graph.dump()))
            src = Path(folder)/"pair.png"
            Image.new("RGB",(256,256)).save(src,pnginfo=info)
            text = qa.png_positive_text(src)
            self.assertEqual(text.splitlines(),["two adults, giving a gift box","ink, red coat, give","ink, navy jacket, receive"])
            info = PngInfo()
            info.add_text("dsh_hand_patch","abc")
            info.add_text("dsh_parent_positive",text)
            info.add_text("prompt",json.dumps({"1":{"inputs":{"text":"hands"}}, "2":{"inputs":{"positive":["1",0]}}}))
            Image.new("RGB",(256,256)).save(src,pnginfo=info)
            params = fish_check.png_params(src)
            self.assertNotIn("dsh_parent_positive", params)
            self.assertEqual(qa.expected_faces(src),2)
            self.assertTrue(qa.needs_handoff_review(qa.png_positive_text(src),2))
            self.assertEqual(qa.judge({"score":100,"params":params},None,None,0)[0],"NEED_EYES")

    def test_hand_review_never_repairs_foot_candidates_for_raised_hands(self):
        size = (1504, 2040)
        feet = [[816, 1800, 947, 1968], [259, 1802, 399, 1988]]
        for pose in ["full body, hands behind head", "full_body, arms_up", "全身图，双手抱头", "full body, hands on knees"]:
            self.assertTrue(qa.hand_box_conflict(pose, size, feet))
            self.assertFalse(qa.hand_box_conflict(pose, size, [[580,120,650,190]]))
            self.assertFalse(qa.hand_box_conflict(pose, None, feet))
        zani = [[1056,834,1241,982], [444,1752,607,2024], [346,794,550,927]]
        self.assertEqual([qa.hand_box_conflict("full body, hands on knees", size, [b]) for b in zani],
                         [False, True, False])
        pre = {"size":size, "faces":[{"box":[626,457,956,777]}], "hands":[{"box":b,"conf":.8} for b in zani]}
        self.assertEqual(qa.judge({"score":100}, pre, 1, 0)[0], "FAIL")
        self.assertFalse(qa.hand_box_conflict("full body, tying shoes", size, feet))
        self.assertFalse(qa.hand_box_conflict("headshot, hands behind head", size, feet))

    def test_patch_rejects_ambiguous_or_overlapping_hands(self):
        record = dict(faceBoxes=[[220,60,350,230]], handBoxes=[[446,668,562,749],[348,675,446,749]])
        left = draw_hand.plan(record, (896,1216), "left")
        self.assertEqual(left["boxes"], [(348,675,446,749)])
        for field, values in [("faceBoxes", []), ("faceBoxes", [[330,610,380,712]]), ("handBoxes", []),
                              ("handBoxes", [[348,675,446,749]]), ("handBoxes", [[0,20,50,70],[30,40,80,90]]),
                              ("handBoxes", [[342,651,456,781],[430,640,700,1240]])]:
            with self.assertRaises(ValueError):
                draw_hand.plan({**record, field:values},(896,1216),"left")
        both = draw_hand.plan(record,(896,1216),"both")
        graph, save = draw_hand.hand_graph("ref.png", both, "model", [], "hands", 314160, .5)
        types = [n["class_type"] for n in graph.values()]
        self.assertEqual(types.count("MaskComposite"),2)
        self.assertIn("SetLatentNoiseMask",types)
        self.assertIn("ImageCompositeMasked",types)
        self.assertEqual(graph[save]["class_type"], "SaveImage")
        sample = next(n["inputs"] for n in graph.values() if n["class_type"]=="KSampler")
        self.assertEqual(sample["seed"],314160)
        self.assertEqual(sample["steps"],20)

    def test_patch_forbids_any_pixel_drift_outside_hands(self):
        before = Image.new("RGB",(40,40),"white")
        after = before.copy()
        boxes = [(10,10,20,20)]
        with self.assertRaises(ValueError):
            draw_hand.verify_diff(before, after, boxes)
        after.putpixel((19,19),(254,255,255))
        self.assertEqual(draw_hand.verify_diff(before,after,boxes),1)
        after.putpixel((20,19),(255,254,255))
        with self.assertRaises(ValueError):
            draw_hand.verify_diff(before,after,boxes)

    def test_patch_pipeline_rejects_drift_and_keeps_scene_metadata(self):
        with tempfile.TemporaryDirectory() as folder, \
                patch.object(flow, "OUTDIR", folder), patch.object(qa, "QA_LEDGER", folder), \
                patch.object(flow, "options", return_value=["model"]), \
                patch.object(flow, "upload", return_value="ref.png"):
            src, target = (Path(folder)/name for name in ("source.png", "new.png"))
            graph = flow.Graph()
            graph.add("CheckpointLoaderSimple", ckpt_name="model")
            pos = graph.add("CLIPTextEncode", text="two adults giving a gift box")
            graph.add("KSampler", positive=graph.out(pos))
            info = PngInfo()
            for k,v in dict(dsh_engine="flow", dsh_seed="314160", dsh_spatial_pose="handoff_box",
                            prompt=json.dumps(graph.dump())).items():
                info.add_text(k, v)
            base = Image.new("RGB", (512,512), "white")
            base.save(src,pnginfo=info)
            sha = qa.file_sha256(src)
            rec = dict(style="standard", detector="ok", verdict="NEED_EYES", faces=2, hands=2,
                       faceBoxes=[[60,30,120,100],[350,40,400,120]],
                       handBoxes=[[180,250,230,310],[250,250,300,310]])
            def render(nodes, save, **kw):
                result = base.copy()
                result.putpixel(point,(0,0,0))
                info = PngInfo()
                info.add_text("prompt",json.dumps(nodes))
                result.save(target, pnginfo=info)
                return [str(target)]
            with patch.object(flow, "submit", side_effect=render) as submit:
                for bad in [dict(hands=3),dict(faces=3),dict(verdict="FAIL")]:
                    self.assertTrue(qa.write_record({**rec, **bad}, sha))
                    with self.assertRaises(ValueError):
                        draw_hand.repair(src,"both","palms",.5)
                submit.assert_not_called()
                self.assertTrue(qa.write_record(rec,sha))
                point = (120,270)
                with self.assertRaisesRegex(ValueError,"手框之外"):
                    draw_hand.repair(src,"both","palms",.5)
                self.assertFalse(target.exists())
                point = (200,270)
                result = draw_hand.repair(src,"left","1woman, palm up",.5)
                self.assertEqual((result["changed"],result["seed"]),(1,314160))
                self.assertEqual(qa.file_sha256(src),sha)
                self.assertEqual(qa.expected_faces(target),2)
                self.assertIn("palm up",qa.png_positive_text(target))
                with Image.open(target) as im:
                    self.assertEqual(im.text["dsh_hand_patch"],sha)
                    self.assertEqual(im.text["dsh_spatial_pose"],"handoff_box")
                self.assertTrue(qa.write_record(rec,qa.file_sha256(target)))
                with self.assertRaisesRegex(ValueError,"只做一次"):
                    draw_hand.repair(target,"both","fingers",.5)
                self.assertEqual(submit.call_count,2)

    def test_reference_edit_scope(self):
        p = flow.reference_edit_prompt("只改灯罩颜色", "restyle", False)
        self.assertIn("只改灯罩颜色", p)
        self.assertNotIn("发型", p)
        self.assertNotIn("<image2>", p)
        for mode, borrow, keep in [("outfit", "服装的版型", "姿势、机位"), ("pose", "关节方向", "服装、配饰")]:
            p = flow.reference_edit_prompt("保留背景", mode, True)
            self.assertIn("<image1>", p)
            self.assertIn("<image2>", p)
            self.assertIn(borrow, p)
            self.assertIn(keep, p)
            self.assertIn("保留背景", p)
            with patch.object(qa, "png_positive_text", return_value=p):
                self.assertEqual(qa.expected_faces("mock"), 1)
        with patch.object(qa, "png_positive_text", return_value="一位角色，不要带入第二个人"):
            self.assertEqual(qa.expected_faces("mock"), 1)
        single = flow.reference_edit_prompt("更换衬衫。", "outfit", False)
        self.assertNotIn("。。", single)
        self.assertNotIn("<image2>", single)
        self.assertIn("手部遮挡", single)

    def test_edit_preserves_makeup_and_style_by_default(self):
        text = "成年女性，酒红色长袖衬衫裙"
        for mode, preset, makeup, suppress_anime in [
                ("outfit", "auto", False, False), ("pose", "auto", False, False),
                ("outfit", "real", False, True), ("outfit", "none", False, False),
                ("restyle", "auto", True, True)]:
            argv = ["flow", "draw", "--base", "qwen21", "--image", "fixture.png", "--edit-mode", mode,
                    "--neg-preset", preset, "--prompt", text, "--dry-run"]
            graph = (flow.Graph(), "1", (896, 1216), (26, 2.5, "euler", "simple", 1, (896, 1216)))
            with patch.object(sys, "argv", argv), patch.object(flow, "draw_graph", return_value=graph) as draw, \
                    contextlib.redirect_stderr(io.StringIO()), contextlib.redirect_stdout(io.StringIO()):
                flow.main()
            _, prompt, negative, _, _ = draw.call_args.args
            self.assertEqual(prompt != text, makeup, (mode, preset))
            self.assertEqual("anime" in negative, suppress_anime, (mode, preset))
            self.assertEqual(flow.NEG_REAL_SOFT in negative, preset != "none", (mode, preset))
            self.assertEqual(flow.NEG_UGLY in negative, mode == "restyle", (mode, preset))

    def test_reference_fidelity_reports_score_without_incompatible_advice(self):
        with tempfile.TemporaryDirectory() as folder:
            src, gen = (str(Path(folder) / name) for name in ("src.png", "gen.png"))
            Image.new("RGB", (128, 160), "white").save(src)
            Image.new("RGB", (128, 160), "black").save(gen)
            for mode, key in [("outfit", "旧衣"), ("pose", "姿势"), ("restyle", "质感")]:
                report = flow.fidelity_score(src, gen, edit_mode=mode)
                self.assertEqual(report["verdict"], "FAIL")
                self.assertLess(report["ssim"], 0.72)
                self.assertNotIn("denoise", report["advice"])
                self.assertIn(key, report["advice"])

    def test_intent(self):
        for prompt in ("黑白摄影，街头", "灰度插画", "monochrome, city", "black and white photo",
                       "一幅单色画", "(grayscale:1.2), buildings"):
            self.assertEqual(resolve_style(prompt), "monochrome", prompt)
        for prompt in ("黑白猫", "灰色长发，黑白相间的裙子", "黑白照片挂在彩色墙上", "不要黑白，彩色",
                       "no monochrome", "not a black and white photo", "black and white dress",
                       "monochrome outfit", "soft rim light", "柔和窗光，背景柔焦", "暗调衣服", "low saturation"):
            self.assertEqual(resolve_style(prompt), "standard", prompt)
        self.assertEqual(resolve_style("柔焦摄影"), "soft")
        self.assertEqual(resolve_style("soft focus, flowers"), "soft")
        self.assertEqual(resolve_style("low-key lighting"), "low_key")
        self.assertEqual(resolve_style("夜景，霓虹灯"), "low_key")
        self.assertEqual(resolve_style("黑白", "standard"), "standard")

    def test_color(self):
        for prompt in ("低饱和", "muted colors", "monochrome", "铅笔素描"):
            self.assertFalse(retry_color(prompt, "standard", report(78)))
        self.assertFalse(retry_color("tea", "soft", report(78)))
        self.assertFalse(retry_color("tea", "standard", dict(report(78), meanSat=88)))
        self.assertTrue(retry_color("black dress, grey hair", "standard", report(78)))

    def test_both_engines(self):
        for engine in ("hq2", "flow"):
            for flags, expected in [([], 3), (["--seed", "0"], 1), (["--preserve-prompt"], 3),
                                    (["--seed", "42", "--retry-on-quality-failure", "--retry", "2"], 2)]:
                seen = []
                def capture(prompt, seed, style):
                    seen.append((prompt, seed, style))
                    return 93 if len(seen) == 3 else 78

                def run(a):
                    score = capture(a.prompt, a.seed, a.check_style)
                    return dict(check=score, passed=score >= 85, check_report=report(score),
                                seed=a.seed, path="unused")

                def graph(a, prompt, negative, layers, seed):
                    capture(prompt, seed, a.check_style)
                    return flow.Graph(), "1", (1, 1), (20, 5, "x", "x", 1, [1, 1])

                def score(*args):
                    n = 93 if len(seen) == 3 else 78
                    return n, report(n)

                argv = (["hq2"] if engine == "hq2" else ["flow", "draw"]) + [
                    "--prompt", "blue teapot", "--check", "--json", "--keep-failed", *flags]
                out = io.StringIO()
                with patch.object(sys, "argv", argv), patch.object(hq, "run", run), \
                        patch.multiple(flow, draw_graph=graph, submit=lambda *a, **kw: ["unused"],
                                       stamp_png=lambda *a: None, fish_score=score, image_size=lambda p: [1, 1]), \
                        contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
                    if engine == "hq2":
                        with self.assertRaises(SystemExit) as exc:
                            hq.main()
                        rc = exc.exception.code
                    else:
                        rc = flow.main()
                result = json.loads(out.getvalue())
                self.assertEqual(rc, int(expected != 3))
                self.assertEqual(result["tries"], expected)
                self.assertEqual(result["scores"], [78, 78, 93][:expected])
                self.assertEqual(seen[0][0], "blue teapot")
                if "--seed" in flags:
                    self.assertEqual(seen[0][1], int(flags[1]))
                if expected > 1:
                    self.assertNotEqual(seen[1][1], seen[0][1])
                    self.assertEqual(seen[-1][0].count("full color"), 0 if "--preserve-prompt" in flags else 1)
                self.assertEqual({x[2] for x in seen}, {"standard"})

    def test_late_history_and_shared_retry_budget(self):
        now = [0]
        def read(path, timeout):
            self.assertEqual(path, "/history/job")
            if not now[0]:
                raise TimeoutError()
            if now[0] < 654:
                return {}
            return {"job": {"outputs": {"10": {"images": ["late.png"]}}}}

        with patch.object(draw_policy.time, "monotonic", lambda: now[0]), \
                patch.object(draw_policy.time, "sleep", lambda seconds: now.__setitem__(0, now[0] + seconds)):
            images, _ = draw_policy.wait_for_images(read, "job", ["10"], 670)
            self.assertEqual(images, ["late.png"])
            self.assertFalse(draw_policy.retry_fits(670, 0))
            with self.assertRaisesRegex(RuntimeError, "prompt_id=job"):
                draw_policy.wait_for_images(lambda *a, **kw: {}, "job", ["10"], 670)
            self.assertEqual(now[0], 670)

    def test_history(self):
        self.assertEqual(history_timing({}, 1000), {})
        events = [["execution_start", {"timestamp": 1100}], ["execution_success", {"timestamp": 2100}]]
        self.assertEqual(history_timing({"messages": events}, 1000), {"queueMs": 100, "executionMs": 1000})


if __name__ == "__main__":
    unittest.main()
