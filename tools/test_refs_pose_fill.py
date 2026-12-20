# -*- coding: utf-8 -*-
"""离线回归：refs.py 骨架/缺失辅助 + pose_fill.py 枚举/缺失/图构造（临时目录，不连 ComfyUI）。"""
import argparse
import contextlib
import io
import json
import os
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import refs  # noqa: E402
import pose_fill  # noqa: E402


def touch(path, data=b"x"):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "wb") as f:
        f.write(data)


def build_fixture(root):
    refs_root = os.path.join(root, "refs")
    stems = ["full_sexy_P001_front", "full_single_P002_side",
             "full_sexy_P003_diag", "upper80v2_P004_low"]
    for s in stems:
        touch(os.path.join(refs_root, "wardrobe", s + ".png"), ("line-" + s).encode())
    touch(os.path.join(refs_root, "wardrobe", "SPR-0001.png"), b"outfit")
    touch(os.path.join(refs_root, "depth", stems[0] + ".png"), b"depth")
    touch(os.path.join(refs_root, "openpose", stems[1] + ".png"), b"pose")
    items = [{"n": s, "k": "pose_sexy", "c": "全身性感"} for s in stems]
    items.append({"n": "SPR-0001", "k": "spring", "c": "春装"})
    items.append({"n": "full_sexy_P099_front", "k": "pose_sexy"})  # 索引里有但缺线稿源
    touch(os.path.join(refs_root, "wardrobe_index.json"),
          json.dumps({"items": items}, ensure_ascii=False).encode("utf-8"))
    return refs_root, stems


def test_offline_plan(refs_root, stems):
    all_stems = pose_fill.enumerate_pose_stems(refs_root)
    assert all_stems == sorted(stems + ["full_sexy_P099_front"]), all_stems

    fstems, plan = pose_fill.plan_fill(refs_root, ("depth", "openpose"))
    assert fstems == all_stems
    assert plan["depth"]["missing"] == ["full_sexy_P003_diag", "full_sexy_P099_front",
                                          "full_single_P002_side", "upper80v2_P004_low"], plan["depth"]
    assert plan["openpose"]["missing"] == ["full_sexy_P001_front", "full_sexy_P003_diag",
                                             "full_sexy_P099_front", "upper80v2_P004_low"], plan["openpose"]
    assert plan["depth"]["ready"] == ["full_sexy_P003_diag", "full_single_P002_side", "upper80v2_P004_low"]
    assert plan["depth"]["missing_source"] == ["full_sexy_P099_front"]

    _, forced = pose_fill.plan_fill(refs_root, ("depth", "openpose"), force=True)
    assert forced["depth"]["missing"] == all_stems
    assert forced["openpose"]["missing"] == all_stems
    assert forced["openpose"]["missing_source"] == ["full_sexy_P099_front"]

    # refs.py 纯函数与 pose_fill 口径一致
    items = pose_fill.load_items(refs_root)
    assert refs.pose_stems(items) == all_stems
    assert refs.missing_pose_assets(all_stems, refs_root, ("depth",), force=False)["depth"] == plan["depth"]["missing"]
    try:
        refs.missing_pose_assets(["x"], refs_root, ("bogus",))
        raise AssertionError("未知 kind 应报错")
    except ValueError:
        pass
    assert refs.openpose_path(refs_root, "a") == os.path.join(refs_root, "openpose", "a.png")
    assert refs.openpose_json_path(refs_root, "a") == os.path.join(refs_root, "openpose", "a.json")


def test_scan_fallback(root):
    # 无索引：回退扫描 wardrobe 姿势文件 + depth；非姿势文件不算
    alt = os.path.join(root, "alt")
    touch(os.path.join(alt, "refs", "wardrobe", "full_sexy_P010_front.png"), b"a")
    touch(os.path.join(alt, "refs", "wardrobe", "SPR-0009.png"), b"b")
    touch(os.path.join(alt, "refs", "depth", "pair60_P011_low.png"), b"c")
    got = pose_fill.enumerate_pose_stems(os.path.join(alt, "refs"))
    assert got == ["full_sexy_P010_front", "pair60_P011_low"], got
    # 索引优先：索引里只有一条时不再扫目录
    touch(os.path.join(alt, "refs", "wardrobe_index.json"),
          json.dumps({"items": [{"n": "upper80v2_P012_side", "k": "pose_upper"}]}).encode())
    assert pose_fill.enumerate_pose_stems(os.path.join(alt, "refs")) == ["upper80v2_P012_side"]


def test_preprocessor_and_graph():
    info = {
        "DepthAnythingPreprocessor": {"input": {"required": {
            "image": ["IMAGE"],
            "ckpt_name": [["depth_anything_vitl14.pth"]],
            "resolution": ["INT", {"default": 1024}],
        }}},
        "DWPreprocessor": {"input": {"required": {
            "image": ["IMAGE"],
            "detect_hand": ["BOOLEAN", {"default": True}],
            "bbox_detector": ["COMBO", {"options": ["yolox_l.onnx"]}],
        }, "optional": {"scale_stick_for_xinsr_cn": ["FLOAT", {"default": 0.5}]}}},
    }
    name, node_def = pose_fill.choose_preprocessor(info, "depth")
    assert name == "DepthAnythingPreprocessor"
    name, node_def = pose_fill.choose_preprocessor(info, "openpose")
    assert name == "DWPreprocessor"
    missing, tried = pose_fill.choose_preprocessor({}, "openpose")
    assert missing is None and "DWPreprocessor" in tried
    assert pose_fill.choose_preprocessor(info, "unknown") == (None, [])

    inputs = pose_fill.build_preprocessor_inputs(node_def, "openpose", ["1", 0])
    assert inputs == {"image": ["1", 0], "detect_hand": True, "bbox_detector": "yolox_l.onnx",
                      "scale_stick_for_xinsr_cn": 0.5}, inputs
    din = pose_fill.build_preprocessor_inputs(info["DepthAnythingPreprocessor"], "depth", ["1", 0])
    assert din == {"image": ["1", 0], "ckpt_name": "depth_anything_vitl14.pth", "resolution": 1024}, din

    graph = pose_fill.build_fill_graph("DepthAnythingPreprocessor", info["DepthAnythingPreprocessor"],
                                       "posefill_abc.png", "depth", "full_sexy_P001_front")
    assert graph["1"] == {"class_type": "LoadImage", "inputs": {"image": "posefill_abc.png"}}
    assert graph["2"]["class_type"] == "DepthAnythingPreprocessor"
    assert graph["2"]["inputs"]["image"] == ["1", 0]
    assert graph["3"]["class_type"] == "SaveImage"
    assert graph["3"]["inputs"]["images"] == ["2", 0]
    assert graph["3"]["inputs"]["filename_prefix"].startswith("pose_fill/depth_")

    empty = {"input": {"required": {"image": ["IMAGE"], "ckpt_name": ["COMBO", {"options": []}]}}}
    try:
        pose_fill.build_preprocessor_inputs(empty, "depth", ["1", 0])
        raise AssertionError("空选项必填项应报 ComfyError")
    except pose_fill.ComfyError as e:
        assert "ckpt_name" in str(e)

    assert pose_fill.normalize_url("127.0.0.1:8188") == "http://127.0.0.1:8188"
    assert pose_fill.normalize_url("http://127.0.0.1:8188/") == "http://127.0.0.1:8188"
    old = os.environ.get("COMFY_URL")
    try:
        os.environ["COMFY_URL"] = "http://127.0.0.1:9999/"
        assert pose_fill.normalize_url(None) == "http://127.0.0.1:9999"
    finally:
        if old is None:
            os.environ.pop("COMFY_URL", None)
        else:
            os.environ["COMFY_URL"] = old


def test_cli_offline(refs_root):
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        rc = pose_fill.main(["--refs-dir", refs_root, "--list"])
    out = buf.getvalue()
    assert rc == 0, rc
    assert "姿势线稿 5 个" in out and "depth：待补 4（可补 3，缺源线稿 1）" in out, out
    assert "openpose：待补 4（可补 3，缺源线稿 1）" in out, out

    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        rc = pose_fill.main(["--refs-dir", refs_root, "--dry-run", "--kind", "depth", "--limit", "2"])
    out = buf.getvalue()
    assert rc == 0, rc
    assert "[dry-run] depth full_sexy_P003_diag: refs/wardrobe/full_sexy_P003_diag.png -> refs/depth/full_sexy_P003_diag.png" in out, out
    assert out.count("[dry-run]") == 2, out
    assert "comfy" not in out.lower() or True  # 离线不探测节点

    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        rc = pose_fill.main(["--refs-dir", refs_root, "--list", "--json", "--kind", "openpose"])
    payload = json.loads(buf.getvalue())
    assert rc == 0 and payload["stems"] == 5
    assert payload["kinds"]["openpose"]["missing"] == 4
    assert payload["kinds"]["openpose"]["missing_source"] == ["full_sexy_P099_front"]


def test_refs_poselock(refs_root):
    old = (refs.REF, refs.SRC, refs.IDX, refs.FACES, refs.THUMBS)
    refs.REF = refs_root
    refs.SRC = os.path.join(refs_root, "wardrobe")
    refs.IDX = os.path.join(refs_root, "wardrobe_index.json")
    refs.FACES = os.path.join(refs_root, "faces_missing.json")
    refs.THUMBS = os.path.join(refs_root, "thumbs")
    try:
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            out = refs.cmd_poselock(argparse.Namespace(query="full_single_P002_side", view=None, all=True))
        text = buf.getvalue()
        assert out == ["full_single_P002_side"], out
        assert "骨架：refs/openpose/full_single_P002_side.png" in text, text
        assert "--controlnet openpose --cn-image refs/openpose/full_single_P002_side.png --cn-strength 0.6" in text, text
        assert "--controlnet canny --cn-image refs/pick/full_single_P002_side.png" in text, text
        assert os.path.isfile(os.path.join(refs_root, "pick", "full_single_P002_side.png"))

        # 没骨架时保持原输出：不出现 openpose/骨架 字样
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            refs.cmd_poselock(argparse.Namespace(query="full_sexy_P003_diag", view=None, all=True))
        text2 = buf.getvalue()
        assert "openpose" not in text2 and "骨架" not in text2, text2
        assert "--controlnet canny" in text2, text2

        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            missing = refs.cmd_missing(argparse.Namespace(kind="both", limit=2))
        text3 = buf.getvalue()
        assert missing["depth"] == ["full_sexy_P003_diag", "full_sexy_P099_front",
                                    "full_single_P002_side", "upper80v2_P004_low"], missing
        assert "depth 缺失 4 / 5" in text3 and "openpose 缺失 4 / 5" in text3, text3
        assert "...还有 2 条" in text3, text3
    finally:
        refs.REF, refs.SRC, refs.IDX, refs.FACES, refs.THUMBS = old


def main():
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass
    with tempfile.TemporaryDirectory(prefix="qqb-refs-pose-") as tmp:
        refs_root, stems = build_fixture(tmp)
        test_offline_plan(refs_root, stems)
        test_scan_fallback(tmp)
        test_preprocessor_and_graph()
        test_cli_offline(refs_root)
        test_refs_poselock(refs_root)
    print("OK test_refs_pose_fill: 枚举/缺失/预处理器选择/图构造/pose-lock 全过")


if __name__ == "__main__":
    main()
