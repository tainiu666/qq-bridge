# -*- coding: utf-8 -*-
"""离线回归：色板增量缓存、版本失效、损坏重建。"""
import json, os, sys, tempfile
from PIL import Image

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)


def main():
    with tempfile.TemporaryDirectory(prefix="windex-") as tmp:
        src, out = os.path.join(tmp, "src"), os.path.join(tmp, "out")
        os.makedirs(src); os.makedirs(out)
        os.environ["REFS_WARDROBE_SRC"] = src
        os.environ["REFS_OUT"] = out
        import wardrobe_index as wi
        outfit = os.path.join(src, "SPR-0001.png")
        Image.new("RGB", (64, 64), (220, 30, 30)).save(outfit)
        Image.new("RGB", (64, 64), (40, 40, 40)).save(
            os.path.join(src, "f012345678.png"))
        cf = os.path.join(out, "palette_cache.json")

        wi.main()
        cache = json.load(open(cf, encoding="utf-8"))
        assert set(cache) == {"SPR-0001", "f012345678"}
        assert "hair" in cache["f012345678"]

        orig, calls = wi.palette, []
        wi.palette = lambda *a, **k: calls.append(1) or orig(*a, **k)
        wi.main()
        assert calls == [], "版本未变却重算色板"

        changed = Image.new("RGB", (128, 128), (30, 60, 220))
        changed.paste((200, 35, 20), (20, 20, 108, 108))
        changed.save(outfit)
        wi.main()
        assert calls, "文件版本变化未失效缓存"
        new = json.load(open(cf, encoding="utf-8"))
        assert new["SPR-0001"]["ver"] != cache["SPR-0001"]["ver"]
        assert new["SPR-0001"]["pal"] != cache["SPR-0001"]["pal"]
        wi.palette = orig

        open(cf, "w", encoding="utf-8").write("{bad")
        wi.main()
        rebuilt = json.load(open(cf, encoding="utf-8"))
        assert set(rebuilt) == set(cache)
        assert rebuilt["SPR-0001"]["ver"] == new["SPR-0001"]["ver"]
    print("OK test_wardrobe_index_cache")


if __name__ == "__main__":
    main()
