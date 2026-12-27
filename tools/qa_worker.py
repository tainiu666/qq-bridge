#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""QA 常驻 worker：把 YOLO 模型与 numpy/PIL 留在同一个进程里，避免每次质检都重新起 Python、重新加载权重。

用法（一般由 tools/qa.py 自动拉起，也可手动起）：
  <ComfyUI venv python> tools/qa_worker.py

设计：
  - 仅标准库 HTTP 服务（ThreadingHTTPServer），只绑定 127.0.0.1 的临时端口（port 0）；
  - 随机 token，所有端点都要校验（X-QA-Token 头，或 Authorization: Bearer <token>）；
  - 启动后原子写入状态文件（默认 state/qa-worker.json，可用 env QQB_QA_WORKER_FILE 覆盖），
    内容：version/port/pid/token/startedAt/idleMs（时间戳为毫秒）；
  - 空闲超过 QQB_QA_WORKER_IDLE_MIN 分钟（默认 15）自动退出并删除状态文件；
  - 启动时若状态文件里的 worker 健康则直接复用退出（不重复起），用锁文件防多开；
  - /health（GET/POST）、/prescreen、/fish、/sheet、/shutdown（POST，测试/运维优雅退出用）。

端点返回与对应 CLI 的 --json 输出结构一致：
  /prescreen -> detail_prescreen.run(...) 的 report 字典
  /fish      -> fish_check.evaluate(...) 的单图结果字典（等价于 CLI 数组的第一项）
  /sheet     -> {"ok": true, "sheet": <输出路径或 null>, ...}
"""
import atexit
import collections
import copy
import http.client
import json
import os
import secrets
import queue
import signal
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

TOOLS_DIR = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(TOOLS_DIR)
if TOOLS_DIR not in sys.path:
    sys.path.insert(0, TOOLS_DIR)

import detail_prescreen  # noqa: E402  （只依赖标准库，模型延迟加载）

DEFAULT_IDLE_MIN = 15.0
STATE_VERSION = 1
MAX_BODY = 1_048_576
RESULT_CACHE_LIMIT = 128
_CACHE_LOCK = threading.Lock()
_FISH_CACHE = collections.OrderedDict()
_IDENTITY_CACHE = collections.OrderedDict()


def _file_ident(path):
    try:
        st = os.stat(path)
        return (os.path.abspath(path), int(st.st_mtime_ns), int(st.st_size))
    except OSError:
        return None


def _cache_get(cache, key):
    if key is None:
        return None
    with _CACHE_LOCK:
        value = cache.get(key)
        if value is not None:
            cache.move_to_end(key)
            return copy.deepcopy(value)
    return None


def _cache_put(cache, key, value):
    if key is None:
        return
    with _CACHE_LOCK:
        cache[key] = copy.deepcopy(value)
        cache.move_to_end(key)
        while len(cache) > RESULT_CACHE_LIMIT:
            cache.popitem(last=False)


def worker_file():
    """状态文件路径：env QQB_QA_WORKER_FILE 优先，默认 state/qa-worker.json。"""
    return os.environ.get("QQB_QA_WORKER_FILE") or os.path.join(ROOT, "state", "qa-worker.json")


def idle_ms():
    raw = os.environ.get("QQB_QA_WORKER_IDLE_MIN")
    try:
        minutes = float(raw) if raw not in (None, "") else DEFAULT_IDLE_MIN
    except (TypeError, ValueError):
        minutes = DEFAULT_IDLE_MIN
    if minutes <= 0:
        minutes = DEFAULT_IDLE_MIN
    return max(1, int(minutes * 60 * 1000))


def read_json(path):
    try:
        with open(path, encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, dict) else None
    except Exception:
        return None


def atomic_write_json(path, data):
    parent = os.path.dirname(os.path.abspath(path)) or "."
    os.makedirs(parent, exist_ok=True)
    tmp = "%s.%d.tmp" % (path, os.getpid())
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False)
        f.flush()
        try:
            os.fsync(f.fileno())
        except Exception:
            pass
    os.replace(tmp, path)


def pid_alive(pid):
    """进程是否还活着。Windows 上 os.kill(pid, 0) 会真的杀进程，必须用 kernel32 查询。"""
    try:
        pid = int(pid)
    except (TypeError, ValueError):
        return False
    if pid <= 0:
        return False
    if os.name == "nt":
        try:
            import ctypes
            PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
            kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
            kernel32.OpenProcess.restype = ctypes.c_void_p
            handle = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
            if not handle:
                return ctypes.get_last_error() != 87  # ERROR_INVALID_PARAMETER for a missing PID
            handle = ctypes.c_void_p(handle)
            try:
                code = ctypes.c_ulong()
                ok = kernel32.GetExitCodeProcess(handle, ctypes.byref(code))
                return bool(ok) and code.value == 259  # STILL_ACTIVE
            finally:
                kernel32.CloseHandle(handle)
        except Exception:
            return False
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


def http_call(port, token, path, payload=None, timeout=1.0):
    conn = None
    try:
        conn = http.client.HTTPConnection("127.0.0.1", int(port), timeout=timeout)
        body = json.dumps(payload or {}, ensure_ascii=False).encode("utf-8")
        headers = {"Content-Type": "application/json", "X-QA-Token": str(token)}
        conn.request("POST", path, body, headers)
        resp = conn.getresponse()
        raw = resp.read()
        if resp.status != 200:
            return None
        return json.loads(raw.decode("utf-8"))
    except Exception:
        return None
    finally:
        if conn is not None:
            try:
                conn.close()
            except Exception:
                pass


def healthy_state(state, timeout=1.0):
    if not isinstance(state, dict):
        return False
    port = state.get("port")
    token = state.get("token")
    if not isinstance(port, int) or not token:
        return False
    data = http_call(port, token, "/health", {}, timeout=timeout)
    return isinstance(data, dict) and data.get("ok") is True


def _remove_state(path, token):
    """只删自己的状态文件：若已被更新的 worker 覆盖，不能误删。"""
    try:
        cur = read_json(path)
        if cur is None or cur.get("token") == token:
            os.unlink(path)
    except FileNotFoundError:
        pass
    except Exception:
        pass


def _remove_lock(path, pid):
    try:
        with open(path, encoding="utf-8") as f:
            raw = f.read().strip()
        if raw == str(pid) or not raw:
            os.unlink(path)
    except FileNotFoundError:
        pass
    except Exception:
        pass


class SheetPool:
    """Lease a private interpreter per active request. Reap both on server exit."""
    def __init__(self):
        self.idle = queue.LifoQueue()
        self.children = set()
        self.lock = threading.Lock()
        self.closed = False

    def _discard(self, child):
        with self.lock:
            self.children.discard(child)
        if child.poll() is None:
            child.kill()
        child.wait(timeout=3)
        child.stdin.close()
        child.stdout.close()

    def close(self):
        with self.lock:
            self.closed = True
            children = list(self.children)
        for child in children:
            try:
                self._discard(child)
            except (OSError, subprocess.TimeoutExpired):
                pass

    def render(self, cmd, timeout=150):
        with self.lock:
            if self.closed:
                raise RuntimeError("sheet pool closed")
            try:
                child = self.idle.get_nowait()
            except queue.Empty:
                child = subprocess.Popen(cmd[:2] + ["--worker"], stdin=subprocess.PIPE,
                                         stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                         creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
                self.children.add(child)
        expired = threading.Event()

        def stop():
            expired.set()
            child.kill()

        timer = threading.Timer(timeout, stop)
        timer.start()
        try:
            try:
                child.stdin.write((json.dumps(cmd[2:]) + "\n").encode("ascii"))
                child.stdin.flush()
                reply = json.loads(child.stdout.readline(4096))
                if not isinstance(reply, dict) or type(reply.get("returncode")) is not int:
                    raise ValueError("unexpected sheet response")
            finally:
                timer.cancel()
                timer.join()
            if expired.is_set():
                raise TimeoutError("sheet worker timeout")
        except Exception:
            self._discard(child)
            if expired.is_set():
                raise TimeoutError("sheet worker timeout")
            raise
        self.idle.put(child)
        return reply


class QAServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, addr, handler, token, started_at, idle_ms_value):
        super().__init__(addr, handler)
        self.token = token
        self.started_at = started_at
        self.idle_ms = idle_ms_value
        self.last_active = time.time()
        self.sheet_slots = threading.BoundedSemaphore(2)
        self.sheets = SheetPool()
        self.active_requests = 0
        self.stop_requested = False


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "QQBQAWorker/1"

    def log_message(self, fmt, *args):
        # 默认安静，避免拖慢请求；排障时用 QQB_QA_WORKER_LOG 把 stderr 重定向到文件
        pass

    def _send(self, code, obj):
        raw = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Connection", "close")
        self.end_headers()
        try:
            self.wfile.write(raw)
            self.wfile.flush()
        except Exception:
            pass

    def _client_ok(self):
        host = self.client_address[0] if self.client_address else ""
        return host in ("127.0.0.1", "::1", "::ffff:127.0.0.1")

    def _token_ok(self):
        supplied = self.headers.get("X-QA-Token") or ""
        auth = self.headers.get("Authorization") or ""
        if not supplied and auth.lower().startswith("bearer "):
            supplied = auth[7:].strip()
        expected = str(getattr(self.server, "token", ""))
        return bool(supplied) and bool(expected) and secrets.compare_digest(str(supplied), expected)

    def _read_json(self):
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except (TypeError, ValueError):
            length = 0
        if length <= 0:
            return {}
        if length > MAX_BODY:
            raise ValueError("请求体过大")
        raw = self.rfile.read(length)
        if not raw:
            return {}
        data = json.loads(raw.decode("utf-8"))
        return data if isinstance(data, dict) else {}

    def _touch(self):
        self.server.last_active = time.time()

    def do_GET(self):
        self._dispatch("GET")

    def do_POST(self):
        self._dispatch("POST")

    def _dispatch(self, method):
        if not self._client_ok():
            self._send(403, {"ok": False, "error": "forbidden"})
            return
        path = (self.path or "/").split("?", 1)[0]
        if not self._token_ok():
            self._send(401, {"ok": False, "error": "unauthorized"})
            return
        self._touch()
        self.server.active_requests += 1
        try:
            if path == "/health":
                self._send(200, {
                    "ok": True,
                    "pid": os.getpid(),
                    "port": self.server.server_address[1],
                    "startedAt": self.server.started_at,
                    "idleMs": self.server.idle_ms,
                    "models": detail_prescreen.cached_models(),
                    "now": int(time.time() * 1000),
                })
            elif path == "/prescreen":
                if method != "POST":
                    self._send(405, {"ok": False, "error": "POST only"})
                    return
                self._handle_prescreen()
            elif path == "/fish":
                if method != "POST":
                    self._send(405, {"ok": False, "error": "POST only"})
                    return
                self._handle_fish()
            elif path == "/identity":
                if method != "POST":
                    self._send(405, {"ok": False, "error": "POST only"})
                    return
                self._handle_identity()
            elif path == "/sheet":
                if method != "POST":
                    self._send(405, {"ok": False, "error": "POST only"})
                    return
                self._handle_sheet()
            elif path == "/shutdown":
                if method != "POST":
                    self._send(405, {"ok": False, "error": "POST only"})
                    return
                self.server.stop_requested = True
                self._send(200, {"ok": True, "pid": os.getpid(), "stopping": True})
                threading.Thread(target=self.server.shutdown, daemon=True).start()
            else:
                self._send(404, {"ok": False, "error": "not found"})
        except Exception as e:
            self._send(500, {"ok": False, "error": str(e)})
        finally:
            # 请求处理中不算空闲；结束后重置空闲计时，避免长检测刚跑完就被回收
            self.server.active_requests = max(0, self.server.active_requests - 1)
            self.server.last_active = time.time()

    def _handle_prescreen(self):
        body = self._read_json()
        image = body.get("image")
        if not image:
            self._send(400, {"ok": False, "error": "image required"})
            return
        out = body.get("out") or None
        if out:
            out = str(out)
            parent = os.path.dirname(os.path.abspath(out))
            if parent:
                os.makedirs(parent, exist_ok=True)
        try:
            conf = float(body.get("conf", 0.35))
        except (TypeError, ValueError):
            conf = 0.35
        try:
            hand_conf = float(body.get("handConf", body.get("hand_conf", 0.5)))
        except (TypeError, ValueError):
            hand_conf = 0.5
        faces = body.get("faces")
        if isinstance(faces, bool) or not isinstance(faces, int):
            faces = None
        try:
            hands = int(body.get("hands") or 0)
        except (TypeError, ValueError):
            hands = 0
        # detail_prescreen 内部有锁，模型缓存按文件名复用；这里不需要额外锁
        report = detail_prescreen.run(str(image), out=out, conf=conf, hand_conf=hand_conf,
                                      faces=faces, hands=hands)
        self._send(200, report)

    def _handle_fish(self):
        body = self._read_json()
        image = body.get("image")
        if not image:
            self._send(400, {"ok": False, "error": "image required"})
            return
        image = str(image)
        if not os.path.exists(image):
            self._send(200, {"file": image, "error": "not found"})
            return
        import fish_check
        style = body.get("style")
        if style not in (None, "") and style not in fish_check.STYLES:
            style = None
        profile = body.get("profile") or "auto"
        if profile not in ("auto", "real", "anime"):
            profile = "auto"
        ignore_size = bool(body.get("ignoreSize"))
        key = (_file_ident(image), style or None, profile, ignore_size)
        cached = _cache_get(_FISH_CACHE, key if key[0] else None)
        if cached is not None:
            self._send(200, cached)
            return
        try:
            res = fish_check.evaluate(image, style or None, ignore_size, profile)
        except Exception as e:
            res = {"file": image, "error": str(e)}
        if key[0] and not res.get("error"):
            _cache_put(_FISH_CACHE, key, res)
        self._send(200, res)

    def _handle_identity(self):
        body = self._read_json()
        src, gen = body.get("src"), body.get("gen")
        if not src or not gen:
            self._send(400, {"ok": False, "error": "src and gen required"})
            return
        src, gen = str(src), str(gen)
        if not os.path.isfile(src) or not os.path.isfile(gen):
            self._send(200, {"available": False, "backend": "none", "identity": None,
                             "verdict": "UNKNOWN", "reasons": ["图片不存在"], "note": "图片不存在"})
            return
        fallback = body.get("fallback") or os.environ.get("QQB_FACE_FALLBACK", "center")
        if fallback not in ("center", "whole"):
            fallback = "center"
        face_model = body.get("faceModel") or None
        hand_probe = bool(body.get("handProbe"))
        hand_model = body.get("handModel") or None
        try:
            conf = float(body.get("conf", 0.35))
        except (TypeError, ValueError):
            conf = 0.35
        try:
            hand_conf = float(body.get("handConf", 0.5))
        except (TypeError, ValueError):
            hand_conf = 0.5
        key = (_file_ident(src), _file_ident(gen), fallback, face_model, conf,
               hand_probe, hand_model, hand_conf)
        cached = _cache_get(_IDENTITY_CACHE, key if key[0] and key[1] else None)
        if cached is not None:
            self._send(200, cached)
            return
        try:
            import identity_check
            report = identity_check.evaluate(src, gen, face_model=face_model,
                                             fallback=fallback, conf=conf)
            if hand_probe:
                report["hand_probe"] = identity_check.probe_hands(
                    src, gen, hand_model=hand_model, conf=conf, hand_conf=hand_conf)
            res = report
        except Exception as e:
            res = {"available": False, "backend": "none", "identity": None,
                   "verdict": "UNKNOWN", "reasons": ["identity worker error: %s" % str(e)[:200]],
                   "note": "identity worker error: %s" % str(e)[:200]}
        if key[0] and key[1] and not res.get("error"):
            _cache_put(_IDENTITY_CACHE, key, res)
        self._send(200, res)

    def _handle_sheet(self):
        body = self._read_json()
        image = body.get("image")
        out = body.get("out")
        if not image or not out:
            self._send(400, {"ok": False, "error": "image and out required"})
            return
        out = str(out)
        parent = os.path.dirname(os.path.abspath(out))
        if parent:
            os.makedirs(parent, exist_ok=True)
        cmd = [sys.executable, os.path.join(TOOLS_DIR, "audit_sheet.py"), str(image), "--out=" + out]
        if body.get("handoff"):
            cmd.append("--center")
        for option, key in (("--hands=", "hands"), ("--face-boxes=", "faces")):
            boxes = []
            for det in body.get(key) or []:
                b = det.get("box") if isinstance(det, dict) else det
                if b and len(b) == 4:
                    boxes.append(",".join(str(int(v)) for v in b))
            if boxes:
                cmd.append(option + ";".join(boxes[:4]))
        if not self.server.sheet_slots.acquire(timeout=15):
            self._send(200, {"ok": False, "sheet": None, "busy": True, "error": "sheet busy"})
            return
        try:
            self._render_sheet(cmd, out)
        finally:
            self.server.sheet_slots.release()

    def _render_sheet(self, cmd, out):
        if os.environ.get("QQB_QA_SHEET_POOL", "1") != "0":
            try:
                result = self.server.sheets.render(cmd)
            except TimeoutError:
                self._send(200, {"ok": False, "busy": True, "sheet": None, "error": "sheet timeout"})
                return
            except (OSError, ValueError, subprocess.SubprocessError):
                # Older CLI or a dead interpreter. Rebuild using the legacy path.
                pass
            else:
                ok = result["returncode"] == 0 and os.path.isfile(out)
                self._send(200, {"ok": True, "sheet": out if ok else None, **result})
                return
        try:
            r = subprocess.run(cmd, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0), capture_output=True, text=True, timeout=300,
                               encoding="utf-8", errors="replace")
            ok = r.returncode == 0 and os.path.exists(out)
            self._send(200, {"ok": True, "sheet": out if ok else None,
                             "returncode": r.returncode,
                             "error": None if ok else ((r.stderr or r.stdout or "")[:200] or None)})
        except Exception as e:
            self._send(200, {"ok": True, "sheet": None, "error": str(e)[:200]})


def _watchdog(server, state_path, token):
    while not server.stop_requested:
        idle_s = max(0.05, server.idle_ms / 1000.0)
        if getattr(server, "active_requests", 0) > 0:
            time.sleep(0.2)
            continue
        remaining = idle_s - (time.time() - server.last_active)
        if remaining <= 0:
            _remove_state(state_path, token)
            try:
                server.shutdown()
            except Exception:
                pass
            return
        time.sleep(min(0.5, max(0.05, remaining)))


def _acquire_lock(lock_path, state_path, wait_seconds=6.0):
    """返回 'ok' | 'reuse' | 'busy'。用 O_EXCL 锁文件防多开；已有健康 worker 则复用。"""
    deadline = time.time() + wait_seconds
    while time.time() < deadline:
        try:
            fd = os.open(lock_path, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
            try:
                os.write(fd, str(os.getpid()).encode("ascii"))
            finally:
                os.close(fd)
            return "ok"
        except FileExistsError:
            if healthy_state(read_json(state_path), timeout=0.6):
                return "reuse"
            raw = ""
            try:
                with open(lock_path, encoding="utf-8") as f:
                    raw = f.read().strip()
            except FileNotFoundError:
                continue
            except Exception:
                raw = ""
            if raw and not pid_alive(raw):
                try:
                    os.unlink(lock_path)
                except OSError:
                    pass
                continue
            try:
                age = time.time() - os.path.getmtime(lock_path)
            except OSError:
                continue
            if age > 30:
                try:
                    os.unlink(lock_path)
                except OSError:
                    pass
                continue
            time.sleep(0.15)
        except OSError:
            return "busy"
    return "busy"


def run():
    state_path = worker_file()
    parent = os.path.dirname(os.path.abspath(state_path)) or "."
    os.makedirs(parent, exist_ok=True)
    lock_path = state_path + ".lock"
    outcome = _acquire_lock(lock_path, state_path)
    if outcome != "ok":
        # 'reuse'：已有健康 worker；'busy'：别的进程正在起。都直接退出，调用方用健康检查等它。
        return 0

    token = secrets.token_hex(24)
    owned = {"state": False, "lock": False}
    server = None

    def cleanup():
        if server is not None:
            try:
                server.server_close()
                server.sheets.close()
            except Exception:
                pass
        if owned["state"]:
            _remove_state(state_path, token)
            owned["state"] = False
        if owned["lock"]:
            _remove_lock(lock_path, os.getpid())
            owned["lock"] = False

    atexit.register(cleanup)
    try:
        server = QAServer(("127.0.0.1", 0), Handler, token,
                          int(time.time() * 1000), idle_ms())
        port = server.server_address[1]
        atomic_write_json(state_path, {
            "version": STATE_VERSION,
            "port": port,
            "pid": os.getpid(),
            "token": token,
            "startedAt": server.started_at,
            "idleMs": server.idle_ms,
        })
        owned["state"] = True
        owned["lock"] = True

        def _sig(signum, frame):
            server.stop_requested = True
            threading.Thread(target=server.shutdown, daemon=True).start()

        for sig in (getattr(signal, "SIGTERM", None), getattr(signal, "SIGINT", None)):
            if sig is not None:
                try:
                    signal.signal(sig, _sig)
                except Exception:
                    pass
        threading.Thread(target=_watchdog, args=(server, state_path, token), daemon=True).start()
        server.serve_forever(poll_interval=0.2)
    finally:
        cleanup()
    return 0


if __name__ == "__main__":
    sys.exit(run())
