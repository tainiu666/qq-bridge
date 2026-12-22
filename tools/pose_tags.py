# -*- coding: utf-8 -*-
"""姿势库中文名 → danbooru tag 对照表。

用法:
  python tools/pose_tags.py build            # 从 refs/wardrobe_index.json 生成 refs/pose_tags.json
  python tools/pose_tags.py lookup 跪立       # 查中文姿势名（模糊匹配）
  python tools/pose_tags.py lookup 趴卧 --cls 趴卧
  python tools/pose_tags.py lookup P001 --json
"""
import argparse
import json
import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
INDEX = os.path.join(ROOT, "refs", "wardrobe_index.json")
OUT = os.path.join(ROOT, "refs", "pose_tags.json")

# 机位 → 视角 tag
ANGLES = {
    "正面": "front view",
    "侧面": "from side",
    "斜侧": "three-quarter view",
    "俯视": "from above",
    "仰视": "from below",
}

# 类别兜底
BASE = {
    "站姿": "standing",
    "坐姿": "sitting",
    "跪立": "kneeling",
    "跪立・四肢着地": "all fours",
    "趴卧": "lying",
    "蹲姿": "squatting",
    "侧坐・女孩坐": "sitting, side sitting",
    "特殊": "solo",
}

# 中文词 → tag（按出现顺序拼接，去重）。长的放前面，避免被短词抢。
LEXICON = [
    ("四肢着地", "all fours, hands on floor"),
    ("猫式", "all fours, arched back, cat pose"),
    ("骑乘风", "straddling, spread legs"),
    ("反向四肢着地", "reverse all fours"),
    ("桌面式", "table pose"),
    ("M字开腿", "spread legs, m-shaped legs"),
    ("M字", "m-shaped legs"),
    ("V字开腿", "spread legs, legs up, v-shaped legs"),
    ("V字", "v-shaped legs"),
    ("全开横叉", "side splits, legs wide open"),
    ("横叉", "side splits"),
    ("劈叉", "splits"),
    ("桥式", "bridge pose, arched back"),
    ("肩倒立", "shoulder stand"),
    ("团身仰翻", "curled up, lying on back, legs up"),
    ("团身", "curled up"),
    ("仰卧", "lying on back"),
    ("俯卧", "lying prone, on stomach"),
    ("侧卧", "lying on side"),
    ("趴卧", "lying on stomach"),
    ("跪立", "kneeling"),
    ("正坐", "seiza, kneeling"),
    ("鸭子坐", "wariza, w-sitting"),
    ("鸭子", "w-sitting"),
    ("单膝跪", "one knee down, kneeling"),
    ("蹲姿", "squatting"),
    ("蹲", "squatting"),
    ("踮脚", "on tiptoes"),
    ("站立", "standing"),
    ("站姿", "standing"),
    ("坐姿", "sitting"),
    ("女孩坐", "sitting"),
    ("侧坐", "side sitting"),
    ("坐", "sitting"),
    ("前倾", "leaning forward"),
    ("前屈", "bent over"),
    ("后仰", "leaning back, arched back"),
    ("挺背", "straight back"),
    ("挺胸", "chest out"),
    ("挺腰", "arched back"),
    ("后仰坐", "leaning back, sitting"),
    ("顶胯", "hip thrust, tilted pelvis"),
    ("压胯", "lowered hips"),
    ("沉胯", "lowered hips"),
    ("摆胯", "hip sway"),
    ("扭腰", "twisting waist"),
    ("翘臀", "arched back, ass emphasis"),
    ("强调臀部", "ass emphasis"),
    ("强调腰线", "waist emphasis"),
    ("回眸", "looking back"),
    ("回望", "looking back"),
    ("顾盼", "looking back"),
    ("立式平衡", "standing on one leg"),
    ("单腿抬", "one leg up"),
    ("单腿高抬", "one leg high up"),
    ("单腿后抬", "one leg raised behind"),
    ("单腿后高抬", "one leg high behind"),
    ("单腿大幅外开", "one leg spread wide"),
    ("单腿侧高抬", "one leg raised to side"),
    ("单膝立起", "one knee up"),
    ("单膝内收", "one knee tucked in"),
    ("单膝外展", "one knee out"),
    ("双腿斜伸", "legs extended diagonally"),
    ("双腿斜向前伸", "legs extended forward"),
    ("双腿竖直向上", "legs straight up"),
    ("双腿上抬", "legs raised"),
    ("双腿悬空", "legs dangling"),
    ("双腿抬起", "legs raised"),
    ("双膝并拢侧倒", "knees together, legs to side"),
    ("双膝外展", "knees out"),
    ("双膝打开", "knees apart"),
    ("双膝微开", "knees slightly apart"),
    ("开膝", "knees apart"),
    ("开腿", "spread legs"),
    ("大张", "spread wide"),
    ("大幅", "wide"),
    ("外开", "spread"),
    ("外展", "spread"),
    ("抱单膝", "hugging own leg"),
    ("抱膝", "hugging knees, knees up"),
    ("抱腿", "hugging own legs"),
    ("抱大腿", "hugging own thighs"),
    ("抱头", "hands behind head"),
    ("抱后脑", "hands behind head"),
    ("双手抱头", "hands behind head"),
    ("扶手", "hands on"),
    ("扶膝", "hands on knees"),
    ("双手扶膝", "hands on knees"),
    ("扶腿", "hands on thighs"),
    ("扶腰", "hands on hips"),
    ("双手扶腰", "hands on hips"),
    ("扶墙", "hand on wall"),
    ("扶脸颊", "hand on own cheek"),
    ("手扶脸颊", "hand on own cheek"),
    ("托腮", "hand on own cheek"),
    ("撩发", "hand in own hair"),
    ("抚发", "hand in own hair"),
    ("抚颈", "hand on own neck"),
    ("抚后颈", "hand on own neck"),
    ("摸颈", "hand on own neck"),
    ("抚后脑", "hand behind own head"),
    ("单手抚后脑", "one hand behind head"),
    ("手抚脚踝", "hand on own ankle"),
    ("握踝", "holding own ankle"),
    ("握脚跟", "holding own heel"),
    ("握脚踝", "holding own ankle"),
    ("单手伸向脚跟", "one hand reaching to heel"),
    ("双手触地", "hands on floor"),
    ("手触地", "hand on floor"),
    ("单手触地", "one hand on floor"),
    ("双手前撑", "hands forward, propped up"),
    ("双手后撑", "leaning back on hands"),
    ("前撑", "propped up"),
    ("后撑", "leaning back on hands"),
    ("双手后撑挺胸", "leaning back on hands, chest out"),
    ("肘撑", "elbow support"),
    ("双肘支撑", "propped on both elbows"),
    ("单肘支撑", "propped on one elbow"),
    ("侧肘支撑", "propped on elbow"),
    ("单手支撑", "propped on one hand"),
    ("肘部支撑", "propped on elbow"),
    ("支撑", "propped up"),
    ("双臂上举", "arms up"),
    ("双臂上举伸展", "arms up, stretching"),
    ("双臂后展", "arms back"),
    ("双臂V字", "arms up in v"),
    ("单臂上举", "one arm up"),
    ("单臂上伸", "one arm up"),
    ("双手背后", "hands behind back"),
    ("双臂过头", "arms over head"),
    ("手臂过头", "arms over head"),
    ("双手抚后颈", "both hands behind neck"),
    ("伸展", "stretching"),
    ("扭转腰身", "twisting waist"),
    ("身体柔弯", "body bent gracefully"),
    ("柔弯", "graceful bend"),
    ("发丝飘扬", "hair flowing"),
    ("似沐浴中", "as if bathing"),
    ("挤胸", "cleavage squeeze"),
    ("顶胯回眸", "hip thrust, looking back"),
    ("单臂上举顶胯", "one arm up, hip thrust"),
    ("抬背", "back raised"),
    ("胸口上挺", "chest up"),
    ("以臂枕头", "head on arm"),
    ("枕头", "head on arm"),
    ("伏蛙腿", "frog legs"),
    ("蛙腿", "frog legs"),
    ("单腿朝天", "one leg straight up"),
    ("单腿曲起", "one leg bent"),
    ("单腿弯曲", "one leg bent"),
    ("单腿侧屈", "one leg bent to side"),
    ("双膝落于头侧", "knees beside head"),
    ("双腿伸向头前", "legs over head"),
    ("上体抬起", "upper body raised"),
    ("上体后仰", "upper body leaning back"),
    ("上体", "upper body"),
    ("邀约", "inviting"),
    ("床上", "on bed"),
    ("侧向支撑", "propped to the side"),
    ("斜倚", "leaning"),
    ("斜向", "diagonally"),
    ("向左倾", "leaning left"),
    ("向右倾", "leaning right"),
    ("三角坐", "sitting with legs folded"),
    ("单腿", "one leg"),
    ("双腿", "both legs"),
    ("手腕", "wrist"),
    ("肩上", "on shoulder"),
    ("至肩高", "to shoulder height"),
    ("至胸", "to chest"),
    ("内收", "tucked"),
    ("后举", "raised behind"),
    ("向后仰", "leaning back"),
    ("向前顶胯", "hip thrust forward"),
    ("挺身后仰", "arched back"),
    ("单腿立起", "one leg up"),
    ("立起", "raised"),
]

STOP = ("", "・", "（", "）", "(", ")", "的", "双手", "单手", "双", "单")


def pose_name(p):
    """姿势条目的名字：优先 nm/name，旧索引缺字段时退回 n（stem），不杜撰姿势语义。"""
    return str(p.get("nm") or p.get("name") or p.get("n") or "").strip()


def pose_cls(p):
    """姿势条目的类别：优先 cls，兼容旧索引的 c。"""
    return str(p.get("cls") or p.get("c") or "").strip()


def compose(nm, cls):
    tags = []
    seen = set()

    def add(t):
        for piece in str(t).split(","):
            p = piece.strip()
            if p and p not in seen:
                seen.add(p)
                tags.append(p)

    base = BASE.get(cls, "solo")
    add(base)
    # 长词优先匹配
    hits = []
    for zh, en in LEXICON:
        idx = nm.find(zh)
        if idx >= 0:
            hits.append((idx, -len(zh), en))
    hits.sort()
    for _i, _l, en in hits:
        add(en)
    return ", ".join(tags)


def build():
    with open(INDEX, encoding="utf-8") as f:
        data = json.load(f)
    poses = [it for it in data.get("items", []) if str(it.get("k", "")).startswith("pose")]
    table = {}
    for p in poses:
        nm = pose_name(p)
        if not nm:
            continue
        cls = pose_cls(p)
        if nm not in table:
            table[nm] = {"cls": cls, "tags": compose(nm, cls)}
    if poses and not table:
        raise SystemExit("pose_tags: 索引里 %d 个姿势条目都缺 nm/n，拒绝写出空标签表" % len(poses))
    out = {
        "generated": "2026-12-01",
        "source": "refs/wardrobe_index.json",
        "count": len(table),
        "angles": ANGLES,
        "poses": table,
    }
    with open(OUT, "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False, indent=1)
    print("写出 %s，%d 个姿势名" % (os.path.relpath(OUT, ROOT), len(table)))


def load():
    with open(OUT, encoding="utf-8") as f:
        return json.load(f)


def lookup(term, cls=None, angle=None, as_json=False):
    table = load()["poses"]
    hits = []
    for nm, item in table.items():
        if term and term.lower() not in nm.lower() and term.lower() not in (item.get("cls") or "").lower():
            continue
        if cls and cls not in item.get("cls", ""):
            continue
        tags = item["tags"]
        if angle and angle in ANGLES:
            tags = tags + ", " + ANGLES[angle]
        hits.append({"nm": nm, "cls": item.get("cls", ""), "tags": tags})
    if as_json:
        print(json.dumps(hits, ensure_ascii=False, indent=1))
        return
    if not hits:
        print("没找到匹配 '%s'" % term)
        return
    for h in hits[:40]:
        print("%s  [%s]\n    %s" % (h["nm"], h["cls"], h["tags"]))


def main():
    try:
        sys.stdout.reconfigure(encoding="utf-8")
    except Exception:
        pass
    ap = argparse.ArgumentParser(description="姿势中文名 → danbooru tag")
    sub = ap.add_subparsers(dest="cmd")
    sub.add_parser("build")
    p = sub.add_parser("lookup")
    p.add_argument("term", nargs="?", default="")
    p.add_argument("--cls", default=None)
    p.add_argument("--angle", default=None, choices=list(ANGLES))
    p.add_argument("--json", action="store_true")
    args = ap.parse_args()
    if args.cmd == "build":
        build()
    elif args.cmd == "lookup":
        lookup(args.term, args.cls, args.angle, args.json)
    else:
        ap.print_help()


if __name__ == "__main__":
    main()
