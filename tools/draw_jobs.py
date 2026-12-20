#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""画图任务台账（JSONL）与超时对账，纯标准库。

台账默认 state/draw-jobs.jsonl，可用环境变量 QQB_DRAW_JOBS_FILE 覆盖。
追加行保持很小（只记关键字段/状态变更），读时按 id 折叠成最新记录；
更新状态也是追加一行事件，不重写整个文件，避免并发覆盖。

CLI：
  python tools/draw_jobs.py status [--json] [--id JOB] [--pending]
  python tools/draw_jobs.py reconcile [--comfy-url URL] [--budget-ms 5000] [--json]
"""
import argparse
import contextlib
import json
import os
import re
import sys
import time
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
PENDING_STATUSES = ('submitted', 'timeout')

_JOB_FIELDS = (
    'id', 'prompt_id', 'pid', 'at', 'engine', 'base', 'out_dir', 'save_ids',
    'status', 'files', 'finished_at', 'error', 'seed', 'tag',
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


def parse_jobs_lines(lines):
    """按 id 折叠事件行；坏行/半行跳过，不抛异常。"""
    merged = {}
    order = []
    for raw in lines:
        line = str(raw or '').strip()
        if not line:
            continue
        try:
            rec = json.loads(line)
        except Exception:
            continue
        if not isinstance(rec, dict):
            continue
        jid = rec.get('id')
        if not jid:
            continue
        jid = str(jid)
        if jid not in merged:
            merged[jid] = {}
            order.append(jid)
        merged[jid].update({k: v for k, v in rec.items() if k in _JOB_FIELDS})
    return [merged[j] for j in order]


def load_jobs(file=None):
    path = resolve_jobs_file(file)
    try:
        with open(path, encoding='utf-8-sig', errors='replace') as f:
            lines = f.readlines()
    except (FileNotFoundError, OSError):
        return []
    return parse_jobs_lines(lines)


def reparse(file=None):
    """重新读取并折叠原始台账行（容忍坏行/半行），不写盘。"""
    return load_jobs(file)


def get_job(job_id, file=None):
    if not job_id:
        return None
    for job in load_jobs(file):
        if job.get('id') == job_id:
            return job
    return None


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


def download_image(comfy_url, img, out_dir, timeout=30.0):
    """下载单张图到 out_dir，不覆盖已有文件；与 comfy_flow._download 等价的纯标准库实现。"""
    q = urllib.parse.urlencode({
        'filename': img.get('filename') or '',
        'subfolder': img.get('subfolder') or '',
        'type': img.get('type') or 'output',
    })
    url = str(comfy_url or DEFAULT_COMFY_URL).rstrip('/') + '/view?' + q
    req = urllib.request.Request(url)
    with urllib.request.urlopen(req, timeout=max(0.2, float(timeout))) as resp:
        data = resp.read()
    d = out_dir or str(REPO_ROOT / 'refs' / 'out')
    os.makedirs(d, exist_ok=True)
    base = _safe_name(img.get('filename'))
    dst = os.path.join(d, base)
    k = 1
    while os.path.exists(dst):
        stem, ext = os.path.splitext(base)
        dst = os.path.join(d, '%s_%d%s' % (stem, k, ext))
        k += 1
    with open(dst, 'wb') as f:
        f.write(data)
    return dst


def stamp_reconciled(path, job):
    """给对账找回的 PNG 补最小元数据；保留 ComfyUI 原有文本块，PIL 不可用时保留原文件。"""
    try:
        from PIL import Image, PngImagePlugin
    except Exception:
        return False
    try:
        if not str(path).lower().endswith('.png'):
            return False
        with Image.open(path) as im:
            im2 = im.copy()
            old = dict(getattr(im, 'text', None) or {})
        info = PngImagePlugin.PngInfo()
        for k, v in old.items():
            info.add_text(str(k), str(v))
        extra = {
            'dsh_engine': str(job.get('engine') or 'flow'),
            'dsh_job_id': str(job.get('id') or ''),
            'dsh_reconciled': '1',
        }
        if job.get('seed') not in (None, ''):
            extra['dsh_seed'] = str(job.get('seed'))
        for k, v in extra.items():
            if k not in old and v:
                info.add_text(k, v)
        im2.save(path, pnginfo=info, compress_level=2)
        return True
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


def reconcile_pending(file=None, comfy_url=None, budget_ms=RECONCILE_BUDGET_MS,
                      fetch=None, download=None, max_jobs=RECONCILE_MAX_JOBS,
                      stamp=True, monotonic=time.monotonic):
    """对 status 为 submitted/timeout 的记录查 ComfyUI /history，已完成则下载并更新为 reconciled。

    查询失败、仍在跑、查不到都直接跳过；总耗时受 budget_ms 限制，不影响主流程。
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
    pending = [j for j in load_jobs(jobs_file)
               if j.get('status') in PENDING_STATUSES and j.get('prompt_id')]
    try:
        limit = int(max_jobs)
    except (TypeError, ValueError):
        limit = RECONCILE_MAX_JOBS
    if limit > 0:
        pending = pending[:limit]
    for job in pending:
        remaining = deadline - monotonic()
        if remaining <= 0:
            break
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
        if isinstance(status, dict) and status.get('status_str') == 'error':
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
        if not uniq:
            continue
        out_dir = job.get('out_dir') or str(REPO_ROOT / 'refs' / 'out')
        downloaded = []
        for img in uniq:
            remaining = deadline - monotonic()
            if remaining <= 0:
                break
            try:
                if download is not None:
                    path = _call_download(download, base_url, img, out_dir, min(3.0, max(0.2, remaining)))
                else:
                    path = download_image(base_url, img, out_dir, min(3.0, max(0.2, remaining)))
            except Exception:
                continue
            if path:
                downloaded.append(path)
        if not downloaded:
            continue
        if stamp:
            for path in downloaded:
                try:
                    stamp_reconciled(path, job)
                except Exception:
                    pass
        try:
            update_job(job['id'], file=jobs_file, status='reconciled', files=downloaded,
                       finished_at=now_ms(), error=None)
        except Exception:
            pass
        results.append({
            'job_id': job['id'],
            'prompt_id': pid,
            'path': downloaded[-1],
            'files': downloaded,
            'status': 'reconciled',
        })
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
    p_status.add_argument('--json', action='store_true')
    p_status.add_argument('--id', default=None)
    p_status.add_argument('--pending', action='store_true')
    p_rec = sub.add_parser('reconcile', help='对账 submitted/timeout 任务并下载已完成图片')
    p_rec.add_argument('--comfy-url', default=None)
    p_rec.add_argument('--budget-ms', type=int, default=RECONCILE_BUDGET_MS)
    p_rec.add_argument('--json', action='store_true')
    args = ap.parse_args(argv)
    file = resolve_jobs_file(args.file)
    if args.command == 'status':
        jobs = load_jobs(file)
        if getattr(args, 'id', None):
            jobs = [j for j in jobs if j.get('id') == args.id]
        if getattr(args, 'pending', False):
            jobs = [j for j in jobs if j.get('status') in PENDING_STATUSES]
        if args.json:
            _print_json({'file': str(file), 'jobs': jobs,
                         'pending': sum(1 for j in jobs if j.get('status') in PENDING_STATUSES)})
        else:
            if not jobs:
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
