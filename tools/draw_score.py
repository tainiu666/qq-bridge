# -*- coding: utf-8 -*-
"""出图质量评分的轻量入口。

对外提供三样东西：
  fish_score(path, style=None)  与 comfy_flow.fish_score 返回值完全一致：
                                (float_score, result_dict) 或 None；
                                优先复用常驻 QA worker，失败回退旧的 fish_check.py 命令；
                                按文件内容 + style + 缓存版本做有界 LRU 缓存。
  draft_budget(...)             按剩余时间和可用显存决定本轮出图张数（1..requested）。
  free_vram_mb(server)          短超时、只读 GET ComfyUI /system_stats 取可用显存（MB）。

本文件只用标准库，真正的像素评分仍由 fish_check.py / 常驻 worker 完成。
"""
import collections
from concurrent.futures import Future
import copy
import hashlib
import http.client
import json
import math
import os
import subprocess
import sys
import threading
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
TOOLS = os.path.dirname(os.path.abspath(__file__))
PY = os.environ.get('DSH_PYTHON') or sys.executable

# 评分算法/结果结构有大改时手动加一，旧缓存自动失效。
CACHE_VERSION = 1
CACHE_LIMIT = 64
WORKER_TIMEOUT_S = 180.0
VRAM_TIMEOUT_S = 1.5

# 数量预算参数：每张草稿预留 1024MB，另留 1024MB 给模型与系统；时间留 10% 余量。
VRAM_RESERVE_MB = 1024.0
VRAM_PER_DRAFT_MB = 1024.0
DRAFT_TIME_SAFETY = 1.1

_CACHE = collections.OrderedDict()
_CACHE_LOCK = threading.Lock()


def _as_score_tuple(item):
    """把单图结果字典归一成 (float, dict)，不合格返回 None。"""
    if not isinstance(item, dict):
        return None
    if item.get('error') is not None:
        return None
    if 'score' not in item:
        return None
    try:
        score = float(item['score'])
    except (TypeError, ValueError, OverflowError):
        return None
    if not math.isfinite(score):
        return None
    return score, item


def _file_sha256(path):
    """流式计算文件内容哈希；读不到返回 None（不缓存）。"""
    h = hashlib.sha256()
    try:
        with open(path, 'rb') as f:
            for chunk in iter(lambda: f.read(1024 * 1024), b''):
                h.update(chunk)
        return h.hexdigest()
    except Exception:
        return None


def _style_key(style):
    if style is None:
        return ''
    if style == '':
        return ''
    return str(style)


def _cache_version():
    extra = os.environ.get('QQB_DRAW_SCORE_CACHE_VERSION') or ''
    return '%s|%s' % (CACHE_VERSION, extra)


def _cache_limit():
    try:
        return int(CACHE_LIMIT)
    except (TypeError, ValueError, OverflowError):
        return 64


def clear_cache():
    """清空内存缓存（测试/运维用）。"""
    with _CACHE_LOCK:
        _CACHE.clear()


def cache_size():
    with _CACHE_LOCK:
        return len(_CACHE)


def _cache_get(key):
    with _CACHE_LOCK:
        item = _CACHE.get(key)
        if item is None:
            return None
        _CACHE.move_to_end(key)
        return copy.deepcopy(item)


def _cache_put(key, score, result):
    limit = _cache_limit()
    if limit <= 0:
        return
    with _CACHE_LOCK:
        if key in _CACHE:
            del _CACHE[key]
        _CACHE[key] = (float(score), copy.deepcopy(result))
        while len(_CACHE) > limit:
            _CACHE.popitem(last=False)


def _worker_state_file():
    return os.environ.get('QQB_QA_WORKER_FILE') or os.path.join(ROOT, 'state', 'qa-worker.json')


def _read_worker_state():
    try:
        with open(_worker_state_file(), encoding='utf-8') as f:
            data = json.load(f)
    except Exception:
        return None
    if not isinstance(data, dict):
        return None
    port = data.get('port')
    token = data.get('token')
    if isinstance(port, bool) or not isinstance(port, int) or not (0 < port < 65536):
        return None
    if not token:
        return None
    return data


def _worker_enabled():
    return os.environ.get('QQB_QA_WORKER') != '0'


def _worker_fish_score(path, style=None):
    """优先走常驻 QA worker 的 /fish；不可用/报错返回 None 由调用方回退。"""
    if not _worker_enabled():
        return None
    state = _read_worker_state()
    if not state:
        return None
    conn = None
    try:
        timeout = float(WORKER_TIMEOUT_S)
        conn = http.client.HTTPConnection('127.0.0.1', int(state['port']), timeout=timeout)
        payload = {
            'image': os.path.abspath(path),
            'style': style or None,
            'ignoreSize': False,
            'profile': 'auto',
        }
        body = json.dumps(payload, ensure_ascii=False).encode('utf-8')
        headers = {'Content-Type': 'application/json', 'X-QA-Token': str(state['token'])}
        conn.request('POST', '/fish', body, headers)
        resp = conn.getresponse()
        raw = resp.read()
        if resp.status != 200:
            return None
        data = json.loads(raw.decode('utf-8'))
        return _as_score_tuple(data)
    except Exception:
        return None
    finally:
        if conn is not None:
            try:
                conn.close()
            except Exception:
                pass


def _legacy_fish_score(path, style=None):
    """与 comfy_flow.fish_score 旧实现完全相同的子进程路径。"""
    script = os.path.join(TOOLS, 'fish_check.py')
    if not os.path.exists(script):
        return None
    try:
        args = [PY, script, '--json']
        if style:
            args += ['--style', str(style)]
        p = subprocess.run(args + ['--', path], creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0), capture_output=True, text=True,
                           encoding='utf-8', errors='replace', timeout=120)
        arr = json.loads((p.stdout or '[]').strip() or '[]')
        if isinstance(arr, list) and arr:
            return _as_score_tuple(arr[0])
    except Exception:
        return None
    return None


_INFLIGHT = {}


def _single_flight(key, compute):
    with _CACHE_LOCK:
        leader = key not in _INFLIGHT
        flight = _INFLIGHT.setdefault(key, Future())
    if not leader:
        return copy.deepcopy(flight.result())
    try:
        pair = compute()
        flight.set_result(copy.deepcopy(pair))
        return pair
    except BaseException as exc:
        flight.set_exception(exc)
        raise
    finally:
        with _CACHE_LOCK:
            _INFLIGHT.pop(key, None)


def fish_score(path, style=None):
    """保留成功缓存与 worker→legacy 降级；同图并发只计算一次。"""
    digest = _file_sha256(path)
    sk, ver = _style_key(style), _cache_version()
    key = (digest, sk, ver) if digest else None
    if key is not None:
        cached = _cache_get(key)
        if cached is not None:
            score, result = cached
            if isinstance(result, dict) and 'file' in result:
                result['file'] = os.path.basename(str(path))
            return float(score), result

    def compute():
        if key is not None:
            hit = _cache_get(key)
            if hit is not None:
                return hit
        pair = _worker_fish_score(path, style)
        if pair is None:
            pair = _legacy_fish_score(path, style)
        if pair is not None and key is not None:
            _cache_put(key, pair[0], pair[1])
        return pair

    pair = _single_flight((os.path.abspath(str(path)), digest, sk, ver), compute)
    if pair is None:
        return None
    return float(pair[0]), pair[1]


def _finite_number(value):
    if value is None or isinstance(value, bool):
        return None
    try:
        number = float(value)
    except (TypeError, ValueError, OverflowError):
        return None
    if not math.isfinite(number):
        return None
    return number


def draft_budget(requested, remaining_s, free_mb=None, history=None):
    """返回本轮出图张数（1..requested）。

    remaining_s: 剩余时间秒；None/非法=未知，保持。
    free_mb:     可用显存 MB；None/非法=未知，保持。
    history:     最近定稿耗时秒列表；空/非法=耗时未知，时间维度保持。
    只有已知紧张才减量：时间按 history 均值留 10% 余量算可完成张数；
    显存按 每张 1024MB + 保留 1024MB 算可容纳张数。
    """
    try:
        req = int(requested)
    except (TypeError, ValueError, OverflowError):
        req = 1
    if req < 1:
        req = 1
    if req == 1:
        return 1
    budget = req

    rem = _finite_number(remaining_s)
    if rem is not None:
        if rem <= 0:
            return 1
        durations = []
        if isinstance(history, (list, tuple)):
            for item in history:
                value = _finite_number(item)
                if value is not None and value > 0:
                    durations.append(value)
        if durations:
            avg = sum(durations) / float(len(durations))
            per = avg * DRAFT_TIME_SAFETY
            if per > 0:
                affordable = int(rem // per)
                if affordable < 1:
                    affordable = 1
                if affordable < budget:
                    budget = affordable

    free = _finite_number(free_mb)
    if free is not None:
        if free <= VRAM_RESERVE_MB:
            cap = 1
        else:
            cap = int((free - VRAM_RESERVE_MB) // VRAM_PER_DRAFT_MB)
            if cap < 1:
                cap = 1
        if cap < budget:
            budget = cap

    if budget < 1:
        budget = 1
    if budget > req:
        budget = req
    return int(budget)


def free_vram_mb(server):
    """短超时只读查询 ComfyUI /system_stats，返回首张显卡可用显存 MB；失败返回 None。"""
    base = str(server or os.environ.get('COMFY_URL') or 'http://127.0.0.1:8188').strip()
    if not base:
        return None
    if not base.lower().startswith(('http://', 'https://')):
        base = 'http://' + base
    url = base.rstrip('/') + '/system_stats'
    try:
        timeout = float(VRAM_TIMEOUT_S)
        req = urllib.request.Request(url, headers={'Accept': 'application/json'}, method='GET')
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        with opener.open(req, timeout=timeout) as resp:
            raw = resp.read(1024 * 1024)
        data = json.loads(raw.decode('utf-8', errors='replace'))
    except Exception:
        return None
    if not isinstance(data, dict):
        return None
    devices = data.get('devices')
    free_bytes = None
    if isinstance(devices, list):
        for device in devices:
            if not isinstance(device, dict):
                continue
            value = _finite_number(device.get('vram_free'))
            if value is not None and value >= 0:
                free_bytes = value
                break
    if free_bytes is None:
        value = _finite_number(data.get('vram_free'))
        if value is not None and value >= 0:
            free_bytes = value
    if free_bytes is None:
        return None
    return round(free_bytes / (1024.0 * 1024.0), 1)
