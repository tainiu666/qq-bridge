"""Two-person SDXL conditioning. The full-canvas prompt owns head count and scene."""
import json
import math


def parse_spatial(raw):
    if raw is None:
        return None
    try:
        spec = json.loads(raw)
    except (ValueError, TypeError):
        raise SystemExit("--spatial 需要 JSON 对象")
    texts = ("left", "right", "center", "left_identity", "right_identity", "shared_style")
    if not isinstance(spec, dict) or set(spec) - set(texts) - {"split", "strength", "pose", "region_end"}:
        raise SystemExit("--spatial 出现未知区域参数")
    for key in texts:
        if key not in ("left", "right") and key not in spec:
            continue
        text = spec.get(key)
        if not isinstance(text, str) or not 0 < len(text.strip()) <= 300:
            raise SystemExit("--spatial %s 需要 1 至 300 字局部描述" % key)
        spec[key] = text.strip()
    for key, default, low, high in (("split", .5, .3, .7), ("strength", 1.2, .1, 2.0),
                                    ("region_end", 1., .4, 1.)):
        value = spec.setdefault(key, default)
        if type(value) not in (int, float) or not math.isfinite(value) or not low <= value <= high:
            raise SystemExit("--spatial %s 必须在 %s 到 %s 之间" % (key, low, high))
    if "pose" in spec and (spec["pose"] != "handoff_box" or spec["split"] != .5):
        raise SystemExit("内置姿势只支持 handoff_box，交接在正中，split 固定为 0.5")
    return spec


def styled_text(spec, key, text):
    # Identity stays on its own side. Style is shared by the whole scene and all masks.
    fragments = [spec.get("shared_style"), spec.get(key + "_identity"), text]
    return ", ".join(part for part in fragments if part)


def condition_regions(g, clip, positive, width, height, spec):
    # Masks stay full-frame, including at hires. Cropped latents break alignment with
    # full-frame ControlNet hints. Retain global conditioning underneath the soft edges.
    blank = g.add("SolidMask", value=0.0, width=width, height=height)
    mid = round(width * spec["split"])
    fade = max(8, round(width * .09))
    areas = [("left", 0, 0, mid, height, (0, 0, fade, 0)),
             ("right", mid, 0, width-mid, height, (fade, 0, 0, 0))]
    if spec.get("center"):
        half = round(width * .19)
        areas.append(("center", mid-half, round(height*.39), half*2, round(height*.32), (fade,)*4))
    for key, x, y, w, h, edges in areas:
        region = g.add("SolidMask", value=1.0, width=w, height=h)
        mask = g.add("FeatherMask", mask=g.out(region), left=edges[0], top=edges[1],
                     right=edges[2], bottom=edges[3])
        placed = g.add("MaskComposite", destination=g.out(blank), source=g.out(mask), x=x, y=y, operation="add")
        encoded = g.add("CLIPTextEncode", clip=clip, text=styled_text(spec, key, spec[key]))
        local = g.add("ConditioningSetMask", conditioning=g.out(encoded), mask=g.out(placed),
                      strength=spec["strength"], set_cond_area="default")
        if spec.get("region_end", 1.) < 1.:
            local = g.add("ConditioningSetTimestepRange", conditioning=g.out(local), start=0., end=spec["region_end"])
        positive = g.out(g.add("ConditioningCombine", conditioning_1=positive, conditioning_2=g.out(local)))
    return positive


def handoff_guide(width, height):
    """Original profile outlines at a common scale. Both wrists lead to the same box."""
    from PIL import Image, ImageDraw
    scale = min(width/896, height/1216)
    canvas = Image.new("L", (width*2, height*2), 255)
    pen = ImageDraw.Draw(canvas)

    def stroke(points, mirror=False, offset=0):
        line = []
        for x, y in points:
            px = width/2 + (448-x if mirror else x-448)*scale
            py = height*.55 + (y-669 + offset)*scale
            line.extend([round(2*px), round(2*py)])
        pen.line(line, fill=0, width=max(3, round(6*scale)), joint="curve")

    for right in (False, True):
        dy = -60 if right else 0
        # Feature-free head, neck and shoulder. Only the top of the pose is offset.
        stroke([(112,416),(98,345),(102,294),(118,251),(150,223),(194,213),
                (231,219),(264,235),(283,259),(295,292),(294,331),(307,355),
                (294,360),(290,385),(277,405),(263,410),(216,397)], right, dy)
        stroke([(243,407),(239,445),(271,468),(284,509),(286,558),(270,641)], right, dy)
        stroke([(146,394),(135,431),(76,459),(47,492),(32,550),(31,648),
                (42,740),(49,810),(35,924),(13,1110),(0,1290)], right, dy)
        stroke([(268,815),(263,874),(275,1015),(291,1250),(299,1480)], right)
        # Bent forearms approach the object from opposite sides, palms up.
        stroke([(139,492+dy),(112,525+dy),(121,607+dy),(142,718),(160,765),
                (199,786),(268,775),(353,757),(338,690),(246,683),(229,603+dy),
                (215,528+dy),(195,500+dy)], right)
        stroke([(344,700),(372,697),(400,681),(407,685),(396,703),
                (432,707),(439,715),(423,732),(391,744),(351,746)], right)
        stroke([(337,685),(337,600),(448,600)], right)
        stroke([(337,627),(448,627)], right)
        stroke([(337,685),(342,698),(369,698)], right)
        stroke([(401,701),(448,701)], right)
        stroke([(437,601),(437,700)], right)
        stroke([(446,599),(404,578),(396,561),(410,554),(431,565),(448,591)], right)
    return canvas.resize((width, height), Image.Resampling.LANCZOS).convert("RGB")
