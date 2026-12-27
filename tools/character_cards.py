#!/usr/bin/env python
"""LoRA 角色卡：查看、校验、覆盖率检查。

数据源：tools/lora_cards.json（版本化基础卡）+ state/lora-card-overrides.json（控制台编辑覆盖层）。
用法：python tools/character_cards.py list|show <词>|validate|audit [--json] [--strict]
"""
import argparse
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
if HERE not in sys.path:
    sys.path.insert(0, HERE)
import draw_character as dc


def _read(path, default):
    try:
        with open(path, "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return default


def _cn_map():
    raw = _read(os.path.join(ROOT, "state", "lora-cn.json"), {})
    return {str(k).lower(): str(v) for k, v in (raw.items() if isinstance(raw, dict) else [])}


def _label(key, cn):
    return cn.get(key.lower()) or key


def _role_files(cn):
    return {k: v for k, v in cn.items() if v.startswith("角色")}


def cmd_list(args):
    cn = _cn_map()
    rows = []
    for key, info in dc.all_cards().items():
        rows.append({"file": key, "label": _label(key, cn), "identity": info["identity"],
                     "outfit": info["outfit"], "notes": info["notes"], "issues": info["issues"]})
    if args.json:
        print(json.dumps(rows, ensure_ascii=False, indent=1))
        return 0
    for r in rows:
        flag = ("  ⚠ " + "；".join(r["issues"])) if r["issues"] else ""
        print("%-32s %-26s 外观 %d · 服装 %d%s" % (r["file"][:32], r["label"][:26], len(r["identity"]), len(r["outfit"]), flag))
    print("共 %d 张角色卡；list --json 可看完整词表。" % len(rows))
    return 0


def _match_cards(query, cn):
    q = query.strip().casefold()
    hits = []
    for key, info in dc.all_cards().items():
        hay = " ".join([key, _label(key, cn), info.get("notes", ""), *info.get("identity", []), *info.get("outfit", [])]).casefold()
        if q in hay:
            hits.append((key, info))
    return hits


def cmd_show(args):
    cn = _cn_map()
    hits = _match_cards(args.query, cn)
    if not hits:
        print("未找到角色卡：" + args.query, file=sys.stderr)
        return 2
    if args.json:
        print(json.dumps({key: info for key, info in hits}, ensure_ascii=False, indent=1))
        return 0
    for key, info in hits:
        print("### " + key + " — " + _label(key, cn))
        print("identity: " + ", ".join(info["identity"]))
        if info["outfit"]:
            print("outfit:   " + ", ".join(info["outfit"]))
        if info.get("aliases"):
            print("aliases:  " + ", ".join(info["aliases"]))
        if info.get("triggers"):
            print("triggers: " + ", ".join(info["triggers"]))
        if info.get("recommended_weight") is not None:
            print("weight:   %s%s" % (info["recommended_weight"],
                                      (" range=" + str(info["weight_range"])) if info.get("weight_range") else ""))
        if info.get("outfit_trigger"):
            print("outfit_trigger: " + info["outfit_trigger"])
        for variant in info.get("variants") or []:
            print("variant:  %s -> %s%s" % (variant.get("name", ""), variant.get("trigger", ""),
                                             ("（" + variant["notes"] + "）") if variant.get("notes") else ""))
        if info.get("avoid"):
            print("avoid:    " + ", ".join(info["avoid"]))
        if info["notes"]:
            print("notes:    " + info["notes"])
        if info["issues"]:
            print("issues:   " + "；".join(info["issues"]))
    return 0


def cmd_validate(args):
    cards = dc.all_cards()
    bad = {key: info["issues"] for key, info in cards.items() if info["issues"]}
    if args.json:
        print(json.dumps({"count": len(cards), "issues": bad}, ensure_ascii=False, indent=1))
    else:
        for key, issues in bad.items():
            print("⚠ %s：%s" % (key, "；".join(issues)))
        print("校验 %d 张角色卡，%d 张有问题。" % (len(cards), len(bad)))
    return 1 if bad else 0


def cmd_audit(args):
    cn = _cn_map()
    cards = dc.all_cards()
    roles = _role_files(cn)
    missing = sorted(k for k in roles if k not in cards or not cards[k]["hasCard"])
    bad = {key: info["issues"] for key, info in cards.items() if info["issues"]}
    extra = sorted(k for k in cards if k not in roles)
    if args.json:
        print(json.dumps({"roles": len(roles), "cards": len(cards), "missing": missing,
                          "issues": bad, "outsideRoleCategory": extra}, ensure_ascii=False, indent=1))
    else:
        print("角色类 LoRA %d 条，已建卡 %d 张，缺卡 %d 条，卡片告警 %d 张。" % (
            len(roles), len([k for k in roles if k in cards and cards[k]["hasCard"]]), len(missing), len(bad)))
        for key in missing:
            print("  · 缺卡：%s（%s）" % (key, roles.get(key, "")))
        for key, issues in bad.items():
            print("  ⚠ %s：%s" % (key, "；".join(issues)))
        if extra:
            print("  · 卡片不在 lora-cn.json 的「角色·」分类下：%s" % "、".join(extra))
    if args.strict and (bad or missing):
        return 1
    return 0


def main():
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    ap = argparse.ArgumentParser(description="LoRA 角色卡（tools/lora_cards.json + state/lora-card-overrides.json）")
    sub = ap.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("list", help="列出所有角色卡")
    p.add_argument("--json", action="store_true")
    p.set_defaults(fn=cmd_list)
    p = sub.add_parser("show", help="按文件名/中文名/词条搜索角色卡")
    p.add_argument("query")
    p.add_argument("--json", action="store_true")
    p.set_defaults(fn=cmd_show)
    p = sub.add_parser("validate", help="结构校验：缺发色/缺瞳色/重复词等")
    p.add_argument("--json", action="store_true")
    p.set_defaults(fn=cmd_validate)
    p = sub.add_parser("audit", help="角色 LoRA 覆盖率 + 卡片告警")
    p.add_argument("--json", action="store_true")
    p.add_argument("--strict", action="store_true", help="有缺卡或告警时退出码 1")
    p.set_defaults(fn=cmd_audit)
    args = ap.parse_args()
    return args.fn(args)


if __name__ == "__main__":
    raise SystemExit(main())
