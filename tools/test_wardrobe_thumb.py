# -*- coding: utf-8 -*-
"""离线验收：同名源图替换后缩略图失效重建，写盘原子且失败不毁旧图。"""
import os, sys, tempfile, unittest, importlib
from PIL import Image

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)


def _png(path, color, size=(320, 320)):
    Image.new("RGB", size, color).save(path, "PNG")


class WardrobeThumbTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        os.environ["REFS_WARDROBE_SRC"] = os.path.join(self.tmp.name, "src")
        os.environ["REFS_OUT"] = os.path.join(self.tmp.name, "out")
        os.makedirs(os.environ["REFS_WARDROBE_SRC"])
        os.makedirs(os.environ["REFS_OUT"])
        import wardrobe_index
        self.mod = importlib.reload(wardrobe_index)
        self.src = os.environ["REFS_WARDROBE_SRC"]
        self.out = os.environ["REFS_OUT"]

    def tearDown(self):
        self.tmp.cleanup()

    def test_same_name_replace_refreshes_thumbnail_atomically(self):
        p = os.path.join(self.src, "SPR-0001.png")
        _png(p, (255, 0, 0))
        self.mod.main()
        thumb = os.path.join(self.out, "thumbs", "SPR-0001.jpg")
        with Image.open(thumb) as im:
            self.assertGreater(im.convert("RGB").getpixel((5, 5))[0], 200)
        # 同名替换为新内容，并确保源图 mtime 晚于旧缩略图
        tm = os.stat(thumb).st_mtime_ns
        _png(p, (0, 0, 255))
        os.utime(p, ns=(tm + 1_000_000_000, tm + 1_000_000_000))
        self.mod.main()
        with Image.open(thumb) as im:
            self.assertGreater(im.convert("RGB").getpixel((5, 5))[2], 200)
        # 再跑一次未变源图不应重写缩略图
        tm2 = os.stat(thumb).st_mtime_ns
        self.mod.main()
        self.assertEqual(os.stat(thumb).st_mtime_ns, tm2)
        self.assertEqual(
            [f for f in os.listdir(os.path.dirname(thumb)) if f.endswith(".tmp")], [])

    def test_warm_index_avoids_source_open_and_repairs_truncated_thumbnail(self):
        from unittest.mock import patch
        p = os.path.join(self.src, "SPR-0001.png")
        _png(p, "red")
        self.mod.main()
        with patch.object(Image, "open", wraps=Image.open) as read:
            self.mod.main()
            read.assert_not_called()
        thumb = os.path.join(self.out, "thumbs", "SPR-0001.jpg")
        with open(thumb, "wb") as f:
            f.write(b"bad")
        self.mod.main()
        with Image.open(thumb) as image:
            image.verify()

    def test_same_path_with_an_older_timestamp(self):
        p = os.path.join(self.src, "SPR-0001.png")
        _png(p, "red")
        self.mod.main()
        original = os.stat(p).st_mtime_ns
        _png(p, "blue")
        os.utime(p, ns=(original - 5_000_000_000,) * 2)
        self.mod.main()
        with Image.open(os.path.join(self.out, "thumbs", "SPR-0001.jpg")) as image:
            self.assertGreater(image.getpixel((5, 5))[2], 200)

    def test_failed_render_keeps_old_thumbnail(self):
        p = os.path.join(self.src, "SPR-0001.png")
        _png(p, (255, 0, 0))
        self.mod.main()
        thumb = os.path.join(self.out, "thumbs", "SPR-0001.jpg")
        old = os.stat(thumb).st_mtime_ns

        class Broken:
            size = (10, 10)

            def convert(self, *a, **k):
                raise RuntimeError("boom")

        with self.assertRaises(RuntimeError):
            self.mod.write_thumb_atomic(Broken(), thumb)
        self.assertTrue(os.path.exists(thumb))
        self.assertEqual(os.stat(thumb).st_mtime_ns, old)
        self.assertEqual(
            [f for f in os.listdir(os.path.dirname(thumb)) if f.endswith(".tmp")], [])


if __name__ == "__main__":
    unittest.main()
