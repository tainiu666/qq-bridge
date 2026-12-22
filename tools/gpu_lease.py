#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""GPU 租约（state/gpu-lease.json）Python 客户端，协议与 src/gpu-lease.js 完全一致。

同一张 JSON（{holder, note, at[, ttlMs]}）、同一把互斥锁（租约文件 + '.lock'）、
同样的临时文件 + 原子替换；租约有效期：sing 15 分钟、draw 默认 10 分钟
（QQB_DRAW_LEASE_TTL_MS 可覆盖）、tts starting 用 BOOT_WAIT_MS（GSV_BOOT_WAIT_MS，
默认 90000ms）。所有写 / 换 / 删都在锁内做「读—判—改」。

CLI 示例（默认 <repo>/state/gpu-lease.json；优先 --file，其次 --root，再次环境变量
QQB_GPU_LEASE_FILE）：
  python tools/gpu_lease.py status
  python tools/gpu_lease.py acquire draw --note comfy-flow --wait 60 --ttl 600
  python tools/gpu_lease.py renew draw --note comfy-flow
  python tools/gpu_lease.py release draw --note done
"""
import argparse
import contextlib
import json
import math
import os
import sys
import time
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_LEASE_FILE = REPO_ROOT / 'state' / 'gpu-lease.json'

SING_LEASE_TTL_MS = 15 * 60 * 1000
LEASE_LOCK_STALE_MS = 5000
LOCK_SPIN_S = 0.008
DRAW_POLL_S = 0.2


def _env_positive_ms(name, default):
    raw = os.environ.get(name)
    try:
        val = float(raw)
        if math.isfinite(val) and val > 0:
            return int(val) if val.is_integer() else val
    except (TypeError, ValueError):
        pass
    return default


BOOT_WAIT_MS = _env_positive_ms('GSV_BOOT_WAIT_MS', 90000)
DRAW_LEASE_TTL_MS = _env_positive_ms('QQB_DRAW_LEASE_TTL_MS', 10 * 60 * 1000)


def now_ms():
    return int(time.time() * 1000)


def _num(value):
    if isinstance(value, bool) or value is None:
        return None
    try:
        num = float(value)
    except (TypeError, ValueError):
        return None
    return num if math.isfinite(num) else None


def resolve_lease_file(file_arg=None, root_arg=None):
    if file_arg:
        return Path(file_arg).expanduser().resolve()
    if root_arg:
        return Path(root_arg).expanduser().resolve() / 'state' / 'gpu-lease.json'
    env_file = os.environ.get('QQB_GPU_LEASE_FILE')
    if env_file:
        return Path(env_file).expanduser().resolve()
    return DEFAULT_LEASE_FILE


def read_lease(file=DEFAULT_LEASE_FILE):
    """与 JS 一致，近期损坏或不可读不抢占，损坏超过默认画图 TTL 可恢复。"""
    unknown = {'holder': 'unknown', 'note': 'unreadable'}
    try:
        lease = json.loads(Path(file).read_text(encoding='utf-8-sig'))
        if (isinstance(lease, dict) and lease.get('holder') in ('draw', 'sing', 'tts')
                and (_num(lease.get('at')) or 0) > 0):
            return lease
    except FileNotFoundError:
        return None
    except OSError:
        return unknown
    except ValueError:
        pass
    try:
        return unknown if now_ms() - Path(file).stat().st_mtime * 1000 < DRAW_LEASE_TTL_MS else None
    except OSError:
        return unknown



def _atomic_write_json(path, record):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = Path(str(path) + '.' + str(os.getpid()) + '.tmp')
    try:
        tmp.write_text(json.dumps(record, ensure_ascii=False, separators=(',', ':')), encoding='utf-8')
        os.replace(str(tmp), str(path))
    finally:
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            pass


def store_lease(file, holder, note, ttl_ms=None):
    record = {'holder': holder, 'note': note, 'at': now_ms()}
    ttl = _num(ttl_ms)
    if ttl is not None and ttl > 0:
        record['ttlMs'] = int(ttl) if float(ttl).is_integer() else ttl
    _atomic_write_json(file, record)


@contextlib.contextmanager
def lease_lock(file=DEFAULT_LEASE_FILE, timeout_ms=500):
    """跨进程互斥锁：os.open(O_CREAT|O_EXCL)，超过 5 秒的陈旧锁直接破掉。"""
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
                if now_ms() - int(os.stat(str(lock)).st_mtime * 1000) > LEASE_LOCK_STALE_MS:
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


def is_active_sing_lease(lease, now=None):
    if not isinstance(lease, dict) or lease.get('holder') != 'sing':
        return False
    at = _num(lease.get('at'))
    if at is None or at <= 0:
        return False
    current = now_ms() if now is None else now
    return current - at < SING_LEASE_TTL_MS


def is_starting_tts_lease(lease, now=None):
    if not isinstance(lease, dict) or lease.get('holder') != 'tts' or lease.get('note') != 'starting':
        return False
    at = _num(lease.get('at'))
    if at is None or at <= 0:
        return False
    current = now_ms() if now is None else now
    return current >= at and current - at < BOOT_WAIT_MS


def is_active_tts_lease(lease, now=None):
    if not isinstance(lease, dict) or lease.get('holder') != 'tts':
        return False
    if lease.get('note') == 'starting':
        return is_starting_tts_lease(lease, now)
    at = _num(lease.get('at'))
    return at is not None and at > 0


def is_active_draw_lease(lease, now=None):
    if not isinstance(lease, dict) or lease.get('holder') != 'draw':
        return False
    at = _num(lease.get('at'))
    if at is None or at <= 0:
        return False
    custom = _num(lease.get('ttlMs'))
    ttl = custom if custom is not None and custom > 0 else DRAW_LEASE_TTL_MS
    current = now_ms() if now is None else now
    return current - at < ttl


def can_release_lease(lease, expected_holder='', now=None):
    if isinstance(lease, dict) and lease.get('holder') == 'unknown':
        return False
    if not isinstance(lease, dict) or not lease.get('holder'):
        return False
    expected = str(expected_holder or '')
    if expected and lease.get('holder') != expected:
        return False
    if expected != 'sing' and is_active_sing_lease(lease, now):
        return False
    if expected != 'draw' and is_active_draw_lease(lease, now):
        return False
    if is_starting_tts_lease(lease, now):
        return False
    return True


def write_lease(holder, note='', file=DEFAULT_LEASE_FILE, ttl_ms=None):
    """通用写入：遵守与 JS 相同的互斥规则（draw 活跃时非 draw 不能覆盖）。"""
    if not holder:
        return release_lease('', note, file)
    with lease_lock(file) as ok:
        if not ok:
            return False
        cur = read_lease(file)
        if cur and cur.get('holder') == 'unknown':
            return False
        if holder != 'draw' and is_active_draw_lease(cur):
            return False
        if holder == 'draw' and (is_active_sing_lease(cur) or is_active_tts_lease(cur)):
            return False
        if holder != 'sing' and is_active_sing_lease(cur):
            return False
        if holder == 'sing' and is_starting_tts_lease(cur):
            return False
        if holder == 'draw':
            ttl = ttl_ms if ttl_ms is not None else (cur.get('ttlMs') if isinstance(cur, dict) and cur.get('holder') == 'draw' else None)
        else:
            ttl = None
        store_lease(file, holder, note, ttl)
        return True


def release_lease(expected_holder, note='', file=DEFAULT_LEASE_FILE, expected_note=None):
    with lease_lock(file) as ok:
        if not ok:
            return False
        cur = read_lease(file)
        if not can_release_lease(cur, expected_holder):
            return False
        if expected_note is not None and cur.get('note') != expected_note:
            return False
        try:
            Path(file).unlink()
        except FileNotFoundError:
            pass
        except OSError:
            return False
        return True


def renew_lease(holder, note=None, file=DEFAULT_LEASE_FILE, ttl_ms=None, expected_note=None):
    with lease_lock(file) as ok:
        if not ok:
            return False
        cur = read_lease(file)
        if not isinstance(cur, dict) or cur.get('holder') != holder:
            return False
        if expected_note is not None and cur.get('note') != expected_note:
            return False
        if holder == 'sing':
            active = is_active_sing_lease(cur)
        elif holder == 'draw':
            active = is_active_draw_lease(cur)
        elif holder == 'tts':
            active = is_active_tts_lease(cur)
        else:
            active = False
        if not active:
            return False
        if holder == 'draw':
            ttl = ttl_ms if ttl_ms is not None else cur.get('ttlMs')
        else:
            ttl = None
        keep_note = note if note else (cur.get('note') or '')
        store_lease(file, holder, keep_note, ttl)
        return True


def clear_reclaimable_lease(reason='', file=DEFAULT_LEASE_FILE):
    lease = read_lease(file)
    if not isinstance(lease, dict) or not lease.get('holder'):
        return {'cleared': False, 'holder': '', 'kept': False}
    if lease.get('holder') == 'unknown' or is_active_sing_lease(lease) or is_active_draw_lease(lease) or is_starting_tts_lease(lease):
        return {'cleared': False, 'holder': lease.get('holder', ''), 'kept': True}
    with lease_lock(file) as ok:
        if not ok:
            return {'cleared': False, 'holder': lease.get('holder', ''), 'kept': False}
        cur = read_lease(file)
        if not isinstance(cur, dict) or not cur.get('holder'):
            return {'cleared': False, 'holder': '', 'kept': False}
        if (cur.get('holder') != lease.get('holder') or cur.get('at') != lease.get('at')
                or cur.get('note') != lease.get('note') or is_active_sing_lease(cur)
                or is_starting_tts_lease(cur) or is_active_draw_lease(cur)):
            return {'cleared': False, 'holder': cur.get('holder', ''), 'kept': True}
        try:
            Path(file).unlink()
        except OSError:
            return {'cleared': False, 'holder': cur.get('holder', ''), 'kept': False}
        return {'cleared': True, 'holder': cur.get('holder', ''), 'kept': False}


def claim_draw_lease(note='draw', wait_ms=0, ttl_ms=None, file=DEFAULT_LEASE_FILE):
    """申请画图租约；活跃 sing / 活跃或启动中 tts / 活跃 draw 都会让路等待，
    最多等 wait_ms 毫秒，超时返回 False（不抛异常）。"""
    deadline = now_ms() + max(0.0, float(wait_ms or 0))
    while True:
        with lease_lock(file) as ok:
            if ok:
                cur = read_lease(file)
                if not ((cur and cur.get('holder') == 'unknown') or is_active_sing_lease(cur) or is_active_tts_lease(cur) or is_active_draw_lease(cur)):
                    store_lease(file, 'draw', note, ttl_ms)
                    return True
        left = deadline - now_ms()
        if left <= 0:
            return False
        time.sleep(min(DRAW_POLL_S, left / 1000.0))


def release_draw_lease(note='', file=DEFAULT_LEASE_FILE, expected_note=None):
    return release_lease('draw', note, file, expected_note=expected_note)


def _extract_path_args(argv):
    file_arg = None
    root_arg = None
    rest = []
    i = 0
    while i < len(argv):
        arg = argv[i]
        if arg == '--file':
            if i + 1 >= len(argv):
                raise SystemExit('--file 缺少路径参数')
            file_arg = argv[i + 1]
            i += 2
        elif arg.startswith('--file='):
            file_arg = arg.split('=', 1)[1]
            i += 1
        elif arg == '--root':
            if i + 1 >= len(argv):
                raise SystemExit('--root 缺少目录参数')
            root_arg = argv[i + 1]
            i += 2
        elif arg.startswith('--root='):
            root_arg = arg.split('=', 1)[1]
            i += 1
        else:
            rest.append(arg)
            i += 1
    return file_arg, root_arg, rest


def _print_json(payload):
    print(json.dumps(payload, ensure_ascii=False))


def main(argv=None):
    try:
        sys.stdout.reconfigure(encoding='utf-8')
    except Exception:
        pass
    raw = list(sys.argv[1:] if argv is None else argv)
    file_arg, root_arg, rest = _extract_path_args(raw)
    parser = argparse.ArgumentParser(description='GPU 租约客户端（与 src/gpu-lease.js 协议一致）')
    sub = parser.add_subparsers(dest='command', required=True)
    sub.add_parser('status', help='打印当前租约与活跃判定 JSON')
    p_acq = sub.add_parser('acquire', help='申请租约（画图）')
    p_acq.add_argument('holder', choices=['draw'])
    p_acq.add_argument('--note', default=None)
    p_acq.add_argument('--wait', type=float, default=0.0, help='最多等待秒数（默认 0，不等）')
    p_acq.add_argument('--ttl', type=float, default=None, help='自定义租约有效期秒数')
    p_renew = sub.add_parser('renew', help='续租当前 holder（仅未过期时）')
    p_renew.add_argument('holder', choices=['draw', 'sing', 'tts'])
    p_renew.add_argument('--note', default=None)
    p_renew.add_argument('--ttl', type=float, default=None)
    p_rel = sub.add_parser('release', help='只释放自己的 holder')
    p_rel.add_argument('holder', choices=['draw', 'sing', 'tts'])
    p_rel.add_argument('--note', default=None)
    args = parser.parse_args(rest)
    file = resolve_lease_file(file_arg, root_arg)

    if args.command == 'status':
        lease = read_lease(file)
        _print_json({
            'file': str(file),
            'lease': lease,
            'active': {
                'sing': is_active_sing_lease(lease),
                'draw': is_active_draw_lease(lease),
                'ttsStarting': is_starting_tts_lease(lease),
                'tts': is_active_tts_lease(lease),
            },
        })
        return 0

    if args.command == 'acquire':
        note = args.note if args.note is not None else 'draw'
        ttl_ms = None
        if args.ttl is not None:
            ttl_ms = int(round(args.ttl * 1000)) if args.ttl > 0 else None
        ok = claim_draw_lease(note=note, wait_ms=max(0.0, args.wait) * 1000.0, ttl_ms=ttl_ms, file=file)
        _print_json({'ok': ok, 'holder': 'draw', 'note': note, 'file': str(file), 'lease': read_lease(file)})
        return 0 if ok else 1

    if args.command == 'renew':
        ttl_ms = None
        if args.ttl is not None:
            ttl_ms = int(round(args.ttl * 1000)) if args.ttl > 0 else None
        ok = renew_lease(args.holder, note=args.note, file=file, ttl_ms=ttl_ms)
        _print_json({'ok': ok, 'holder': args.holder, 'file': str(file), 'lease': read_lease(file)})
        return 0 if ok else 1

    if args.command == 'release':
        note = args.note if args.note is not None else (args.holder + '-done')
        ok = release_lease(args.holder, note, file)
        _print_json({'ok': ok, 'holder': args.holder, 'note': note, 'file': str(file), 'lease': read_lease(file)})
        return 0 if ok else 1

    return 2


if __name__ == '__main__':
    sys.exit(main())
