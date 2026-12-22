# -*- coding: utf-8 -*-
"""离线回归：pose_fill 部分索引合并磁盘扫描、过滤非姿势图、预处理器必填降级。"""
import json
import os
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import pose_fill  # noqa: E402


def touch(path, data=b"x"):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "wb") as f:
        f.write(data)


def test_partial_index_merges_disk():
    with tempfile.TemporaryDirectory(prefix="posefill-merge-") as tmp:
        ref_root = os.path.join(tmp, "refs")
        touch(os.path.join(ref_root, "wardrobe_index.json"),
              json.dumps({"items": [
                  {"n": "full_sexy_P001_front", "k": "pose_sexy"},
                  {"n": "SPR-0001", "k": "spring"},          # 非姿势索引项不入
              ]}, ensure_ascii=False).encode("utf-8"))
        touch(os.path.join(ref_root, "wardrobe", "full_sexy_P001_front.png"))
        touch(os.path.join(ref_root, "wardrobe", "full_single_P002_side.png"), b"new")
        touch(os.path.join(ref_root, "wardrobe", "SPR-0001.png"))
        touch(os.path.join(ref_root, "wardrobe", "random_face.png"))     # 非姿势名
        touch(os.path.join(ref_root, "depth", "upper80v2_P004_low.png"))
        touch(os.path.join(ref_root, "depth", "not_a_pose.png"))         # 非姿势名

        got = pose_fill.enumerate_pose_stems(ref_root)
        assert got == ["full_sexy_P001_front", "full_single_P002_side",
                       "upper80v2_P004_low"], got

        stems, plan = pose_fill.plan_fill(ref_root, ("depth", "openpose"))
        assert stems == got
        assert "full_single_P002_side" in plan["depth"]["ready"], plan["depth"]
        assert "upper80v2_P004_low" in plan["openpose"]["missing_source"], plan["openpose"]
        for bad in ("SPR-0001", "random_face", "not_a_pose"):
            assert bad not in stems


def test_preprocessor_skips_unusable_node():
    info = {
        "DepthAnythingV2Preprocessor": {"input": {"required": {
            "image": ["IMAGE"],
            "model": ["COMBO", {"options": []}],          # 首选：必填项无选项
        }}},
        "DepthAnythingPreprocessor": {"input": {"required": {
            "image": ["IMAGE"],
            "ckpt_name": [["depth_anything_vitl14.pth"]],
            "resolution": ["INT", {"default": 1024}],
        }}},
    }
    name, node_def = pose_fill.choose_preprocessor(info, "depth")
    assert name == "DepthAnythingPreprocessor", (name, node_def)
    graph = pose_fill.build_fill_graph(name, node_def, "posefill_x.png",
                                       "depth", "full_sexy_P001_front")
    assert graph["2"]["class_type"] == "DepthAnythingPreprocessor"
    assert graph["2"]["inputs"]["ckpt_name"] == "depth_anything_vitl14.pth"

    bad = {"OpenposePreprocessor": {"input": {"required": {
        "image": ["IMAGE"], "detector": ["COMBO", {"options": []}]}}}}
    name2, tried = pose_fill.choose_preprocessor(bad, "openpose")
    assert name2 is None and "OpenposePreprocessor" in tried, (name2, tried)

    missing, tried2 = pose_fill.choose_preprocessor({}, "openpose")
    assert missing is None and "DWPreprocessor" in tried2


def main():
    test_partial_index_merges_disk()
    test_preprocessor_skips_unusable_node()
    print("OK test_pose_fill_merge: 部分索引合并/非姿势过滤/预处理器必填降级 全过")


if __name__ == "__main__":
    main()
