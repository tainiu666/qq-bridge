#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""同工作流显存驻留判定（只读，不申请或释放显存，不改模型、不改图）。

reuse_plan(server, graph, *, timeout=1.2) -> dict:
  fingerprint   checkpoint / LoRA 标识的稳定摘要；相同指纹即同一工作流，可连续排布。
  free_mb       首张非 CPU 显卡的可用显存 MB，未知为 None。
  allow_overlap 仅当存在总显存 >= 6GB 的非 CPU 显卡时为 True：允许纯 CPU 审片与
                GPU 采样重叠；空闲显存再低也不阻断（8GB 卡加载模型后仍可重叠纯 CPU 审片）。
  reason        ok-gpu-overlap / low-vram-serial / cpu-device-serial /
                unknown-vram-serial / stats-unavailable-serial。
server 可为 URL 字符串，也可注入 mock：统计 dict、callable(timeout)、或带
get_json(path, timeout) 的对象。显存或设备未知时一律保守串行。
"""
import hashlib
import json
import math
import os
import urllib.request

MIN_GPU_TOTAL_MB = 6 * 1024.0
_MB = 1024.0 * 1024.0


def _finite(value):
    if isinstance(value, bool) or value is None:
        return None
    try:
        num = float(value)
    except (TypeError, ValueError):
        return None
    return num if math.isfinite(num) else None


def _fetch_json(url, timeout):
    req = urllib.request.Request(url, headers={'Accept': 'application/json'}, method='GET')
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    with opener.open(req, timeout=timeout) as resp:
        raw = resp.read(1024 * 1024)
    return json.loads(raw.decode('utf-8', errors='replace'))


def _system_stats(server, timeout):
    if isinstance(server, dict):
        return server
    if hasattr(server, 'get_json'):
        return server.get_json('/system_stats', timeout)
    if callable(server):
        return server(timeout)
    base = str(server or os.environ.get('COMFY_URL') or 'http://127.0.0.1:8188').strip()
    if base and not base.lower().startswith(('http://', 'https://')):
        base = 'http://' + base
    return _fetch_json(base.rstrip('/') + '/system_stats', timeout)


def _norm_name(value):
    return str(value).replace('\\', '/').strip().casefold()


def _identifiers(graph):
    items = set()
    if not isinstance(graph, dict):
        return []
    for node in graph.values():
        if not isinstance(node, dict):
            continue
        kind = str(node.get('class_type') or '').casefold()
        inputs = node.get('inputs') if isinstance(node.get('inputs'), dict) else {}
        if 'checkpoint' in kind or 'ckpt' in kind:
            for key in ('ckpt_name', 'checkpoint_name', 'checkpoint'):
                if inputs.get(key) is not None:
                    items.add(('ckpt', _norm_name(inputs[key])))
                    break
        if 'lora' in kind:
            name = inputs.get('lora_name', inputs.get('name'))
            if name is not None:
                weight = _finite(inputs.get('strength_model', inputs.get('strength')))
                items.add(('lora', _norm_name(name), None if weight is None else round(weight, 4)))
    return sorted(items, key=lambda it: (it[0], it[1], -float('inf') if len(it) < 3 or it[2] is None else it[2]))


def _fingerprint(items):
    raw = json.dumps(items, ensure_ascii=False, separators=(',', ':'), sort_keys=True)
    return hashlib.sha256(raw.encode('utf-8')).hexdigest()[:16]


def _device_profile(stats):
    """返回 (kind, total_mb, free_mb)；kind 为 gpu / cpu / unknown。"""
    devices = stats.get('devices') if isinstance(stats, dict) else None
    if not isinstance(devices, list):
        devices = []
    best = None
    saw_cpu = False
    for dev in devices:
        if not isinstance(dev, dict):
            continue
        if str(dev.get('type') or '').strip().casefold() == 'cpu':
            saw_cpu = True
            continue
        total = _finite(dev.get('vram_total'))
        free = _finite(dev.get('vram_free'))
        if free is None:
            free = _finite(dev.get('torch_vram_free'))
        if (total is None or total < 0) and (free is None or free < 0):
            continue
        total = None if total is None or total < 0 else total
        if best is None or (total or 0) > (best[0] or 0):
            best = (total, free)
    if best is None:
        return ('cpu' if saw_cpu else 'unknown', None, None)
    total, free = best
    total_mb = None if total is None else round(total / _MB, 1)
    free_mb = None if free is None or free < 0 else round(free / _MB, 1)
    return ('gpu', total_mb, free_mb)


def reuse_plan(server, graph, *, timeout=1.2):
    """只读查询 /system_stats，给出同工作流连续排布与 CPU/GPU 重叠许可。"""
    try:
        timeout = float(timeout)
    except (TypeError, ValueError):
        timeout = 1.2
    if not (timeout > 0) or math.isinf(timeout):
        timeout = 1.2
    fingerprint = _fingerprint(_identifiers(graph))
    try:
        stats = _system_stats(server, timeout)
    except Exception:
        return {'fingerprint': fingerprint, 'free_mb': None, 'allow_overlap': False,
                'reason': 'stats-unavailable-serial'}
    kind, total_mb, free_mb = _device_profile(stats)
    if kind == 'cpu':
        reason = 'cpu-device-serial'
    elif kind != 'gpu' or total_mb is None:
        reason = 'unknown-vram-serial'
    elif total_mb < MIN_GPU_TOTAL_MB:
        reason = 'low-vram-serial'
    else:
        reason = 'ok-gpu-overlap'
    return {'fingerprint': fingerprint, 'free_mb': free_mb,
            'allow_overlap': reason == 'ok-gpu-overlap', 'reason': reason}
