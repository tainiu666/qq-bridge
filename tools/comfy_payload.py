# -*- coding: utf-8 -*-
"""ComfyUI 提交前的纯构建与校验：不碰文件、网络、租约和全局状态。

从 comfy_flow.py 拆出，comfy_flow 原接口继续可导入：
  prompt_payload / check_style_tag / _parse_hires
合法图、extra_data 元数据与现有默认值保持不变；
非有限数值（NaN/Infinity）、损坏节点图、悬空引用在提交前拒绝。
"""
import json
import math

HIRES_DEFAULTS = (1.5, 0.45, 12)


class PayloadError(ValueError):
    """提交前校验失败。"""


def _fail(path, why):
    raise PayloadError("%s（%s）" % (why, path))


def _check_value(value, path):
    """只允许可无损 JSON 化的值，且浮点必须有限。"""
    if value is None or isinstance(value, bool) or isinstance(value, str):
        return value
    if isinstance(value, int):
        return value
    if isinstance(value, float):
        if not math.isfinite(value):
            _fail(path, "参数不是有限数值：%r" % (value,))
        return value
    if isinstance(value, (list, tuple)):
        for i, item in enumerate(value):
            _check_value(item, "%s[%d]" % (path, i))
        return value
    if isinstance(value, dict):
        for key, item in value.items():
            if not isinstance(key, str) or not key:
                _fail(path, "键必须是非空字符串：%r" % (key,))
            _check_value(item, "%s.%s" % (path, key))
        return value
    _fail(path, "不支持的值类型 %s" % type(value).__name__)


def _check_input(value, path, nodes):
    """节点输入：额外校验 [节点ID, 槽位] 链接指向存在的节点。"""
    if isinstance(value, (list, tuple)):
        if (len(value) == 2 and isinstance(value[0], str)
                and isinstance(value[1], int) and not isinstance(value[1], bool)):
            target, slot = value
            if target not in nodes:
                _fail(path, "引用了不存在的节点 %s" % target)
            if slot < 0:
                _fail(path, "引用槽位不能为负：%d" % slot)
            return value
        for i, item in enumerate(value):
            _check_input(item, "%s[%d]" % (path, i), nodes)
        return value
    if isinstance(value, dict):
        for key, item in value.items():
            if not isinstance(key, str) or not key:
                _fail(path, "键必须是非空字符串：%r" % (key,))
            _check_input(item, "%s.%s" % (path, key), nodes)
        return value
    _check_value(value, path)
    return value


def validate_workflow(graph):
    """校验 api-format 节点图：{节点ID: {class_type, inputs, ...}}。"""
    if not isinstance(graph, dict) or not graph:
        raise PayloadError("节点图得是非空字典 {节点ID: {class_type, inputs}}")
    for nid, node in graph.items():
        if not isinstance(nid, str) or not nid:
            raise PayloadError("节点ID必须是非空字符串：%r" % (nid,))
        if not isinstance(node, dict):
            raise PayloadError("节点 %s 必须是字典" % nid)
        class_type = node.get("class_type")
        if not isinstance(class_type, str) or not class_type.strip():
            raise PayloadError("节点 %s 缺少有效的 class_type" % nid)
        inputs = node.get("inputs")
        if not isinstance(inputs, dict):
            raise PayloadError("节点 %s 的 inputs 必须是字典" % nid)
        for name, value in inputs.items():
            if not isinstance(name, str) or not name:
                raise PayloadError("节点 %s 的输入名必须是非空字符串：%r" % (nid, name))
            _check_input(value, "prompt.%s.inputs.%s" % (nid, name), graph)
        for key, value in node.items():
            if key in ("class_type", "inputs"):
                continue
            if not isinstance(key, str) or not key:
                raise PayloadError("节点 %s 的字段名必须是非空字符串：%r" % (nid, key))
            _check_value(value, "prompt.%s.%s" % (nid, key))
    return graph


def validate_payload(payload):
    """校验完整提交载荷，并确认可被严格 JSON 序列化（不允许 NaN）。"""
    if not isinstance(payload, dict):
        raise PayloadError("提交载荷必须是字典")
    if "prompt" not in payload:
        raise PayloadError("提交载荷缺少 prompt")
    validate_workflow(payload["prompt"])
    client = payload.get("client_id")
    if not isinstance(client, str) or not client.strip():
        raise PayloadError("client_id 必须是非空字符串")
    for key, value in payload.items():
        if key in ("prompt", "client_id"):
            continue
        if not isinstance(key, str) or not key:
            raise PayloadError("载荷字段名必须是非空字符串：%r" % (key,))
        _check_value(value, key)
    try:
        json.dumps(payload, ensure_ascii=False, allow_nan=False)
    except (TypeError, ValueError) as e:
        raise PayloadError("提交载荷无法严格 JSON 序列化：%s" % e)
    return payload


def check_style_tag(tag, style):
    # SaveImage 缓存依赖输入。在标签中区分风格再写 PNG 元数据，固定 seed 复跑也能重存。
    return "%s_%s" % (tag, style) if style and style != "standard" else tag


def _hires_ok(scale, den, steps):
    try:
        return (math.isfinite(float(scale)) and float(scale) > 0
                and math.isfinite(float(den)) and 0 <= float(den) <= 1
                and math.isfinite(float(steps)) and float(steps) >= 1)
    except (TypeError, ValueError):
        return False


def parse_hires(text, defaults=HIRES_DEFAULTS):
    if text is True or text == "" or text is None:
        if not (isinstance(defaults, (tuple, list)) and len(defaults) == 3
                and _hires_ok(*defaults)):
            raise SystemExit("--hires 的缩放和步数必须大于 0，denoise 必须在 0 到 1 之间")
        return defaults
    parts = str(text).split(":")
    if len(parts) > 3:
        raise SystemExit("--hires 要写成 缩放:denoise:步数，例如 1.5:0.4:18")
    parts += [""] * (3 - len(parts))
    try:
        scale, den, steps = (cast(part) if part else default
                             for cast, part, default in zip((float, float, int), parts, defaults))
    except (TypeError, ValueError):
        raise SystemExit("--hires 要写成 缩放:denoise:步数，例如 1.5:0.4:18")
    if not _hires_ok(scale, den, steps):
        raise SystemExit("--hires 的缩放和步数必须大于 0，denoise 必须在 0 到 1 之间")
    return scale, den, steps


_parse_hires = parse_hires


def prompt_payload(graph, client, check_style=None):
    """构建 /prompt 提交载荷；非法图、非有限参数或坏元数据在此拒绝。"""
    validate_workflow(graph)
    if not isinstance(client, str) or not client.strip():
        raise PayloadError("client_id 必须是非空字符串")
    if check_style is not None and not isinstance(check_style, str):
        raise PayloadError("check_style 必须是字符串或 None")
    payload = {"prompt": graph, "client_id": client}
    if check_style and check_style != "standard":
        payload["extra_data"] = {"extra_pnginfo": {"qq_check_style": check_style}}
    return validate_payload(payload)
