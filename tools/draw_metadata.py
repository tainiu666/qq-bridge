"""Read positive conditioning from generated PNGs for both quality checks."""
import json
import os
import tempfile


def stamp_png(path, extra, *, preserve_meta=True):
    """Atomically add text chunks while keeping ComfyUI blocks and color/profile metadata."""
    from PIL import Image, PngImagePlugin
    if not str(path).lower().endswith('.png'):
        return False
    old = {}
    icc = exif = dpi = None
    with Image.open(path) as im:
        im.load()
        image = im.copy()
        old = dict(getattr(im, 'text', None) or {})
        if preserve_meta:
            icc = im.info.get('icc_profile')
            exif = im.info.get('exif')
            dpi = im.info.get('dpi')
    info = PngImagePlugin.PngInfo()
    for k, v in old.items():
        info.add_text(str(k), str(v))
    for k, v in (extra or {}).items():
        if v is None:
            continue
        info.add_text(str(k), str(v))
    folder = os.path.dirname(os.path.abspath(path)) or '.'
    fd, tmp = tempfile.mkstemp(prefix='.meta-', suffix='.png', dir=folder)
    os.close(fd)
    try:
        kwargs = {'format': 'PNG', 'pnginfo': info, 'compress_level': 2}
        if icc:
            kwargs['icc_profile'] = icc
        if exif:
            kwargs['exif'] = exif
        if dpi:
            kwargs['dpi'] = dpi
        image.save(tmp, **kwargs)
        os.replace(tmp, path)
    finally:
        try:
            if os.path.exists(tmp):
                os.remove(tmp)
        except OSError:
            pass
    return True


def _node_text(graph, nid, depth=0):
    if depth > 12:
        return ""
    node = graph.get(str(nid)) or graph.get(nid)
    if not isinstance(node, dict):
        return ""
    inp = node.get("inputs") or {}
    # ConditioningCombine and ControlNet have multiple links. Never read a negative
    # encoder, even if its node is listed first or shares a conditioning wrapper.
    links = {"ConditioningCombine": ("conditioning_1", "conditioning_2"),
             "ConditioningSetMask": ("conditioning",), "ConditioningSetArea": ("conditioning",),
             "ConditioningSetTimestepRange": ("conditioning",),
             "ControlNetApplyAdvanced": ("positive",), "ControlNetApply": ("conditioning",)}
    keys = links.get(node.get("class_type"))
    if keys:
        parts = []
        for key in keys:
            link = inp.get(key)
            if isinstance(link, list) and link:
                parts.append(_node_text(graph, link[0], depth + 1))
        return "\n".join(filter(None, parts))
    t = inp.get("text")
    if isinstance(t, str):
        return t
    if isinstance(t, list) and t:
        return _node_text(graph, t[0], depth + 1)
    for k in ("prompt", "value", "string"):
        v = inp.get(k)
        if isinstance(v, str):
            return v
    return ""


def png_positive_text(path, *, scene_only=False):
    """挖出真正的正向提示词。顺着采样器的 positive 连线找，负面词不会被带进来。
    千问用的是 TextEncodeQwenImage21，不是 CLIPTextEncode，靠类名白名单会漏。"""
    try:
        from PIL import Image as _I
        with _I.open(path) as im:
            raw = (getattr(im, "text", None) or {}).get("prompt") or ""
            parent = im.text.get("dsh_parent_positive", "") if im.text.get("dsh_hand_patch") else ""
        # A repair describes a crop. Its local subject count must not override the scene.
        if scene_only and parent.strip():
            return parent.lower()
        if not raw:
            return ""
        graph = json.loads(raw)
        if not isinstance(graph, dict):
            return ""
        for node in graph.values():
            if not isinstance(node, dict):
                continue
            inp = node.get("inputs") or {}
            pos = inp.get("positive")
            if isinstance(pos, list) and pos:
                txt = _node_text(graph, pos[0])
                if txt.strip():
                    return "\n".join(filter(None, (parent, txt))).lower()
                return ""
        parts = []
        for node in graph.values():
            if isinstance(node, dict) and "TextEncode" in str(node.get("class_type") or ""):
                t = (node.get("inputs") or {}).get("text")
                if isinstance(t, str) and t.strip():
                    parts.append(t)
        return "\n".join(parts).lower()
    except Exception:
        return ""
