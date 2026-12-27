#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""画图任务台账（JSONL）与超时对账，纯标准库。

台账默认 state/draw-jobs.jsonl，可用环境变量 QQB_DRAW_JOBS_FILE 覆盖。
追加行保持很小（只记关键字段/状态变更），读时按 id 折叠成最新记录；
更新状态也是追加一行事件，不重写整个文件，避免并发覆盖。

CLI：
  python tools/draw_jobs.py status [--json] [--id JOB] [--pending]
  python tools/draw_jobs.py pending [--json] [--id JOB]
  python tools/draw_jobs.py reconcile [--comfy-url URL] [--budget-ms 5000] [--json]
"""
import argparse
import copy
import functools
import threading
import contextlib
import errno
import http.client
import json
import os
import re
import socket
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_JOBS_FILE = REPO_ROOT / 'state' / 'draw-jobs.jsonl'
JOBS_LOCK_STALE_MS = 5000
JOBS_LOCK_TIMEOUT_MS = 3000
LOCK_SPIN_S = 0.008
DEFAULT_COMFY_URL = 'http://127.0.0.1:8188'
RECONCILE_BUDGET_MS = 5000
RECONCILE_MAX_JOBS = 20
RECONCILE_LOCK_STALE_MS = 15000
PENDING_STATUSES = ('submitted', 'timeout')

_JOB_FIELDS = (
    'id', 'prompt_id', 'pid', 'at', 'engine', 'base', 'out_dir', 'save_ids', 'draft',
    'status', 'files', 'finished_at', 'error', 'seed', 'seeds', 'tag',
    'reconcile_at', 'reconcile_tries', 'reconcile_files',
)
_PATCH_FIELDS = tuple(f for f in _JOB_FIELDS if f not in ('id', 'pid', 'at'))


def now_ms():
    return int(time.time() * 1000)


def new_job_id():
    return 'dj-%d-%d-%s' % (now_ms(), os.getpid(), uuid.uuid4().hex[:6])


def resolve_jobs_file(file_arg=None):
    if file_arg:
        return Path(file_arg).expanduser().resolve()
    env_file = os.environ.get('QQB_DRAW_JOBS_FILE')
    if env_file:
        return Path(env_file).expanduser().resolve()
    return DEFAULT_JOBS_FILE


@contextlib.contextmanager
def _jobs_lock(file, timeout_ms=JOBS_LOCK_TIMEOUT_MS):
    lock = Path(str(file) + '.lock')
    try:
        lock.parent.mkdir(parents=True, exist_ok=True)
    except OSError:
        pass
    started = now_ms()
    fd = None
    while now_ms() - started < timeout_ms:
        try:
            fd = os.open(str(lock), os.O_CREAT | os.O_EXCL | os.O_WRONLY)
            break
        except FileExistsError:
            try:
                if now_ms() - int(os.stat(str(lock)).st_mtime * 1000) > JOBS_LOCK_STALE_MS:
                    try:
                        os.unlink(str(lock))
                    except OSError:
                        pass
                    continue
            except OSError:
                pass
            time.sleep(LOCK_SPIN_S)
        except OSError:
            time.sleep(LOCK_SPIN_S)
    if fd is None:
        yield False
        return
    try:
        yield True
    finally:
        try:
            os.close(fd)
        except OSError:
            pass
        try:
            os.unlink(str(lock))
        except OSError:
            pass


def _append_line(event, file):
    line = json.dumps(event, ensure_ascii=False, separators=(',', ':')) + '\n'
    file = resolve_jobs_file(file)
    try:
        file.parent.mkdir(parents=True, exist_ok=True)
    except OSError:
        pass
    with _jobs_lock(file) as ok:
        if ok:
            try:
                with open(file, 'a', encoding='utf-8', newline='\n') as f:
                    f.write(line)
                return True
            except OSError:
                return False
    # 拿不到锁时退化成单行 O_APPEND（行很小）
    try:
        fd = os.open(str(file), os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o644)
        try:
            os.write(fd, line.encode('utf-8'))
        finally:
            os.close(fd)
        return True
    except OSError:
        return False


_INDEX_CACHE = {}
_INDEX_LOCK = threading.RLock()


def _fold_line(merged, order, raw):
    raw = str(raw or '').strip()
    if not raw:
        return None
    try:
        rec = json.loads(raw)
    except Exception:
        return None
    if not isinstance(rec, dict) or not rec.get('id'):
        return None
    jid = str(rec['id'])
    if jid not in merged:
        merged[jid] = {}
        order.append(jid)
    merged[jid].update({k: v for k, v in rec.items() if k in _JOB_FIELDS})
    return rec


def parse_jobs_lines(lines):
    """按 id 折叠事件行；坏行/半行跳过，不抛异常。"""
    merged, order = {}, []
    for raw in lines:
        _fold_line(merged, order, raw)
    return [merged[j] for j in order]


def _index_state(path):
    # Compare exact prefixes on change, even after same-size in-place rewrites.
    # Cache only complete lines. A writer may still be appending the final row.
    key = str(path)
    try:
        with open(path, 'rb') as f:
            # A same-length rewrite may retain the last timestamp on Windows.
            ent = _INDEX_CACHE.get(key)
            data = f.read()
    except OSError:
        _INDEX_CACHE.pop(key, None)
        return {}, [], None
    if not ent or not data.startswith(ent['prefix']):
        ent = dict(merged={}, order=[], offset=0)
    offset = ent['offset']
    end = data.rfind(b'\n') + 1
    encoding = 'utf-8' if offset else 'utf-8-sig'
    for line in data[offset:end].decode(encoding, errors='replace').splitlines():
        _fold_line(ent['merged'], ent['order'], line)
    tail = _fold_line({}, [], data[end:].decode('utf-8' if end else 'utf-8-sig', errors='replace'))
    ent.update(prefix=data[:end], offset=end)
    _INDEX_CACHE[key] = ent
    while len(_INDEX_CACHE) > 4:
        _INDEX_CACHE.pop(next(iter(_INDEX_CACHE)))
    return ent['merged'], ent['order'], tail


def _locked_index(fn):
    @functools.wraps(fn)
    def guarded(*args, **kwargs):
        with _INDEX_LOCK:
            return fn(*args, **kwargs)
    return guarded


@_locked_index
def load_jobs(file=None):
    merged, order, tail = _index_state(resolve_jobs_file(file))
    # 每条记录只做一次深拷贝；不再额外 deepcopy 整个列表。
    out = [copy.deepcopy(merged[j]) for j in order]
    if tail:
        jid = str(tail['id'])
        patch = {k: v for k, v in tail.items() if k in _JOB_FIELDS}
        hit = next((j for j in out if str(j.get('id')) == jid), None)
        if hit is None:
            out.append(patch)
        else:
            hit.update(patch)
    return out


@_locked_index
def _pending_jobs(file=None):
    """对账快照：只浅拷贝仍 pending 且带 prompt_id 的记录，不深拷贝终态任务。"""
    merged, order, tail = _index_state(resolve_jobs_file(file))
    tail_id = str(tail['id']) if tail else None
    tail_patch = {k: v for k, v in tail.items() if k in _JOB_FIELDS} if tail else None
    ids = order if tail_id is None or tail_id in merged else [*order, tail_id]
    out = []
    for jid in ids:
        rec = merged.get(jid)
        if rec is None:
            rec = {}
        if jid == tail_id:
            rec = dict(rec)
            rec.update(tail_patch)
        if rec.get('status') in PENDING_STATUSES and rec.get('prompt_id'):
            out.append(dict(rec))
    return out


@_locked_index
def reparse(file=None):
    """强制重建索引并折叠原始台账行（容忍坏行/半行），不写盘。"""
    _INDEX_CACHE.pop(str(resolve_jobs_file(file)), None)
    return load_jobs(file)


def _sqlite_jobs(path, ids):
    """Disposable WAL index for independent CLI readers. JSONL always wins."""
    import hashlib
    import sqlite3
    from contextlib import closing

    with closing(sqlite3.connect(str(path) + '.index.sqlite', timeout=0.15)) as db, db:
        db.execute('PRAGMA journal_mode=WAL')
        db.execute('BEGIN IMMEDIATE')
        db.execute('CREATE TABLE IF NOT EXISTS records(id TEXT PRIMARY KEY, body TEXT NOT NULL)')
        db.execute('CREATE TABLE IF NOT EXISTS cursor_v1(offset INTEGER, digest BLOB)')
        # Compare complete bytes, including same-size rewrites with preserved mtime.
        with open(path, 'rb') as stream:
            data = stream.read()
        end = data.rfind(b'\n') + 1
        previous = db.execute('SELECT offset,digest FROM cursor_v1').fetchone()
        offset = previous[0] if previous else 0
        view = memoryview(data)
        if not previous or not 0 <= offset <= end or hashlib.sha256(view[:offset]).digest() != previous[1]:
            db.execute('DELETE FROM records')
            offset = 0
        if not previous or offset != end or previous[0] != end:
            changes = {}
            for raw in data[offset:end].decode('utf-8' if offset else 'utf-8-sig', errors='replace').splitlines():
                _fold_line(changes, [], raw)
            for jid, patch in changes.items():
                old = db.execute('SELECT body FROM records WHERE id=?', (jid,)).fetchone()
                record = json.loads(old[0]) if old else {}
                record.update(patch)
                db.execute('INSERT OR REPLACE INTO records VALUES (?,?)', (jid, json.dumps(record)))
            db.execute('DELETE FROM cursor_v1')
            db.execute('INSERT INTO cursor_v1 VALUES (?,?)', (end, hashlib.sha256(view[:end]).digest()))
        merged = {}
        for jid in dict.fromkeys(str(x) for x in ids if x):
            row = db.execute('SELECT body FROM records WHERE id=?', (jid,)).fetchone()
            if row:
                merged[jid] = json.loads(row[0])
        tail = _fold_line({}, [], data[end:].decode('utf-8' if end else 'utf-8-sig', errors='replace'))
        return merged, tail


@_locked_index
def get_jobs(job_ids, file=None):
    """按 id 顺序批量查询；单次索引校验，缺失跳过、重复去重。"""
    path = resolve_jobs_file(file)
    mode = os.environ.get('QQB_DRAW_SQLITE')
    if mode is None and os.environ.get('QQ_BRIDGE_TEST_LIVE') != '0' and path == DEFAULT_JOBS_FILE:
        mode = '1' if (REPO_ROOT / 'state/performance/draw-index.enabled').is_file() else '0'
    if mode == '1':
        job_ids = list(job_ids or ())
        try:
            merged, tail = _sqlite_jobs(path, job_ids)
        except Exception as exc:
            import warnings
            warnings.warn('draw index fallback: ' + type(exc).__name__, RuntimeWarning)
            merged, _, tail = _index_state(path)
    else:
        merged, _, tail = _index_state(path)
    tail_id = str(tail['id']) if tail else None
    seen = set()
    out = []
    for job_id in job_ids or ():
        if not job_id:
            continue
        jid = str(job_id)
        if jid in seen:
            continue
        seen.add(jid)
        base = merged.get(jid)
        if base is None and tail_id != jid:
            continue
        rec = dict(base) if base is not None else {}
        if tail_id == jid:
            rec.update({k: v for k, v in tail.items() if k in _JOB_FIELDS})
        out.append(copy.deepcopy(rec))
    return out


def get_job(job_id, file=None):
    if not job_id:
        return None
    found = get_jobs([job_id], file=file)
    return found[0] if found else None


def append_job(record, file=None):
    if not isinstance(record, dict):
        return None
    file = resolve_jobs_file(file)
    rec = {k: v for k, v in record.items() if k in _JOB_FIELDS}
    if not rec.get('id'):
        rec['id'] = new_job_id()
    if not rec.get('at'):
        rec['at'] = now_ms()
    if not rec.get('status'):
        rec['status'] = 'submitted'
    for key in ('files', 'save_ids'):
        if key in rec:
            val = rec[key]
            if isinstance(val, str):
                rec[key] = [val]
            elif val is None:
                rec.pop(key, None)
            else:
                try:
                    rec[key] = [str(x) for x in val]
                except TypeError:
                    rec.pop(key, None)
    rec = {k: v for k, v in rec.items() if v is not None and v != '' and v != []}
    if not _append_line(rec, file):
        return None
    return rec


def update_job(job_id, file=None, **patch):
    if not job_id:
        return None
    file = resolve_jobs_file(file)
    current = get_job(job_id, file=file)
    if current is None:
        return None
    event = {'id': str(job_id)}
    for key, val in patch.items():
        if key not in _PATCH_FIELDS:
            continue
        if val is None:
            if key == 'error':
                event[key] = None
            continue
        if val == '' or val == []:
            continue
        if key in ('files', 'save_ids'):
            if isinstance(val, str):
                val = [val]
            else:
                try:
                    val = [str(x) for x in val]
                except TypeError:
                    continue
        event[key] = val
    if len(event) <= 1:
        return current
    if not _append_line(event, file):
        return None
    merged = dict(current)
    merged.update(event)
    return merged


_ERROR_TIMEOUT_MARKERS = (
    '超时', 'timed out', 'timeout', 'deadline exceeded', '等图超时',
    '断链', '断开', '链接断开', '下载中断', '读取中断', '网络中断', '连接中断', '连接被重置',
    'connection reset', 'connection aborted', 'connection refused', 'connection closed',
    'broken pipe', 'remote end closed', 'remote disconnected', 'incomplete read',
    'temporarily unavailable', 'service unavailable', 'bad gateway', 'gateway timeout',
    'eof occurred', 'unexpected eof', 'reset by peer', 'connection lost',
    'network is unreachable', '网络不可达', '连接失败',
)
_ERROR_FAILED_MARKERS = (
    '执行失败', '执行错误', '执行出错', '跑完了但没出图', '没出图', 'saveimage 没接上',
    'saveimage没接上', 'execution failed', 'execution error', 'execution_failed',
    'execution_error', 'prompt_execution_failed',
    'prompt execution failed', 'invalid prompt', 'validation failed', 'node error',
    'out of memory', 'cuda out of memory', '工作流执行失败',
)
_TRANSIENT_ERRNOS = {
    v for v in (
        getattr(errno, 'ETIMEDOUT', None), getattr(errno, 'ECONNRESET', None),
        getattr(errno, 'ECONNREFUSED', None), getattr(errno, 'ECONNABORTED', None),
        getattr(errno, 'EPIPE', None), getattr(errno, 'ENETUNREACH', None),
        getattr(errno, 'EHOSTUNREACH', None), getattr(errno, 'ENETDOWN', None),
        getattr(errno, 'EHOSTDOWN', None), getattr(errno, 'EAGAIN', None),
        getattr(errno, 'EWOULDBLOCK', None),
    ) if v is not None
}


def _exception_chain(exc):
    seen = set()
    current = exc
    for _ in range(8):
        if current is None or id(current) in seen:
            break
        seen.add(id(current))
        yield current
        current = getattr(current, '__cause__', None) or getattr(current, '__context__', None)


def _is_transient_exception(exc):
    if isinstance(exc, urllib.error.HTTPError):
        code = getattr(exc, 'code', None)
        if isinstance(code, int):
            return code in (408, 425, 429) or 500 <= code <= 599
        return False
    if isinstance(exc, (TimeoutError, socket.timeout, socket.gaierror, socket.herror,
                        ConnectionError, urllib.error.URLError, EOFError,
                        json.JSONDecodeError, UnicodeDecodeError)):
        return True
    if isinstance(exc, http.client.HTTPException):
        return not isinstance(exc, (http.client.InvalidURL, http.client.UnknownProtocol))
    if isinstance(exc, OSError):
        return getattr(exc, 'errno', None) in _TRANSIENT_ERRNOS
    return False


def classify_job_error(exc):
    """把任务异常归为可恢复的 'timeout' 或明确的 'failed'。

    断链、超时、下载中断、响应截断等瞬时异常归为 timeout，调用方保持 pending
    等对账恢复；ComfyUI 明确执行失败/跑完没出图等归为 failed。
    """
    if exc is None:
        return 'failed'
    chain = list(_exception_chain(exc))
    for item in chain:
        text = str(item).casefold()
        if any(marker in text for marker in _ERROR_FAILED_MARKERS):
            return 'failed'
    for item in chain:
        if isinstance(item, urllib.error.HTTPError) and not _is_transient_exception(item):
            return 'failed'
    for item in chain:
        text = str(item).casefold()
        if any(marker in text for marker in _ERROR_TIMEOUT_MARKERS):
            return 'timeout'
        if _is_transient_exception(item):
            return 'timeout'
    return 'failed'


def _windows_pid_alive(pid):
    try:
        import ctypes
        from ctypes import wintypes
    except Exception:
        return False
    k32 = ctypes.WinDLL('kernel32', use_last_error=True)
    k32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    k32.OpenProcess.restype = wintypes.HANDLE
    k32.GetExitCodeProcess.argtypes = [wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD)]
    k32.GetExitCodeProcess.restype = wintypes.BOOL
    k32.CloseHandle.argtypes = [wintypes.HANDLE]
    k32.CloseHandle.restype = wintypes.BOOL
    handle = k32.OpenProcess(0x1000, False, int(pid))
    if not handle:
        # 5=ACCESS_DENIED 说明进程存在但无权查询；87=参数无效通常是不存在
        return ctypes.get_last_error() == 5
    try:
        code = wintypes.DWORD()
        if not k32.GetExitCodeProcess(handle, ctypes.byref(code)):
            return False
        return code.value == 259  # STILL_ACTIVE
    finally:
        k32.CloseHandle(handle)


def pid_alive(pid):
    """判断记录里的 pid 是否仍存活；无法判断时按不存活处理。"""
    try:
        if isinstance(pid, bool):
            return False
        n = int(str(pid).strip())
    except (TypeError, ValueError):
        return False
    if n <= 0:
        return False
    if n == os.getpid():
        return True
    if os.name == 'nt':
        try:
            return _windows_pid_alive(n)
        except Exception:
            return False
    try:
        os.kill(n, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError as exc:
        return getattr(exc, 'errno', None) == errno.EPERM
    return True


def _http_json(url, timeout):
    req = urllib.request.Request(url, headers={'Accept': 'application/json'})
    with urllib.request.urlopen(req, timeout=max(0.2, float(timeout))) as resp:
        raw = resp.read()
    if not raw:
        return {}
    return json.loads(raw.decode('utf-8', 'replace'))


def _safe_name(filename):
    base = re.sub(r'[^A-Za-z0-9._-]', '_', os.path.basename(filename or 'img.png'))
    if not base.lower().endswith(('.png', '.jpg', '.jpeg', '.webp')):
        base += '.png'
    return base


def _unique_dst_candidates(directory, base):
    stem, ext = os.path.splitext(base)
    k = 0
    while True:
        yield os.path.join(directory, base if k == 0 else '%s_%d%s' % (stem, k, ext))
        k += 1


def _place_atomic(tmp_path, out_dir, base):
    """把完整临时文件原子落到不冲突的最终名，不覆盖已有文件。"""
    for dst in _unique_dst_candidates(out_dir, base):
        try:
            os.link(tmp_path, dst)
            return dst
        except FileExistsError:
            continue
        except OSError:
            pass
        try:
            fd = os.open(dst, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o644)
        except FileExistsError:
            continue
        os.close(fd)
        try:
            os.replace(tmp_path, dst)
        except OSError:
            try:
                os.unlink(dst)
            except OSError:
                pass
            raise
        return dst
    raise OSError('无法生成唯一文件名：%s' % base)


def download_image(comfy_url, img, out_dir, timeout=30.0):
    """下载单张图到 out_dir：先写同目录临时文件再原子落盘，不覆盖已有文件。"""
    q = urllib.parse.urlencode({
        'filename': img.get('filename') or '',
        'subfolder': img.get('subfolder') or '',
        'type': img.get('type') or 'output',
    })
    url = str(comfy_url or DEFAULT_COMFY_URL).rstrip('/') + '/view?' + q
    req = urllib.request.Request(url)
    d = out_dir or str(REPO_ROOT / 'refs' / 'out')
    os.makedirs(d, exist_ok=True)
    base = _safe_name(img.get('filename'))
    tmp_path = None
    try:
        with urllib.request.urlopen(req, timeout=max(0.2, float(timeout))) as resp:
            data = resp.read()
            headers = getattr(resp, 'headers', None)
            expected = None
            if headers is not None:
                try:
                    raw_len = headers.get('Content-Length')
                    if raw_len is None:
                        raw_len = headers.get('content-length')
                    if raw_len is not None:
                        expected = int(str(raw_len).strip())
                except (TypeError, ValueError, AttributeError):
                    expected = None
        if not isinstance(data, (bytes, bytearray)):
            data = bytes(data)
        if expected is not None and expected >= 0 and len(data) != expected:
            raise http.client.IncompleteRead(bytes(data), max(0, expected - len(data)))
        tmp_path = os.path.join(d, '.dl-%d-%s.tmp' % (os.getpid(), uuid.uuid4().hex))
        with open(tmp_path, 'xb') as f:
            f.write(data)
            f.flush()
            try:
                os.fsync(f.fileno())
            except OSError:
                pass
        dst = _place_atomic(tmp_path, d, base)
        try:
            if os.path.exists(tmp_path):
                os.unlink(tmp_path)
        except OSError:
            pass
        tmp_path = None
        return dst
    finally:
        if tmp_path:
            try:
                os.unlink(tmp_path)
            except OSError:
                pass

def stamp_reconciled(path, job):
    """给对账找回的 PNG 补最小元数据；保留 ComfyUI 原有文本块，PIL 不可用时保留原文件。"""
    try:
        if not str(path).lower().endswith('.png'):
            return False
        from PIL import Image
        with Image.open(path) as im:
            old = dict(getattr(im, 'text', None) or {})
        extra = {
            'dsh_engine': str(job.get('engine') or 'flow'),
            'dsh_job_id': str(job.get('id') or ''),
            'dsh_reconciled': '1',
        }
        if job.get('seed') not in (None, ''):
            extra['dsh_seed'] = str(job.get('seed'))
        extra = {k: v for k, v in extra.items() if k not in old and v}
        if sys.path and str(Path(__file__).resolve().parent) not in sys.path:
            sys.path.insert(0, str(Path(__file__).resolve().parent))
        from draw_metadata import stamp_png
        return stamp_png(path, extra)
    except Exception:
        return False


def _call_download(download, comfy_url, img, out_dir, timeout):
    try:
        return download(comfy_url, img, out_dir, timeout)
    except TypeError:
        try:
            return download(img, out_dir)
        except TypeError:
            return download(img)


def _image_key(img):
    return json.dumps([img.get('filename'), img.get('subfolder'), img.get('type')],
                      ensure_ascii=False, separators=(',', ':'))


def _load_reconcile_progress(job):
    raw = job.get('reconcile_files')
    if not isinstance(raw, dict):
        return {}
    progress = {}
    for key, path in raw.items():
        if isinstance(key, str) and key and path:
            progress[key] = path
    return progress


def _acquire_reconcile_lock(jobs_file, job_id):
    """为单个任务拿跨进程对账锁；拿不到返回 None。"""
    safe = re.sub(r'[^A-Za-z0-9._-]', '_', str(job_id or ''))[:80]
    lock = Path(str(jobs_file) + '.reconcile-' + safe + '.lock')
    try:
        lock.parent.mkdir(parents=True, exist_ok=True)
    except OSError:
        pass
    for _ in range(2):
        try:
            fd = os.open(str(lock), os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o644)
        except FileExistsError:
            try:
                stale = now_ms() - int(os.stat(str(lock)).st_mtime * 1000) > RECONCILE_LOCK_STALE_MS
            except OSError:
                stale = False
            try:
                with open(str(lock), encoding='utf-8') as f:
                    info = json.load(f)
                holder = int(info.get('pid') or 0)
                if holder > 0:
                    stale = holder != os.getpid() and not pid_alive(holder)
            except (OSError, ValueError, TypeError, AttributeError):
                pass
            if not stale:
                return None
            try:
                os.unlink(str(lock))
            except OSError:
                pass
            continue
        except OSError:
            return None
        try:
            os.write(fd, json.dumps({'pid': os.getpid(), 'at': now_ms()}).encode('utf-8'))
        except OSError:
            pass
        finally:
            try:
                os.close(fd)
            except OSError:
                pass
        return lock
    return None


def _release_reconcile_lock(lock):
    if not lock:
        return
    try:
        os.unlink(str(lock))
    except OSError:
        pass


def _touch_reconcile_lock(lock):
    if not lock:
        return
    try:
        os.utime(str(lock), None)
    except OSError:
        pass


def _history_finished(entry):
    """ComfyUI history 是否已明确收尾：'error' / 'success' / None（未完成或缺状态）。"""
    if not isinstance(entry, dict):
        return None
    status = entry.get('status')
    if not isinstance(status, dict):
        return None
    s = status.get('status_str')
    if s == 'error':
        return 'error'
    if status.get('completed') is False:
        return None
    if s == 'success':
        return 'success'
    if not s and status.get('completed') is True:
        return 'success'
    return None


def reconcile_pending(file=None, comfy_url=None, budget_ms=RECONCILE_BUDGET_MS,
                      fetch=None, download=None, max_jobs=RECONCILE_MAX_JOBS,
                      stamp=True, monotonic=time.monotonic, is_pid_alive=None):
    """对 status 为 submitted/timeout 的记录查 ComfyUI /history，已完成则下载并更新为 reconciled。

    查询失败、仍在跑、查不到都直接跳过；总耗时受 budget_ms 限制，不影响主流程。
    活跃进程（pid 仍存活）的任务由原进程收尾，对账直接跳过，避免重复取图。
    每次尝试会记录 reconcile_at，下次优先处理最久未尝试的任务，避免前 max_jobs 个
    坏任务长期占位造成饥饿。
    返回 [{job_id, prompt_id, path, files, status:'reconciled'}]。
    """
    jobs_file = resolve_jobs_file(file)
    base_url = str(comfy_url or os.environ.get('COMFY_URL') or DEFAULT_COMFY_URL).rstrip('/')
    try:
        budget_s = max(0.0, float(budget_ms) / 1000.0)
    except (TypeError, ValueError):
        budget_s = RECONCILE_BUDGET_MS / 1000.0
    started = monotonic()
    deadline = started + budget_s
    results = []
    pending = _pending_jobs(jobs_file)
    pid_check = is_pid_alive or pid_alive
    candidates = []
    for idx, job in enumerate(pending):
        job_pid = job.get('pid')
        if job_pid not in (None, '', 0, '0'):
            try:
                if pid_check(job_pid):
                    continue
            except Exception:
                pass
        candidates.append((idx, job))

    def _attempt_key(item):
        idx, job = item
        try:
            last = int(job.get('reconcile_at') or 0)
        except (TypeError, ValueError):
            last = 0
        return (last, idx)

    candidates.sort(key=_attempt_key)
    try:
        limit = int(max_jobs)
    except (TypeError, ValueError):
        limit = RECONCILE_MAX_JOBS
    if limit > 0:
        candidates = candidates[:limit]
    for _, job in candidates:
        remaining = deadline - monotonic()
        if remaining <= 0:
            break
        try:
            tries = int(job.get('reconcile_tries') or 0) + 1
        except (TypeError, ValueError):
            tries = 1
        try:
            update_job(job['id'], file=jobs_file, reconcile_at=now_ms(),
                       reconcile_tries=tries)
        except Exception:
            pass
        pid = str(job.get('prompt_id'))
        try:
            if fetch is not None:
                history = fetch(pid)
            else:
                history = _http_json(base_url + '/history/' + urllib.parse.quote(pid, safe=''),
                                     min(2.0, max(0.2, remaining)))
        except Exception:
            continue
        if not isinstance(history, dict):
            continue
        entry = history.get(pid) or history.get(job.get('prompt_id')) or {}
        if not isinstance(entry, dict):
            continue
        status = entry.get('status') or {}
        final = _history_finished(entry)
        if final == 'error':
            try:
                update_job(job['id'], file=jobs_file, status='failed',
                           error=('ComfyUI 执行失败：' + json.dumps(status, ensure_ascii=False)[:300]),
                           finished_at=now_ms())
            except Exception:
                pass
            continue
        outputs = entry.get('outputs') or {}
        if not isinstance(outputs, dict):
            continue
        save_ids = job.get('save_ids') or []
        if isinstance(save_ids, str):
            save_ids = [save_ids]
        images = []
        if save_ids:
            for key in save_ids:
                out = outputs.get(str(key))
                if isinstance(out, dict):
                    images.extend(out.get('images') or [])
        else:
            for out in outputs.values():
                if isinstance(out, dict):
                    images.extend(out.get('images') or [])
        uniq = []
        seen = set()
        for img in images:
            if not isinstance(img, dict):
                continue
            key = (img.get('filename'), img.get('subfolder'), img.get('type'))
            if key in seen:
                continue
            seen.add(key)
            uniq.append(img)
        seeds = job.get('seeds') if job.get('draft') else None
        if not uniq:
            # 明确 success 且零图片：终态失败，避免永远 pending 反复重试；
            # 缺 status / completed 非真（尚未收尾）保持 pending 等下次对账。
            if final == 'success':
                try:
                    update_job(job['id'], file=jobs_file, status='failed',
                               error=('ComfyUI 执行成功但没有图片输出：' +
                                      json.dumps(status, ensure_ascii=False)[:300]),
                               finished_at=now_ms())
                except Exception:
                    pass
            continue
        # 部分批次（有图但数量/键与 seeds 对不上）保持 pending，绝不把部分批次错配给种子，
        # 也不把“部分成功”误判为无图终态失败。
        if seeds and (len(uniq) != len(seeds) or len(save_ids) != len(seeds) or
                      any(len((outputs.get(str(k)) or {}).get('images') or []) != 1 for k in save_ids)):
            continue
        out_dir = job.get('out_dir') or str(REPO_ROOT / 'refs' / 'out')
        lock_path = _acquire_reconcile_lock(jobs_file, job['id'])
        if not lock_path:
            continue  # 另一个对账进程正在处理同一任务
        try:
            current = get_job(job['id'], file=jobs_file)
            if current is None or current.get('status') not in PENDING_STATUSES:
                continue
            job = current
            out_dir = job.get('out_dir') or out_dir
            progress = _load_reconcile_progress(job)
            downloaded = []
            complete = True
            for img in uniq:
                key = _image_key(img)
                existing = progress.get(key)
                if existing:
                    downloaded.append(existing)
                    continue
                remaining = deadline - monotonic()
                if remaining <= 0:
                    complete = False
                    break
                try:
                    if download is not None:
                        path = _call_download(download, base_url, img, out_dir, min(3.0, max(0.2, remaining)))
                    else:
                        path = download_image(base_url, img, out_dir, min(3.0, max(0.2, remaining)))
                except Exception:
                    complete = False
                    continue
                if path:
                    downloaded.append(path)
                    progress[key] = path
                    _touch_reconcile_lock(lock_path)
                    try:
                        saved = update_job(job['id'], file=jobs_file,
                                           reconcile_files=dict(progress))
                    except Exception:
                        saved = None
                    if saved is None:
                        complete = False
                        break
                    job = saved
                else:
                    complete = False
            # 下载中断/部分成功时保持 pending，已落盘的图记在 reconcile_files 里，下次不重下
            if not downloaded or not complete or len(downloaded) < len(uniq):
                continue
            if stamp:
                for index, path in enumerate(downloaded):
                    try:
                        stamp_reconciled(path, dict(job, seed=seeds[index]) if seeds else job)
                    except Exception:
                        pass
            try:
                saved = update_job(job['id'], file=jobs_file, status='reconciled',
                           files=downloaded, finished_at=now_ms(), error=None)
            except Exception:
                continue
            if saved is None:
                continue
            results.append({
                'job_id': job['id'],
                'prompt_id': pid,
                'path': downloaded[-1],
                'files': downloaded,
                'status': 'reconciled',
            })
        finally:
            _release_reconcile_lock(lock_path)
    return results

def _print_json(payload):
    print(json.dumps(payload, ensure_ascii=False))


def main(argv=None):
    try:
        sys.stdout.reconfigure(encoding='utf-8')
        sys.stderr.reconfigure(encoding='utf-8')
    except Exception:
        pass
    ap = argparse.ArgumentParser(prog='draw_jobs', description='画图任务台账与超时对账（JSONL，纯标准库）')
    ap.add_argument('--file', default=None, help='台账文件（默认 env QQB_DRAW_JOBS_FILE 或 state/draw-jobs.jsonl）')
    sub = ap.add_subparsers(dest='command')
    p_status = sub.add_parser('status', help='查看任务台账')
    p_pending = sub.add_parser('pending', help='只查看未完成任务（等同 status --pending）')
    p_rec = sub.add_parser('reconcile', help='对账 submitted/timeout 任务并下载已完成图片')
    for parser in (p_status, p_pending, p_rec):
        parser.add_argument('--file', default=argparse.SUPPRESS, help='台账文件（默认 env QQB_DRAW_JOBS_FILE 或 state/draw-jobs.jsonl）')
    p_status.add_argument('--json', action='store_true')
    p_status.add_argument('--id', action='append', default=None)
    p_status.add_argument('--pending', action='store_true')
    p_pending.add_argument('--json', action='store_true')
    p_pending.add_argument('--id', action='append', default=None)
    p_rec.add_argument('--comfy-url', default=None)
    p_rec.add_argument('--budget-ms', type=int, default=RECONCILE_BUDGET_MS)
    p_rec.add_argument('--json', action='store_true')
    args = ap.parse_args(argv)
    file = resolve_jobs_file(args.file)
    if args.command in ('status', 'pending'):
        jobs = get_jobs(args.id, file) if args.id else load_jobs(file)
        if args.command == 'pending' or getattr(args, 'pending', False):
            jobs = [j for j in jobs if j.get('status') in PENDING_STATUSES]
        if args.json:
            _print_json({'file': str(file), 'jobs': jobs,
                         'pending': sum(1 for j in jobs if j.get('status') in PENDING_STATUSES)})
        else:
            if not jobs:
                if args.command == 'pending' or getattr(args, 'pending', False):
                    print('暂无未完成画图任务：%s' % file)
                else:
                    print('暂无画图任务记录：%s' % file)
            for j in jobs:
                path = (j.get('files') or [None])[-1]
                print('%s %s prompt_id=%s engine=%s base=%s%s' % (
                    j.get('id'), j.get('status'), j.get('prompt_id') or '-',
                    j.get('engine') or '-', j.get('base') or '-',
                    (' path=' + str(path)) if path else ''))
        return 0
    if args.command == 'reconcile':
        results = reconcile_pending(file=file, comfy_url=args.comfy_url, budget_ms=args.budget_ms)
        for r in results:
            print('[对账] 找回 job=%s prompt_id=%s -> %s' % (
                r.get('job_id'), r.get('prompt_id'), r.get('path')), file=sys.stderr)
        if args.json:
            _print_json({'file': str(file), 'reconciled': results})
        else:
            if not results:
                print('没有可对账找回的任务。')
            for r in results:
                print('RECONCILED job=%s prompt_id=%s path=%s' % (
                    r.get('job_id'), r.get('prompt_id'), r.get('path')))
        return 0
    ap.print_help()
    return 2


if __name__ == '__main__':
    sys.exit(main())
