#!/usr/bin/env node
// 离线验收：scripts/test-up-repair.mjs
// 用 spawnSync 调真实 Python 解释器（兼容 Windows），合成数据 + mock，
// 不联网、不碰 ComfyUI / 正式服务、不写真实出图目录。
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const HARNESS = `
import json
import os
import sys
import types

ROOT = os.environ["UP_REPAIR_ROOT"]
TMP = os.environ["UP_REPAIR_TMP"]
sys.path.insert(0, os.path.join(ROOT, "tools"))

dm = types.ModuleType("draw_metadata")
dm.png_positive_text = lambda _p: ""
dm.expected_faces = lambda _p: None
dm.has_review_marker = lambda _t: False
dm.crop_intent = lambda _t: False
sys.modules.setdefault("draw_metadata", dm)

import qa

from PIL import Image

flow = types.ModuleType("comfy_flow")
flow_state = {
    "submit_calls": 0, "uploads": [], "graphs": [], "last_graph": None,
    "fail": False, "gen_mode": "ok", "original": None,
}

def _upload(p):
    flow_state["uploads"].append(os.path.abspath(p))
    return "uploaded_" + os.path.basename(p)

def _resolve_ckpt(want=None):
    return want or "waiIllustriousSDXL_v170"

def _submit(graph, save_id, timeout=600, out_dir=None, check_style=None, timing=None,
            engine="flow", base=None, seed=None):
    flow_state["submit_calls"] += 1
    flow_state["graphs"].append(graph)
    flow_state["last_graph"] = graph
    if flow_state["fail"]:
        raise RuntimeError("mock submit failure")
    os.makedirs(out_dir, exist_ok=True)
    orig_path = flow_state["original"]
    mask_path = flow_state["uploads"][-1]
    with Image.open(orig_path) as im:
        base_im = im.convert("RGB")
    with Image.open(mask_path) as im:
        mask = im.convert("L")
    W, H = base_im.size
    if flow_state["gen_mode"] == "half":
        gen = base_im.resize((max(1, W // 2), max(1, H // 2)), Image.Resampling.BILINEAR)
    else:
        gen = base_im.copy()
    gp = gen.load()
    mp = mask.load()
    gw, gh = gen.size
    for y in range(min(H, gh)):
        for x in range(min(W, gw)):
            if mp[x, y] > 0:
                r, g, b = gp[x, y]
                gp[x, y] = (255 - r, 255 - g, 255 - b)
    out = os.path.join(out_dir, "mock_gen_%d.png" % flow_state["submit_calls"])
    gen.save(out)
    return [out]

flow.upload = _upload
flow.resolve_ckpt = _resolve_ckpt
flow.submit = _submit
sys.modules["comfy_flow"] = flow

import draw_repair

CURRENT = {"original": None, "scenario": {}}

def _fresh_scenario():
    CURRENT["scenario"] = {
        "before_score": 90.0, "before_diag": [], "before_issues": [],
        "after_score": 91.0, "after_diag": [], "after_issues": [],
        "identity": {"available": True, "backend": "arcface", "identity": 0.93,
                     "verdict": "KEEP", "passed": True},
        "identity_calls": 0, "fish_calls": [], "prescreen": None,
    }

def _fake_fish(p):
    sc = CURRENT["scenario"]
    sc["fish_calls"].append(os.path.abspath(p))
    orig = CURRENT["original"]
    if orig and os.path.abspath(p) == os.path.abspath(orig):
        return {"score": sc["before_score"], "diagnostics": list(sc["before_diag"]),
                "issues": list(sc["before_issues"])}
    return {"score": sc["after_score"], "diagnostics": list(sc["after_diag"]),
            "issues": list(sc["after_issues"])}

def _fake_identity(src, gen, min_identity=None, hand_probe=False):
    sc = CURRENT["scenario"]
    sc["identity_calls"] += 1
    return dict(sc["identity"])

def _fake_prescreen(img, conf=0.35, want_faces=None, want_hands=0):
    sc = CURRENT["scenario"]
    if sc["prescreen"] is None:
        return {"skipped": "mock"}
    return sc["prescreen"]

qa.fish = _fake_fish
qa.run_identity = _fake_identity
qa.prescreen = _fake_prescreen

RESULTS = []

def check(name, cond, detail=""):
    RESULTS.append((name, bool(cond), "" if cond else str(detail)))
    if cond:
        print("PASS  " + name)
    else:
        print("FAIL  " + name + (" :: " + str(detail) if detail else ""))

def sha(path):
    import hashlib
    with open(path, "rb") as f:
        return hashlib.sha256(f.read()).hexdigest()

def make_original(name, w=220, h=160):
    p = os.path.join(TMP, name)
    im = Image.new("RGB", (w, h))
    px = im.load()
    for y in range(h):
        for x in range(w):
            px[x, y] = ((x * 3 + 20) % 256, (y * 5 + 40) % 256, ((x + y) * 2 + 60) % 256)
    im.save(p)
    return p

def reset(orig):
    _fresh_scenario()
    CURRENT["original"] = orig
    flow_state.update({"submit_calls": 0, "uploads": [], "graphs": [],
                       "last_graph": None, "fail": False, "gen_mode": "ok",
                       "original": orig})

def pngs_in(d):
    try:
        return [f for f in os.listdir(d) if f.lower().endswith(".png")]
    except OSError:
        return []

def classes(graph):
    return {v.get("class_type") for v in graph.values()}

orig = make_original("orig_success.png")
reset(orig)
before_bytes = open(orig, "rb").read()
out1 = os.path.join(TMP, "out_success")
os.makedirs(out1, exist_ok=True)
import time as _time
regions = [{"kind": "face", "box": [30, 20, 90, 80]},
           {"kind": "hand", "box": [120, 80, 180, 140]}]
res = draw_repair.repair(orig, regions, "fix facial and hand details",
                         "lowres, bad hands", 1234, "sdxl_test.safetensors",
                         out1, _time.monotonic() + 60)
check("成功路径 accepted=True", res.get("accepted") is True and isinstance(res, dict), res)
check("成功路径返回新路径", res.get("path") != orig and os.path.isfile(res.get("path", "")), res)
check("成功路径 reason 含技术分", "技术分" in str(res.get("reason", "")), res.get("reason"))
check("原图字节未被修改", open(orig, "rb").read() == before_bytes)
graph = flow_state["last_graph"] or {}
need = {"CheckpointLoaderSimple", "CLIPTextEncode", "LoadImage", "ImageToMask",
        "VAEEncodeForInpaint", "KSampler", "VAEDecode", "SaveImage"}
check("节点图包含原生蒙版 inpaint 节点", need.issubset(classes(graph)), classes(graph))
ks = next((v for v in graph.values() if v.get("class_type") == "KSampler"), {})
check("KSampler seed/模型沿用参数", ks.get("inputs", {}).get("seed") == 1234, ks)
ck = next((v for v in graph.values() if v.get("class_type") == "CheckpointLoaderSimple"), {})
check("Checkpoint 使用传入 ckpt", ck.get("inputs", {}).get("ckpt_name") == "sdxl_test.safetensors", ck)
texts = [v.get("inputs", {}).get("text") for v in graph.values() if v.get("class_type") == "CLIPTextEncode"]
check("正向与负向提示词进入 CLIPTextEncode", "fix facial and hand details" in texts and "lowres, bad hands" in texts, texts)
im = next((v for v in graph.values() if v.get("class_type") == "ImageToMask"), {})
check("ImageToMask 读取红通道", im.get("inputs", {}).get("channel") == "red", im)
ve = next((v for v in graph.values() if v.get("class_type") == "VAEEncodeForInpaint"), {})
check("VAEEncodeForInpaint 接蒙版", ve.get("inputs", {}).get("mask") == ["6", 0], ve)
check("提交恰好一次", flow_state["submit_calls"] == 1, flow_state["submit_calls"])
check("身份对比恰好一次", CURRENT["scenario"]["identity_calls"] == 1, CURRENT["scenario"]["identity_calls"])
check("上传了原图和蒙版", len(flow_state["uploads"]) == 2, flow_state["uploads"])
with Image.open(orig) as im0:
    a = im0.convert("RGB")
with Image.open(res["path"]) as im1:
    b = im1.convert("RGB")
same_size = a.size == b.size
check("成图尺寸与原图一致", same_size, (a.size, b.size))
if same_size:
    W, H = a.size
    pa, pb = a.load(), b.load()
    outside_ok = True
    inside_changed = False
    for y in range(H):
        for x in range(W):
            inside = any((r["box"][0] <= x < r["box"][2] and r["box"][1] <= y < r["box"][3]) for r in regions)
            if inside:
                if pa[x, y] != pb[x, y]:
                    inside_changed = True
            elif pa[x, y] != pb[x, y]:
                outside_ok = False
                break
        if not outside_ok:
            break
    check("蒙版外像素与原图完全一致", outside_ok)
    check("蒙版内像素已替换", inside_changed)

orig2 = make_original("orig_degrade.png")
reset(orig2)
CURRENT["scenario"]["before_score"] = 92.0
CURRENT["scenario"]["after_score"] = 90.0
out2 = os.path.join(TMP, "out_degrade"); os.makedirs(out2, exist_ok=True)
res2 = draw_repair.repair(orig2, [{"kind": "face", "box": [30, 20, 90, 80]}],
                          "fix face", "", 7, "ckpt_a", out2, _time.monotonic() + 60)
check("技术分下降 -> 回退原图", res2.get("accepted") is False and res2.get("path") == orig2, res2)
check("回退原因提到技术分下降", "下降" in str(res2.get("reason", "")), res2.get("reason"))
check("回退后不残留成图", pngs_in(out2) == [], pngs_in(out2))
check("回退也只提交一次", flow_state["submit_calls"] == 1, flow_state["submit_calls"])

orig3 = make_original("orig_defect.png")
reset(orig3)
CURRENT["scenario"]["after_score"] = 95.0
CURRENT["scenario"]["after_diag"] = [{"severity": "high", "code": "hand", "message": "多指粘连"}]
out3 = os.path.join(TMP, "out_defect"); os.makedirs(out3, exist_ok=True)
res3 = draw_repair.repair(orig3, [{"kind": "hand", "box": [120, 80, 180, 140]}],
                          "fix hand", "", 8, "ckpt_a", out3, _time.monotonic() + 60)
check("新增硬缺陷 -> 回退原图", res3.get("accepted") is False and res3.get("path") == orig3, res3)
check("回退原因提到硬缺陷", "硬缺陷" in str(res3.get("reason", "")), res3.get("reason"))

orig4 = make_original("orig_identity.png")
reset(orig4)
CURRENT["scenario"]["after_score"] = 95.0
CURRENT["scenario"]["identity"] = {"available": True, "backend": "arcface",
                                   "identity": 0.2, "verdict": "DIFFERENT", "passed": False}
out4 = os.path.join(TMP, "out_identity"); os.makedirs(out4, exist_ok=True)
res4 = draw_repair.repair(orig4, [{"kind": "face", "box": [30, 20, 90, 80]}],
                          "fix face", "", 9, "ckpt_a", out4, _time.monotonic() + 60)
check("身份恶化 -> 回退原图", res4.get("accepted") is False and res4.get("path") == orig4, res4)
check("回退原因提到身份", "身份" in str(res4.get("reason", "")), res4.get("reason"))
check("身份回退不残留成图", pngs_in(out4) == [], pngs_in(out4))

orig4b = make_original("orig_half.png")
reset(orig4b)
flow_state["gen_mode"] = "half"
out4b = os.path.join(TMP, "out_half"); os.makedirs(out4b, exist_ok=True)
res4b = draw_repair.repair(orig4b, [{"kind": "face", "box": [30, 20, 90, 80]}],
                           "fix face", "", 10, "ckpt_a", out4b, _time.monotonic() + 60)
check("缩小返回也能合成通过", res4b.get("accepted") is True, res4b)
if res4b.get("accepted"):
    with Image.open(res4b["path"]) as hb:
        check("缩小返回后尺寸还原", hb.size == (220, 160), hb.size)

reset(orig)
calls_before = flow_state["submit_calls"]
res5a = draw_repair.repair(orig, [], "fix", "", 1, "ckpt_a", out1, _time.monotonic() + 60)
res5b = draw_repair.repair(orig, [{"kind": "bad", "box": [1, 1, 10, 10]}], "fix", "", 1, "ckpt_a", out1, _time.monotonic() + 60)
res5c = draw_repair.repair(orig, [{"kind": "face", "box": [1, 1, 10, 10]}], "fix", "", 1, "ckpt_a", out1, _time.monotonic() - 5)
res5d = draw_repair.repair(os.path.join(TMP, "missing.png"), [{"kind": "face", "box": [1, 1, 10, 10]}], "fix", "", 1, "ckpt_a", out1, _time.monotonic() + 60)
check("空区域/非法类型/超时/缺文件均回退且不提交",
      all(r.get("accepted") is False for r in (res5a, res5b, res5c, res5d))
      and res5a.get("path") == orig and res5b.get("path") == orig and res5c.get("path") == orig
      and flow_state["submit_calls"] == calls_before,
      (res5a, res5b, res5c, res5d, flow_state["submit_calls"]))

orig6 = make_original("orig_fail.png")
reset(orig6)
flow_state["fail"] = True
out6 = os.path.join(TMP, "out_fail"); os.makedirs(out6, exist_ok=True)
res6 = draw_repair.repair(orig6, [{"kind": "face", "box": [30, 20, 90, 80]}],
                          "fix face", "", 11, "ckpt_a", out6, _time.monotonic() + 60)
check("提交失败回退原图", res6.get("accepted") is False and res6.get("path") == orig6, res6)
check("提交失败后不自动重投", flow_state["submit_calls"] == 1, flow_state["submit_calls"])
check("提交失败不残留成图", pngs_in(out6) == [], pngs_in(out6))

sorig = make_original("orig_suggest.png")
reset(sorig)
CURRENT["scenario"]["prescreen"] = {
    "faces": [{"box": [50, 40, 110, 100], "conf": 0.9}],
    "hands": [{"box": [120, 80, 160, 120], "conf": 0.7},
              {"box": [10, 10, 30, 30], "conf": 0.3}],
}
CURRENT["scenario"]["after_score"] = 90.0
sugg = draw_repair.suggest_regions(sorig, people=1)
kinds = [r.get("kind") for r in sugg]
check("有脸/手检测依据时给出对应建议", kinds == ["face", "hand"], sugg)
check("建议框合法且带理由", all(len(r.get("box", [])) == 4 and 0 <= r["box"][0] < r["box"][2] <= 220
                              and 0 <= r["box"][1] < r["box"][3] <= 160 and r.get("reason")
                              for r in sugg), sugg)
check("低置信度手框不被建议", all(not (r["kind"] == "hand" and r.get("confidence", 1) < 0.5) for r in sugg), sugg)

CURRENT["scenario"]["prescreen"] = {"faces": [], "hands": []}
CURRENT["scenario"]["before_diag"] = [
    {"severity": "high", "code": "clothes_stain", "message": "衣服污渍", "box": [10, 20, 70, 90]},
    {"severity": "high", "code": "background", "message": "背景干扰", "box": [150, 100, 200, 150]},
]
sugg2 = draw_repair.suggest_regions(sorig, people=1)
kinds2 = [r.get("kind") for r in sugg2]
check("有缺陷框证据时建议衣服/背景", "clothes" in kinds2 and "background" in kinds2, sugg2)
check("缺陷证据建议带理由", all(r.get("reason") for r in sugg2), sugg2)

CURRENT["scenario"]["before_diag"] = []
CURRENT["scenario"]["prescreen"] = {"faces": [], "hands": []}
sugg3 = draw_repair.suggest_regions(sorig, people=1)
check("无任何依据时不瞎建议", sugg3 == [], sugg3)

CURRENT["scenario"]["prescreen"] = {
    "faces": [{"box": [20, 20, 80, 80], "conf": 0.9}, {"box": [120, 20, 180, 80], "conf": 0.88}],
    "hands": [],
}
sugg4 = draw_repair.suggest_regions(sorig, people=1)
check("脸数多于人数时不给局部脸修复建议", [r for r in sugg4 if r["kind"] == "face"] == [], sugg4)

check("不存在的图不抛错返回空建议", draw_repair.suggest_regions(os.path.join(TMP, "nope.png")) == [])

failed = [(n, d) for n, ok, d in RESULTS if not ok]
print("SUMMARY total=%d passed=%d failed=%d" % (len(RESULTS), len(RESULTS) - len(failed), len(failed)))
if failed:
    sys.exit(1)
print("ALL TESTS PASSED")
`;

function probe(cmd, args) {
  let r = spawnSync(cmd, args, { encoding: "utf8", windowsHide: true });
  if (r.error || r.status !== 0) {
    if (process.platform === "win32") {
      const line = [cmd, ...args].map((s) => /\s/.test(s) ? '"' + s.replace(/"/g, '\\"') + '"' : s).join(" ");
      r = spawnSync(line, { encoding: "utf8", windowsHide: true, shell: true });
    }
  }
  return r;
}

function findPython() {
  const envExe = process.env.QQB_TEST_PY || process.env.PYTHON;
  const commands = [];
  if (envExe) commands.push([envExe]);
  if (process.platform === "win32") {
    commands.push(["python"], ["python3"], ["py", "-3"]);
  } else {
    commands.push(["python3"], ["python"]);
  }
  for (const [cmd, ...pre] of commands) {
    const r = probe(cmd, [...pre, "-c", "import sys, PIL; print(sys.executable)"]);
    if (r.status === 0) {
      const exe = String(r.stdout || "").trim().split(/\r?\n/).pop().trim();
      if (exe && fs.existsSync(exe)) return exe;
      return cmd;
    }
  }
  return null;
}

const python = findPython();
if (!python) {
  console.error("找不到可用的 Python 解释器（需要带 Pillow）。可用 QQB_TEST_PY 指定。");
  process.exit(2);
}
console.log("python: " + python);

const tmpRoot = path.join(ROOT, ".dispatch-tmp");
fs.mkdirSync(tmpRoot, { recursive: true });
const tmpDir = fs.mkdtempSync(path.join(tmpRoot, "up-repair-"));
const harnessPath = path.join(tmpDir, "harness.py");
let status = 1;
try {
  fs.writeFileSync(harnessPath, HARNESS, "utf8");
  const r = spawnSync(python, ["-B", harnessPath], {
    cwd: tmpDir,
    env: {
      ...process.env,
      PYTHONDONTWRITEBYTECODE: "1",
      PYTHONIOENCODING: "utf-8",
      UP_REPAIR_ROOT: ROOT,
      UP_REPAIR_TMP: tmpDir,
    },
    encoding: "utf8",
    windowsHide: true,
    timeout: 120000,
  });
  if (r.stdout) process.stdout.write(r.stdout);
  if (r.stderr) process.stderr.write(r.stderr);
  if (r.error) console.error("spawn error: " + r.error.message);
  status = r.status === 0 && String(r.stdout || "").includes("ALL TESTS PASSED") ? 0 : 1;
} finally {
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
}
process.exit(status);
