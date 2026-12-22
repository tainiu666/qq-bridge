# -*- coding: utf-8 -*-
"""参考图库检索器：查服装 / 姿势 / 人像，并生成拼版预览。

用法:
  python tools/refs.py list  --kind outfit --color 红 --limit 12
  python tools/refs.py list  --kind pose_pair --limit 10
  python tools/refs.py sheet --kind outfit --color 红 --pick AUT-0012,AUT-0033 -o red_autumn
  python tools/refs.py path  AUT-0012 upper80v2_P012_front
  python tools/refs.py pose-lock full_sexy_P012_front   # 线稿+深度(+骨架) 命令
  python tools/refs.py missing --kind openpose          # 列缺深度/骨架的姿势

素材约定：
  refs/depth/<stem>.png     深度图（tools/pose_fill.py --kind depth 补）
  refs/openpose/<stem>.png  OpenPose 骨架图（tools/pose_fill.py --kind openpose 补），
                            可选关键点 JSON 放 refs/openpose/<stem>.json。
  pose-lock 只在骨架图存在时额外打印 openpose 命令，没有骨架不改动原有输出。
"""
import os, sys, json, argparse, glob
import re
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from refs_index_util import search_text

try:  # Windows 终端默认 GBK，中文名里的「・」会炸，强制 UTF-8
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

REF = r"E:\qq-bridge\refs"
IDX = os.path.join(REF, "wardrobe_index.json")
FACES = os.path.join(REF, "faces_index.json")
THUMBS = os.path.join(REF, "thumbs")
SHEETS = os.path.join(REF, "sheets")
SRC = r"F:\ai\originals"
PANEL_GAP = 20
LEFT_SIZE_KEY = "qq_reference_left_size"

KIND_CN = {
    "spring": "春装", "summer": "夏装", "autumn": "秋装", "winter": "冬装",
    "sexy": "性感", "lingerie": "内衣", "swim": "泳装", "party": "派对",
    "pose_full": "全身单人", "pose_sexy": "全身性感", "pose_upper": "上半身",
    "pose_pair": "双人互动", "face": "人像面部",
}


def load():
    items = []
    if os.path.exists(IDX):
        with open(IDX, encoding="utf-8") as f:
            items += json.load(f)["items"]
    if os.path.exists(FACES):
        with open(FACES, encoding="utf-8") as f:
            items += json.load(f)["items"]
    return items


OPENPOSE_DIRNAME = "openpose"


def is_pose_item(it):
    """姿势条目：k 以 pose 开头（pose_full / pose_sexy / pose_upper / pose_pair）。"""
    return isinstance(it, dict) and str(it.get("k", "")).startswith("pose")


def pose_stems(items):
    """从索引条目提取姿势 stem（去重排序），供缺失清单/pose_fill 共用。"""
    return sorted({str(it["n"]) for it in items if is_pose_item(it) and it.get("n")})


def depth_path(ref_root, stem):
    return os.path.join(ref_root, "depth", stem + ".png")


def openpose_path(ref_root, stem):
    """OpenPose 骨架图约定：refs/openpose/<stem>.png。"""
    return os.path.join(ref_root, OPENPOSE_DIRNAME, stem + ".png")


def openpose_json_path(ref_root, stem):
    """可选的 OpenPose 关键点 JSON：refs/openpose/<stem>.json。"""
    return os.path.join(ref_root, OPENPOSE_DIRNAME, stem + ".json")


def missing_pose_assets(stems, ref_root, kinds=("depth", "openpose"), force=False):
    """纯函数：返回各 kind 需要补的 stem 列表（对应图已在就跳过；force=True 全列）。"""
    out = {}
    for kind in kinds:
        if kind == "depth":
            path_fn = depth_path
        elif kind == "openpose":
            path_fn = openpose_path
        else:
            raise ValueError("未知素材类型：%s（只支持 depth / openpose）" % kind)
        out[kind] = [s for s in stems if force or not os.path.isfile(path_fn(ref_root, s))]
    return out


def match(it, kind, color, bright, idx_from, idx_to, view, query=None):
    if kind and it.get("k") != kind:
        return False
    if view and it.get("v") != view:
        return False
    if query:
        blob = search_text(it)
        ok = False
        for group in query.split("|"):
            words = [w for w in group.replace("＋", " ").split() if w]
            if words and all(w.lower() in blob for w in words):
                ok = True
                break
        if not ok:
            return False
    if color:
        names = " ".join(p[2] for p in it.get("pal", [])) + " " + it.get("tag", "")
        if not any(c in names for c in color):
            return False
    if bright:
        names = it.get("tag", "")
        if bright not in names:
            return False
    if idx_from is not None and it.get("i", 0) < idx_from:
        return False
    if idx_to is not None and it.get("i", 0) > idx_to:
        return False
    return True


def cmd_list(a):
    items = load()
    colors = a.color.split("|") if a.color else None
    hits = [it for it in items if match(it, a.kind, colors, a.bright,
                                        a.idx_from, a.idx_to, a.view, a.query)]
    if a.sort == "idx":
        hits.sort(key=lambda x: (x.get("k", ""), x.get("i", 0), x.get("v", "")))
    print("命中 %d 条" % len(hits))
    for it in hits[: a.limit]:
        nm = it.get("nm") or it.get("sty") or ""
        cls = it.get("cls") or it.get("c", "")
        extra = it.get("ang") or it.get("hair") or it.get("tag", "")
        print("%-26s %-34s %-14s %s" % (it["n"], nm, cls, extra))
    return hits


def cmd_path(a):
    for n in a.names:
        stem = os.path.splitext(os.path.basename(n))[0]
        p = os.path.join(SRC, stem + ".png")
        th = os.path.join(THUMBS, stem + ".jpg")
        print(stem)
        print("  原图 : %s  %s" % (p, "OK" if os.path.exists(p) else "缺失"))
        print("  缩略 : %s  %s" % (th, "OK" if os.path.exists(th) else "缺失"))


def cmd_sheet(a):
    from PIL import Image, ImageDraw, ImageFont
    if not 1 <= a.n <= 400:
        raise ValueError("拼版张数必须为 1 到 400")
    if not 1 <= a.cols <= 20:
        raise ValueError("拼版列数必须为 1 到 20")
    if not 64 <= a.cell <= 1000:
        raise ValueError("单元格边长必须为 64 到 1000 像素")
    if a.out and not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", a.out):
        raise ValueError("输出名称仅允许 1 到 64 位字母、数字、下划线和连字符")
    items = load()
    picked = []
    if a.pick:
        want = [s.strip() for s in a.pick.split(",") if s.strip()]
        byname = {it["n"]: it for it in items}
        for w in want:
            if w in byname:
                picked.append(byname[w])
            else:
                cand = [it for it in items if it["n"].startswith(w)]
                picked += cand[:1]
        if a.kind:
            picked = [it for it in picked if it.get("k") == a.kind] or picked
    else:
        colors = a.color.split("|") if a.color else None
        hits = [it for it in items if match(it, a.kind, colors, a.bright, a.idx_from, a.idx_to, a.view)]
        hits.sort(key=lambda x: (x.get("k", ""), x.get("i", 0)))
        step = max(1, len(hits) // max(1, a.n))
        picked = hits[::step][: a.n]
    if not picked:
        print("没有命中，放宽条件试试")
        return
    os.makedirs(SHEETS, exist_ok=True)
    cell_w, cell_h = a.cell, int(a.cell * 1.5)
    cols = a.cols
    rows = (len(picked) + cols - 1) // cols
    pad, label_h = 10, 26
    width = cols * (cell_w + pad) + pad
    height = rows * (cell_h + label_h + pad) + pad
    if width * height > 40_000_000:
        raise ValueError("拼版像素数超过 4000 万，请减少张数、列数或单元格大小")
    sheet = Image.new("RGB", (width, height), (245, 245, 245))
    draw = ImageDraw.Draw(sheet)
    try:
        font = ImageFont.truetype("C:/Windows/Fonts/consola.ttf", 20)
    except Exception:
        font = ImageFont.load_default()
    for k, it in enumerate(picked):
        th = os.path.join(THUMBS, it["n"] + ".jpg")
        if not os.path.exists(th):
            continue
        im = Image.open(th).convert("RGB")
        im.thumbnail((cell_w, cell_h), Image.Resampling.LANCZOS)
        cx = pad + (k % cols) * (cell_w + pad)
        cy = pad + (k // cols) * (cell_h + label_h + pad)
        sheet.paste(im, (cx + (cell_w - im.width) // 2, cy + (cell_h - im.height) // 2))
        draw.text((cx + 4, cy + cell_h + 3), it["n"], fill=(20, 20, 20), font=font)
    os.makedirs(SHEETS, exist_ok=True)
    out = os.path.join(SHEETS, (a.out or "sheet") + ".jpg")
    sheet.save(out, "JPEG", quality=88)
    print(out)
    print("共 %d 张：" % len(picked))
    print(",".join(it["n"] for it in picked))


def cmd_stage(a):
    """把选中的原图复制到 refs/pick/（保证 edit_image 认为在工作区内）。"""
    import shutil
    dst_dir = os.path.join(REF, "pick")
    os.makedirs(dst_dir, exist_ok=True)
    for n in a.names:
        stem = os.path.splitext(os.path.basename(n))[0]
        src = os.path.join(SRC, stem + ".png")
        if not os.path.exists(src):
            print("缺失:", src)
            continue
        dst = os.path.join(dst_dir, stem + ".png")
        if not os.path.exists(dst) or os.path.getsize(dst) != os.path.getsize(src):
            shutil.copy2(src, dst)
        print(dst)


HAIR_LEX = [
    ("中长发", "medium-long hair"), ("锁骨长", "collarbone length"), ("中长", "medium-long"),
    ("短发", "short hair"), ("中发", "medium hair"), ("长发", "long hair"),
    ("波波头", "bob cut"), ("蘑菇头", "mushroom cut"), ("狼尾", "wolf cut"),
    ("hush cut", "hush cut"), ("Hush Cut", "hush cut"),
    ("一刀切", "blunt bangs"), ("空气刘海", "see-through bangs"), ("齐刘海", "blunt bangs"),
    ("八字", "curtain bangs"), ("侧刘海", "side bangs"), ("长刘海", "long bangs"),
    ("无刘海", "no bangs"), ("刘海", "bangs"),
    ("螺旋卷", "spiral curls"), ("卷烫", "curly hair"), ("微卷", "slight wavy hair"),
    ("内扣", "inward curled ends"), ("外翘", "flipped ends"), ("电棒卷", "curled with iron"),
    ("直发", "straight hair"), ("顺直", "straight hair"),
    ("层次", "layered hair"), ("碎发", "choppy ends"), ("修颜", "face-framing"),
    ("挑染", "highlights"), ("发尾染", "dip dyed ends"),
    ("湿发感", "wet hair look"), ("蓬松", "fluffy hair"), ("密集", "dense"),
    ("光泽", "glossy hair"), ("亮", "glossy"), ("挽耳", "tucked behind ear"),
    ("两用刘海", "versatile bangs"), ("轻羽", "feathered"), ("蝴蝶剪", "butterfly cut"),
    ("高层次", "high layered"), ("圆润", "rounded silhouette"), ("自然", "natural"),
]

COLOR_LEX = {
    "浅棕": "light brown", "深棕": "dark brown", "棕": "brown", "米白": "off-white",
    "米色": "beige", "奶茶": "milk tea", "奶茶米色": "milk tea beige", "灰米色": "grey beige",
    "薰衣草灰": "lavender grey", "烟灰": "smoke grey", "灰": "grey", "银": "silver",
    "黑": "black", "白": "white", "橙": "orange", "浅橙": "light orange", "深橙": "dark orange",
    "红": "red", "深红": "dark red", "樱桃红": "cherry red", "酒红": "wine red", "粉": "pink",
    "蓝": "blue", "深蓝": "navy blue", "藏青": "navy", "绿": "green", "薄荷绿": "mint green",
    "紫": "purple", "金": "gold", "金发": "blonde", "黄": "yellow", "卡其": "khaki",
    "咖啡": "coffee brown", "暗": "dark",
}


def _tr_color(zh):
    zh = (zh or "").strip()
    if not zh:
        return ""
    if zh in COLOR_LEX:
        return COLOR_LEX[zh]
    for key in sorted(COLOR_LEX, key=len, reverse=True):
        if key in zh:
            return COLOR_LEX[key]
    return ""


def tags_for(stem):
    """给任意素材 ID 生成可直接拼进 prompt 的英文 tag 串。"""
    items = load()
    it = next((i for i in items if i.get("n") == stem), None)
    if not it:
        cand = [i for i in items if i.get("n", "").startswith(stem)]
        it = cand[0] if cand else None
    if not it:
        return None

    kind = str(it.get("k", ""))
    out = []
    note = ""

    if it.get("en"):
        out.append(it["en"])
    elif kind.startswith("pose"):
        try:
            with open(os.path.join(REF, "pose_tags.json"), encoding="utf-8") as fp:
                pj = json.load(fp)
            nm = str(it.get("nm") or it.get("name") or it.get("n") or "").strip()
            hit = pj.get("poses", {}).get(nm)
            if hit:
                out.append(hit["tags"])
                ang = it.get("ang") or it.get("vc")
                if ang and ang in pj.get("angles", {}):
                    out.append(pj["angles"][ang])
        except Exception:
            note = "pose_tags.json 缺失，先跑 tools/pose_tags.py build"
    elif kind == "face":
        sty = (it.get("sty") or "").strip()
        matched_len = False
        if sty and sty != "标准基础款":
            work = sty  # 命中后打洞，避免「中发」在「中长发」里再匹配一次
            hits = []
            for zh, en in sorted(HAIR_LEX, key=lambda x: -len(x[0])):
                if zh in work:
                    hits.append(en)
                    if zh in ("短发", "中发", "中长发", "长发", "中长", "锁骨长"):
                        matched_len = True
                    work = work.replace(zh, "|")
            out.append(", ".join(dict.fromkeys(hits)))
        if not matched_len:
            hl = {
                "短发": "short hair", "中发": "medium hair",
                "中长发": "medium-long hair", "长发": "long hair",
            }.get((it.get("hair") or "").strip(), "")
            if hl:
                out.append(hl)
        note = "发型 tag 由中文描述合成，可再叠 hair color"

    cols = []
    for pal in (it.get("pal") or [])[:3]:
        if isinstance(pal, list) and len(pal) >= 3:
            en = _tr_color(pal[2])
            if en and en not in cols:
                cols.append(en)
    if cols and it.get("en"):
        out.append("main colors: " + ", ".join(cols))

    return {"stem": it.get("n"), "kind": kind, "cn": it.get("nm") or it.get("c", ""), "tags": ", ".join(x for x in out if x), "note": note}


def cmd_tags(a):
    """任意素材 ID / 中文名 → 可直接进 prompt 的英文 tag。"""
    items = load()
    for q in a.names:
        stem = os.path.splitext(os.path.basename(q))[0]
        got = tags_for(stem)
        if not got:
            ql = q.lower()
            hits = [i for i in items if ql in search_text(i)]
            if not hits:
                print("[未命中] %s" % q)
                continue
            if len(hits) > 1 and not a.all:
                print("[%s] 命中 %d 条，取第一条（--all 全列）：" % (q, len(hits)))
                for h in hits[:8]:
                    print("    ", h["n"], h.get("nm", ""))
            for h in (hits if a.all else hits[:1]):
                got = tags_for(h["n"])
                if got:
                    print("%-22s %-8s %s" % (got["stem"], got["kind"], got["cn"]))
                    print("    " + got["tags"])
        else:
            print("%-22s %-8s %s" % (got["stem"], got["kind"], got["cn"]))
            print("    " + got["tags"])
            if got["note"]:
                print("    注：" + got["note"])


def cmd_missing(a):
    """列出姿势线稿缺深度图 / OpenPose 骨架图的条目（离线，不连 ComfyUI）。"""
    kinds = ("depth", "openpose") if a.kind == "both" else (a.kind,)
    stems = pose_stems(load())
    missing = missing_pose_assets(stems, REF, kinds)
    for kind in kinds:
        left = missing[kind]
        print("%s 缺失 %d / %d" % (kind, len(left), len(stems)))
        for s in left[: a.limit]:
            print("  " + s)
        if len(left) > a.limit:
            print("  ...还有 %d 条（--limit 调整）" % (len(left) - a.limit))
    return missing


def cmd_poselock(a):
    """按姿势名/stem 找齐人偶线稿 + 配对深度图(+骨架图)，线稿暂存进 refs/pick/，并打印可直接跑的命令。"""
    import shutil
    items = load()
    poses = [it for it in items if str(it.get("k", "")).startswith("pose")]
    q = (a.query or "").strip()
    if not q:
        raise SystemExit("用法: refs.py pose-lock <姿势stem 或 中文名> [--view 侧面] [--all]")

    stems = []
    if q in {it["n"] for it in poses}:
        stems = [q]
    else:
        ql = q.lower()
        hits = [it for it in poses
                if ql in search_text(it)
                or q in (it.get("nm") or "")
                or q in (it.get("cls") or "")
                or ql in it["n"].lower()]
        if a.view:
            hits = [it for it in hits if it.get("ang") == a.view] or hits
        stems = [it["n"] for it in hits]

    if not stems:
        raise SystemExit("没找到姿势：%s（试 refs.py list --kind pose_sexy --query ...）" % q)

    if len(stems) > 1 and not a.all:
        print("命中 %d 条，取第一条（加 --all 全跑）：" % len(stems))
        for s in stems[:8]:
            print("   ", s)
        stems = stems[:1]

    dst_dir = os.path.join(REF, "pick")
    os.makedirs(dst_dir, exist_ok=True)
    depth_dir = os.path.join(REF, "depth")
    out = []

    for stem in stems:
        it = next((p for p in poses if p["n"] == stem), {})
        br = os.path.join(SRC, stem + ".png")
        dp = os.path.join(depth_dir, stem + ".png")
        op = openpose_path(REF, stem)
        print("")
        print("姿势：%s  [%s]  %s" % (stem, it.get("cls", "?"), it.get("nm", "")))
        line_path = ""
        if os.path.exists(br):
            line_path = os.path.join(dst_dir, stem + ".png")
            if not os.path.exists(line_path) or os.path.getsize(line_path) != os.path.getsize(br):
                shutil.copy2(br, line_path)
            print("  线稿：%s  （已暂存）" % os.path.relpath(line_path, os.path.dirname(REF)).replace(os.sep, "/"))
        else:
            print("  线稿：缺失 %s" % br)
        if os.path.exists(dp):
            print("  深度：%s" % os.path.relpath(dp, os.path.dirname(REF)).replace(os.sep, "/"))
        else:
            print("  深度：无配对")
        # 骨架图只在存在时打印，避免没有骨架素材时改变原有 pose-lock 输出。
        if os.path.exists(op):
            print("  骨架：%s" % os.path.relpath(op, os.path.dirname(REF)).replace(os.sep, "/"))

        if line_path:
            rel_line = os.path.relpath(line_path, os.path.dirname(REF)).replace(os.sep, "/")
            print("")
            print("  # 线稿锁姿势（canny，先试这个）")
            print('  $PY tools/comfy_flow.py draw --controlnet canny --cn-image %s --cn-strength 0.5 --prompt "..." --check' % rel_line)
        if os.path.exists(dp):
            rel_dp = os.path.relpath(dp, os.path.dirname(REF)).replace(os.sep, "/")
            print("")
            print("  # 深度锁姿势（形体更自然，脸要 end 0.65）")
            print('  $PY tools/comfy_flow.py draw --controlnet depth --cn-image %s --cn-strength 0.6 --cn-end 0.65 --prompt "..." --check' % rel_dp)
            if line_path:
                print("")
                print("  # 双挂（深度为主 + 线稿轻补轮廓）")
                print('  $PY tools/comfy_flow.py draw --controlnet depth --cn-image %s --cn-strength 0.6 --cn-end 0.65 \\' % rel_dp)
                print('    --controlnet2 canny --cn-image2 %s --cn-strength2 0.25 --cn-end2 0.5 --prompt "..." --check' % rel_line)
        if os.path.exists(op):
            rel_op = os.path.relpath(op, os.path.dirname(REF)).replace(os.sep, "/")
            print("")
            print("  # 骨架锁姿势（openpose）")
            print('  $PY tools/comfy_flow.py draw --controlnet openpose --cn-image %s --cn-strength 0.6 --prompt "..." --check' % rel_op)
            if line_path:
                print("")
                print("  # 双挂（骨架为主 + 线稿轻补轮廓）")
                print('  $PY tools/comfy_flow.py draw --controlnet openpose --cn-image %s --cn-strength 0.6 \\' % rel_op)
                print('    --controlnet2 canny --cn-image2 %s --cn-strength2 0.25 --cn-end2 0.5 --prompt "..." --check' % rel_line)
        print("")
        out.append(stem)
    return out

def reference_panels(source, legacy_seam=False):
    """返回 compose 图中角色和参考图的裁剪范围 (left, right)；认不出来返回 None。

    legacy_seam=True 才允许「没有布局元数据时猜居中灰缝」。灰缝是 compose 画的 2px 灰线，
    但普通照片里同样可能出现一条竖直的浅灰边（墙缝、门框、分割线），顺手猜就会把整张图
    当成拼版去裁。所以只有调用方**明确声明**这张就是 compose 合成图（CLI --paired-reference）
    时才开这个回退；默认只信 compose 自己写进去的布局元数据（PNG tEXt / JPEG EXIF 270）。
    """
    from PIL import Image
    with Image.open(source) as image:
        width, height = image.size
        left_size = image.info.get(LEFT_SIZE_KEY)
        if not left_size:
            desc = image.getexif().get(270)
            if isinstance(desc, str) and desc.startswith(LEFT_SIZE_KEY + "="):
                left_size = desc.split("=", 1)[1]
        if left_size:
            try:
                left_width, left_height = map(int, left_size.split("x"))
            except (AttributeError, ValueError):
                left_width = left_height = 0
        elif not legacy_seam:
            # 没有布局元数据、调用方也没声明这是合成图：不猜，交给上层按整图处理。
            return None
        else:
            # 保持兼容，旧 compose JPEG 只有居中灰线，没有布局元数据。
            gray = image.convert("L")
            samples = [gray.crop((0, y, width, y + 1)).tobytes()
                       for y in (0, height // 4, height // 2, height * 3 // 4, height - 1)]
            divider = next((x for x in range(width // 5, width * 4 // 5)
                            if all(208 <= row[x] <= 221 and 208 <= row[x + 1] <= 221 for row in samples)), -1)
            left_width, left_height = divider - PANEL_GAP // 2, height
    right_x = left_width + PANEL_GAP
    if left_height != height or left_width < 2 or width - right_x < 2:
        raise RuntimeError("合成图没有可用的左右布局。请重新用 refs.py compose 生成参考图。")
    return (0, 0, left_width, height), (right_x, 0, width - right_x, height)


def cmd_compose(a):
    """把角色和服装或姿势参考放进一张图。"""
    from PIL import Image, ImageDraw, ImageOps, PngImagePlugin
    her_path = a.her or os.path.join(REF, "1769.png")
    if not a.her and not os.path.isfile(her_path):
        her_path = os.path.join(REF, "fish_official.png")
    cloth_stem = os.path.splitext(os.path.basename(a.cloth))[0]
    cloth_path = (a.cloth if os.path.dirname(a.cloth) or os.path.isfile(a.cloth)
                  else os.path.join(REF, "pick", cloth_stem + ".png"))
    if not os.path.isfile(her_path):
        raise SystemExit("找不到角色原图，请重新保存或检查 --her。")
    if not os.path.isfile(cloth_path):
        raise SystemExit("找不到参考图，图库素材请先用 refs.py stage。")
    H = a.height

    def fit(p):
        with Image.open(p) as source:
            rgba = ImageOps.exif_transpose(source).convert("RGBA")
        w = max(2, round(rgba.width * H / rgba.height))
        rgba = rgba.resize((w, H), Image.Resampling.LANCZOS)
        rgb = Image.new("RGB", rgba.size, "white")
        rgb.paste(rgba, mask=rgba.getchannel("A"))
        return rgb

    A, B = fit(her_path), fit(cloth_path)
    gap = PANEL_GAP
    out = Image.new("RGB", (A.width + gap + B.width, H), (255, 255, 255))
    out.paste(A, (0, 0))
    out.paste(B, (A.width + gap, 0))
    d = ImageDraw.Draw(out)
    d.line([(A.width + gap // 2, 0), (A.width + gap // 2, H)], fill=(215, 215, 215), width=2)
    os.makedirs(os.path.join(REF, "pick"), exist_ok=True)
    dst = a.out or os.path.join(REF, "pick", "combo_" + cloth_stem + ".jpg")
    left_size = "%dx%d" % A.size
    if dst.lower().endswith(".png"):
        info = PngImagePlugin.PngInfo()
        info.add_text(LEFT_SIZE_KEY, left_size)
        out.save(dst, pnginfo=info)
    else:
        exif = Image.Exif()
        exif[270] = LEFT_SIZE_KEY + "=" + left_size
        out.save(dst, "JPEG", quality=92, exif=exif)
    print(dst)
    print("%dx%d" % (out.width, out.height))


def main():
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)

    def common(p):
        p.add_argument("--kind", "-k")
        p.add_argument("--query", "-q", help="中文语义检索：空格=且，| =或（如 '站姿 单臂' 或 '坐姿|蹲姿'）")
        p.add_argument("--color", "-c")
        p.add_argument("--bright", "-b")
        p.add_argument("--idx-from", type=int)
        p.add_argument("--idx-to", type=int)
        p.add_argument("--view", "-v")

    p1 = sub.add_parser("list"); common(p1)
    p1.add_argument("--limit", "-n", type=int, default=15)
    p1.add_argument("--sort", default="idx")
    p1.set_defaults(fn=cmd_list)

    p2 = sub.add_parser("sheet"); common(p2)
    p2.add_argument("--pick")
    p2.add_argument("-n", type=int, default=9)
    p2.add_argument("--cols", type=int, default=3)
    p2.add_argument("--cell", type=int, default=300)
    p2.add_argument("-o", "--out")
    p2.set_defaults(fn=cmd_sheet)

    p3 = sub.add_parser("path")
    p3.add_argument("names", nargs="+")
    p3.set_defaults(fn=cmd_path)

    p4 = sub.add_parser("stage")
    p4.add_argument("names", nargs="+")
    p4.set_defaults(fn=cmd_stage)

    p5 = sub.add_parser("compose")
    p5.add_argument("cloth", help="已暂存的服装/姿势素材 ID 或本地图片路径")
    p5.add_argument("--her")
    p5.add_argument("--height", type=int, default=1024)
    p5.add_argument("--out", help="自定合成图路径。PNG 会记录左侧角色的比例")
    p5.set_defaults(fn=cmd_compose)

    p6 = sub.add_parser("pose-lock", help="按姿势找齐人偶线稿+深度图并打印出图命令")
    p6.add_argument("query", help="姿势 stem（full_sexy_P066_side）或中文名（桥式高抬胯）")
    p6.add_argument("--view", choices=["正面", "侧面", "斜侧", "俯视", "仰视"], help="机位筛选")
    p6.add_argument("--all", action="store_true", help="命中多条时全部处理")
    p6.set_defaults(fn=cmd_poselock)

    p6b = sub.add_parser("missing", help="列出缺深度图/OpenPose 骨架图的姿势")
    p6b.add_argument("--kind", choices=["depth", "openpose", "both"], default="both")
    p6b.add_argument("--limit", type=int, default=20)
    p6b.set_defaults(fn=cmd_missing)

    p7 = sub.add_parser("tags", help="任意素材 ID 或中文名 → prompt 用的英文 tag")
    p7.add_argument("names", nargs="+")
    p7.add_argument("--all", action="store_true", help="模糊命中多条时全部列出")
    p7.set_defaults(fn=cmd_tags)

    a = ap.parse_args()
    a.fn(a)


if __name__ == "__main__":
    main()
