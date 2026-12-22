# -*- coding: utf-8 -*-
r"""姿势素材补齐：缺的深度图 / OpenPose 骨架图交给 ComfyUI 预处理器生成。

约定：
  输入  refs/wardrobe/<stem>.png  姿势线稿（软链目标 F:\ai\originals）
  输出  --kind depth     -> refs/depth/<stem>.png
        --kind openpose  -> refs/openpose/<stem>.png
  --list / --dry-run 完全离线，不连 ComfyUI、不写文件。
  真正补齐只走 ComfyUI HTTP API：/object_info 探测预处理器节点，上传线稿，提交
  LoadImage -> 预处理器 -> SaveImage 的最小图，轮询 /history 后 /view 下载落盘。
  不加载底模/LoRA，不联网下载模型；ComfyUI 没跑或缺预处理器节点时非零退出并说明缺什么。

用法：
  python tools/pose_fill.py --list
  python tools/pose_fill.py --dry-run --kind depth --limit 10
  python tools/pose_fill.py --kind both --limit 50
  python tools/pose_fill.py --kind openpose --force --limit 5
  python tools/pose_fill.py --kind depth --comfy-url http://127.0.0.1:8188
"""
import argparse
import hashlib
import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
REF = os.path.join(ROOT, "refs")
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from refs import depth_path, missing_pose_assets, openpose_path, pose_stems

# 姿势线稿命名：full_single/full_sexy/upper80v2/pair60_P###_{front,side,diag,low,high}.png
POSE_RE = re.compile(r"^(?:full_single|full_sexy|upper80v2|pair60)_P\d+_(?:front|side|diag|low|high)$", re.I)

# 预处理器节点候选（按优先级）：controlnet_aux 常见类名/别名，先匹配到的就用。
PREPROCESSORS = {
    "depth": (
        "DepthAnythingV2Preprocessor",
        "DepthAnythingPreprocessor",
        "Zoe_DepthAnythingPreprocessor",
        "MiDaS-DepthMapPreprocessor",
        "Zoe-DepthMapPreprocessor",
        "LeReS-DepthMapPreprocessor",
        "Metric3DPreprocessor",
    ),
    "openpose": (
        "OpenposePreprocessor",
        "OpenPosePreprocessor",
        "DWPreprocessor",
        "DWPosePreprocessor",
        "DWPose_Preprocessor",
    ),
}


class ComfyError(RuntimeError):
    pass


def load_items(ref_root):
    """读 refs/wardrobe_index.json 的 items；缺失或损坏返回空列表，由调用方回退扫描。"""
    path = os.path.join(ref_root, "wardrobe_index.json")
    try:
        with open(path, encoding="utf-8") as f:
            data = json.load(f)
    except (OSError, ValueError):
        return []
    items = data.get("items") if isinstance(data, dict) else data
    return items if isinstance(items, list) else []


def scan_pose_stems(ref_root):
    """兜底枚举：扫描 refs/wardrobe 姿势文件与 refs/depth（不跟随子目录软链）。"""
    stems = set()
    wdir = os.path.join(ref_root, "wardrobe")
    if os.path.isdir(wdir):
        real = os.path.realpath(wdir)
        for dp, dns, fns in os.walk(real, followlinks=False):
            dns[:] = [d for d in dns if not d.startswith(".") and not os.path.islink(os.path.join(dp, d))]
            for fn in fns:
                stem, ext = os.path.splitext(fn)
                if ext.lower() == ".png" and POSE_RE.match(stem):
                    stems.add(stem)
    ddir = os.path.join(ref_root, "depth")
    if os.path.isdir(ddir):
        try:
            names = os.listdir(ddir)
        except OSError:
            names = []
        for fn in names:
            stem, ext = os.path.splitext(fn)
            if ext.lower() == ".png" and POSE_RE.match(stem):
                stems.add(stem)
    return stems


def enumerate_pose_stems(ref_root):
    """姿势 stem = 索引里的姿势条目 ∪ 磁盘上符合 POSE_RE 的姿势文件。

    索引只收录了一部分时（新增线稿未重新建索引、索引陈旧），磁盘扫描仍会补上
    缺项；扫描结果继续经过 POSE_RE 过滤，非姿势图片不会进入计划。
    """
    indexed = set(pose_stems(load_items(ref_root)))
    return sorted(indexed | scan_pose_stems(ref_root))


def source_path(ref_root, stem):
    """线稿源文件：refs/wardrobe/<stem>.png；不存在返回 None。"""
    p = os.path.join(ref_root, "wardrobe", stem + ".png")
    return p if os.path.isfile(p) else None


def plan_fill(ref_root, kinds=("depth", "openpose"), force=False):
    """纯函数：返回 (全部姿势 stems, {kind: {missing, ready, missing_source}})。"""
    stems = enumerate_pose_stems(ref_root)
    need = missing_pose_assets(stems, ref_root, kinds, force=force)
    plan = {}
    for kind in kinds:
        ready, missing_source = [], []
        for stem in need[kind]:
            (ready if source_path(ref_root, stem) else missing_source).append(stem)
        plan[kind] = {"missing": need[kind], "ready": ready, "missing_source": missing_source}
    return stems, plan


def normalize_url(url):
    """--comfy-url 默认读 env COMFY_URL，再退到 http://127.0.0.1:8188；无协议自动补 http://。"""
    url = (url or os.environ.get("COMFY_URL") or "http://127.0.0.1:8188").strip()
    if "://" not in url:
        url = "http://" + url
    return url.rstrip("/")


def _read_http(req, timeout, label):
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.read()
    except urllib.error.HTTPError as e:
        detail = ""
        try:
            detail = e.read().decode("utf-8", "replace")[:600]
        except Exception:
            pass
        raise ComfyError("ComfyUI %s -> HTTP %s %s" % (label, e.code, detail))
    except (urllib.error.URLError, OSError) as e:
        raise ComfyError("连不上 ComfyUI（%s）：%s" % (req.full_url, getattr(e, "reason", e)))


def http_json(comfy_url, path, payload=None, timeout=30):
    url = comfy_url.rstrip("/") + path
    data = None
    headers = {"Accept": "application/json"}
    if payload is not None:
        data = json.dumps(payload).encode("utf-8")
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=headers, method="POST" if data is not None else "GET")
    raw = _read_http(req, timeout, "%s %s" % ("POST" if data is not None else "GET", path))
    if not raw:
        return {}
    try:
        return json.loads(raw.decode("utf-8", "replace"))
    except ValueError as e:
        raise ComfyError("ComfyUI %s 返回非 JSON：%s" % (path, e))


def probe_nodes(comfy_url, timeout=15):
    info = http_json(comfy_url, "/object_info", timeout=timeout)
    if not isinstance(info, dict):
        raise ComfyError("ComfyUI /object_info 返回结构异常")
    return info


def choose_preprocessor(info, kind):
    """按优先级选可用预处理器：节点存在且必填参数都能自动填值才采用。

    节点存在但必填参数无法满足（如模型下拉选项为空、无默认值）时跳过该候选，
    继续尝试下一个；全部不可用返回 (None, 试过的候选列表)。
    """
    tried = []
    for name in PREPROCESSORS.get(kind, ()):
        tried.append(name)
        if not isinstance(info, dict) or name not in info:
            continue
        node_def = info[name]
        try:
            build_preprocessor_inputs(node_def, kind, ["0", 0])
        except ComfyError:
            continue
        return name, node_def
    return None, tried


def _input_value(spec, required):
    """从 /object_info 的输入定义取一个可用的值；取不到返回 (None, False)。"""
    if not isinstance(spec, list) or not spec:
        return None, False
    typ = spec[0]
    opts = spec[1] if len(spec) > 1 and isinstance(spec[1], dict) else {}
    if isinstance(typ, list):
        return (typ[0], True) if typ else (None, False)
    if typ == "COMBO":
        options = opts.get("options") or []
        return (options[0], True) if options else (None, False)
    if "default" in opts:
        return opts["default"], True
    return None, False


def build_preprocessor_inputs(node_def, kind, image_ref):
    """按节点定义填必填项；必填项无默认值/无选项时抛 ComfyError 说明缺什么。"""
    spec = (node_def or {}).get("input") or {}
    required = spec.get("required") or {}
    optional = spec.get("optional") or {}
    inputs = {"image": image_ref}
    for name, item in required.items():
        if name == "image":
            continue
        value, ok = _input_value(item, True)
        if not ok:
            raise ComfyError("%s 预处理器必填参数 %s 没有可用默认值（可能模型文件未装齐）" % (kind, name))
        inputs[name] = value
    for name, item in optional.items():
        if name == "image" or name in inputs:
            continue
        opts = item[1] if isinstance(item, list) and len(item) > 1 and isinstance(item[1], dict) else {}
        if "default" not in opts:
            continue
        value, ok = _input_value(item, False)
        if ok:
            inputs[name] = value
    return inputs


def build_fill_graph(node_name, node_def, uploaded_name, kind, stem):
    """最小图：LoadImage -> 预处理器 -> SaveImage（只做预处理，不采样）。"""
    prefix = "pose_fill/%s_%s" % (kind, re.sub(r"[^A-Za-z0-9._-]", "_", stem))
    return {
        "1": {"class_type": "LoadImage", "inputs": {"image": uploaded_name}},
        "2": {"class_type": node_name, "inputs": build_preprocessor_inputs(node_def, kind, ["1", 0])},
        "3": {"class_type": "SaveImage", "inputs": {"images": ["2", 0], "filename_prefix": prefix}},
    }


def upload_image(comfy_url, path, timeout=180):
    """multipart 上传到 ComfyUI input，返回 LoadImage 用的文件名。"""
    with open(path, "rb") as f:
        data = f.read()
    if not data:
        raise ComfyError("源图是空文件：%s" % path)
    digest = hashlib.sha256(data).hexdigest()[:24]
    safe = re.sub(r"[^A-Za-z0-9._-]", "_", os.path.basename(path))
    name = "posefill_%s_%s" % (digest, safe)
    boundary = "----posefill" + uuid.uuid4().hex
    body = []
    body.append(("--%s\r\n" % boundary).encode())
    body.append(('Content-Disposition: form-data; name="image"; filename="%s"\r\n' % name).encode())
    body.append(b"Content-Type: application/octet-stream\r\n\r\n")
    body.append(data)
    body.append(b"\r\n")
    for key, val in (("overwrite", "true"), ("type", "input")):
        body.append(("--%s\r\n" % boundary).encode())
        body.append(('Content-Disposition: form-data; name="%s"\r\n\r\n%s\r\n' % (key, val)).encode())
    body.append(("--%s--\r\n" % boundary).encode())
    req = urllib.request.Request(
        comfy_url.rstrip("/") + "/upload/image", data=b"".join(body), method="POST",
        headers={"Content-Type": "multipart/form-data; boundary=%s" % boundary, "Accept": "application/json"})
    raw = _read_http(req, timeout, "POST /upload/image")
    try:
        j = json.loads(raw.decode("utf-8", "replace"))
    except ValueError as e:
        raise ComfyError("上传线稿返回非 JSON：%s" % e)
    sub = j.get("subfolder") or ""
    return (sub + "/" + j["name"]) if sub else j["name"]


def run_graph(comfy_url, graph, timeout=300, poll=1.0):
    """提交图并轮询 /history/<pid>，返回 SaveImage 输出列表。"""
    resp = http_json(comfy_url, "/prompt", {"prompt": graph, "client_id": uuid.uuid4().hex}, timeout=60)
    pid = resp.get("prompt_id")
    if not pid:
        raise ComfyError("ComfyUI 没返回 prompt_id：%s" % json.dumps(resp, ensure_ascii=False)[:400])
    deadline = time.monotonic() + max(1, timeout)
    while True:
        if time.monotonic() > deadline:
            raise ComfyError("等预处理超时（%ds）prompt_id=%s；先核对 ComfyUI 队列，勿重复提交" % (timeout, pid))
        try:
            hist = http_json(comfy_url, "/history/" + urllib.parse.quote(pid), timeout=10)
        except ComfyError:
            time.sleep(min(poll, max(0, deadline - time.monotonic())))
            continue
        entry = hist.get(pid) or {}
        status = entry.get("status") or {}
        if status.get("status_str") == "error":
            raise ComfyError("ComfyUI 预处理失败：" + json.dumps(status, ensure_ascii=False)[:800])
        outs = entry.get("outputs") or {}
        images = [img for img in ((outs.get("3") or {}).get("images") or [])]
        if images:
            return images
        if status.get("completed"):
            raise ComfyError("ComfyUI 跑完了但没输出图（SaveImage 没接上？）")
        time.sleep(min(poll, max(0, deadline - time.monotonic())))


def download_image(comfy_url, img, dest, timeout=120):
    """从 /view 下载 PNG 落盘（先写 .part 再原子替换）。"""
    q = urllib.parse.urlencode({"filename": img.get("filename") or "",
                                "subfolder": img.get("subfolder") or "",
                                "type": img.get("type") or "output"})
    req = urllib.request.Request(comfy_url.rstrip("/") + "/view?" + q, method="GET")
    data = _read_http(req, timeout, "GET /view")
    if not data.startswith(b"\x89PNG\r\n\x1a\n"):
        raise ComfyError("下载到的不是 PNG（%d 字节）" % len(data))
    os.makedirs(os.path.dirname(dest), exist_ok=True)
    tmp = dest + ".part"
    try:
        with open(tmp, "wb") as f:
            f.write(data)
        os.replace(tmp, dest)
    finally:
        if os.path.exists(tmp):
            try:
                os.remove(tmp)
            except OSError:
                pass
    return len(data)


def fill_one(comfy_url, kind, stem, ref_root, node_name, node_def, timeout=300, poll=1.0):
    src = source_path(ref_root, stem)
    if not src:
        raise ComfyError("缺线稿源文件：refs/wardrobe/%s.png" % stem)
    uploaded = upload_image(comfy_url, src)
    graph = build_fill_graph(node_name, node_def, uploaded, kind, stem)
    images = run_graph(comfy_url, graph, timeout=timeout, poll=poll)
    dest = depth_path(ref_root, stem) if kind == "depth" else openpose_path(ref_root, stem)
    return dest, download_image(comfy_url, images[0], dest)


def describe_plan(ref_root, stems, plan, kinds, limit, dry_run=False):
    if not stems:
        print("没有找到姿势线稿（检查 %s 下 wardrobe 与 wardrobe_index.json）" % ref_root)
        return
    print("姿势线稿 %d 个" % len(stems))
    for kind in kinds:
        info = plan[kind]
        print("%s：待补 %d（可补 %d，缺源线稿 %d）" % (
            kind, len(info["missing"]), len(info["ready"]), len(info["missing_source"])))
        if info["missing_source"]:
            print("  缺源线稿：%s%s" % (", ".join(info["missing_source"][:5]),
                                      " ..." if len(info["missing_source"]) > 5 else ""))
        if not dry_run:
            for stem in (info["ready"][:limit] if limit else info["ready"]):
                print("  " + stem)
            continue
        print("  预处理器候选：%s" % ", ".join(PREPROCESSORS[kind]))
        dest_dir = "depth" if kind == "depth" else "openpose"
        for stem in (info["ready"][:limit] if limit else info["ready"]):
            print("[dry-run] %s %s: refs/wardrobe/%s.png -> refs/%s/%s.png" % (kind, stem, stem, dest_dir, stem))


def main(argv=None):
    ap = argparse.ArgumentParser(description="用 ComfyUI 预处理器补齐姿势线稿的深度图 / OpenPose 骨架图")
    ap.add_argument("--kind", choices=["depth", "openpose", "both"], default="both")
    ap.add_argument("--limit", type=int, default=0, help="本轮最多补几张（0=不限）")
    ap.add_argument("--force", action="store_true", help="已有输出也重新生成")
    ap.add_argument("--list", action="store_true", help="离线列出缺失清单（不连 ComfyUI）")
    ap.add_argument("--dry-run", action="store_true", help="离线打印计划，不连 ComfyUI 不写文件")
    ap.add_argument("--json", action="store_true", help="配合 --list/--dry-run 输出 JSON")
    ap.add_argument("--refs-dir", default=REF, help="refs 目录（默认仓库 refs/）")
    ap.add_argument("--comfy-url", default=None, help="默认 env COMFY_URL 或 http://127.0.0.1:8188")
    ap.add_argument("--timeout", type=int, default=300, help="单张预处理超时秒数（默认 300）")
    ap.add_argument("--poll", type=float, default=1.0, help="轮询历史间隔秒数（默认 1.0）")
    args = ap.parse_args(argv)
    if args.limit < 0:
        ap.error("--limit 不能为负数")
    kinds = ("depth", "openpose") if args.kind == "both" else (args.kind,)
    ref_root = os.path.abspath(args.refs_dir)
    stems, plan = plan_fill(ref_root, kinds, args.force)
    if args.json and (args.list or args.dry_run):
        payload = {"refs": ref_root, "stems": len(stems), "kinds": {}}
        for kind in kinds:
            info = plan[kind]
            payload["kinds"][kind] = {
                "missing": len(info["missing"]),
                "ready": info["ready"][: args.limit] if args.limit else info["ready"],
                "missing_source": info["missing_source"],
            }
        print(json.dumps(payload, ensure_ascii=False, indent=1))
        return 0
    if args.list or args.dry_run:
        describe_plan(ref_root, stems, plan, kinds, args.limit, dry_run=args.dry_run)
        return 0
    if not stems:
        print("FAIL: 没找到姿势线稿（检查 %s 下的 wardrobe 与 wardrobe_index.json）" % ref_root, file=sys.stderr)
        return 1
    ready_total = sum(len(plan[k]["ready"]) for k in kinds)
    missing_total = sum(len(plan[k]["missing_source"]) for k in kinds)
    if ready_total == 0:
        print("没有需要补的素材（缺源线稿 %d 张）" % missing_total)
        return 0
    comfy_url = normalize_url(args.comfy_url)
    try:
        info = probe_nodes(comfy_url)
    except ComfyError as e:
        print("FAIL: %s" % e, file=sys.stderr)
        return 2
    selected, missing_pre = {}, {}
    for kind in kinds:
        if not plan[kind]["ready"]:
            continue
        node_name, node_def = choose_preprocessor(info, kind)
        if node_name:
            selected[kind] = (node_name, node_def)
        else:
            missing_pre[kind] = node_def
    if missing_pre:
        for kind, tried in missing_pre.items():
            print("FAIL: ComfyUI 没有可用的 %s 预处理器（节点缺失或必填参数无可用默认值，试过：%s）" % (kind, ", ".join(tried)), file=sys.stderr)
        related = [k for k in sorted(info) if any(s in k.lower() for s in ("depth", "pose", "preprocessor", "lineart"))]
        print("  当前相关节点：%s" % (", ".join(related) or "无"), file=sys.stderr)
        print("  需安装/启用对应自定义节点（如 comfyui_controlnet_aux）并确认预处理器模型可用。", file=sys.stderr)
    budget = args.limit if args.limit > 0 else None
    done, failures = 0, []
    for kind in kinds:
        if kind not in selected:
            continue
        node_name, node_def = selected[kind]
        todo = plan[kind]["ready"]
        if budget is not None:
            todo = todo[:budget]
            budget -= len(todo)
        for stem in todo:
            try:
                dest, nbytes = fill_one(comfy_url, kind, stem, ref_root, node_name, node_def,
                                        timeout=args.timeout, poll=args.poll)
                done += 1
                print("[ok] %s %s -> %s (%d bytes)" % (
                    kind, stem, os.path.relpath(dest, ref_root).replace(os.sep, "/"), nbytes))
            except ComfyError as e:
                failures.append((kind, stem, str(e)))
                print("[fail] %s %s: %s" % (kind, stem, e), file=sys.stderr)
        if budget is not None and budget <= 0:
            break
    print("完成 %d 张，失败 %d 张，缺源线稿跳过 %d 张" % (done, len(failures), missing_total))
    if missing_pre:
        return 2
    return 1 if failures else 0


if __name__ == "__main__":
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass
    sys.exit(main())
