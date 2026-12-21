#!/usr/bin/env node
// 精修库离线验收：临时目录 mock 全部输入/输出，调用真实 Python 可执行文件（-B）。
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const tmpDir = join(root, ".dispatch-tmp", "test-art-detail-" + process.pid);
const harness = join(tmpDir, "harness.py");

const HARNESS = String.raw`# -*- coding: utf-8 -*-
import hashlib, importlib.util, json, math, sys
from pathlib import Path
import numpy as np
from PIL import Image, PngImagePlugin

tmp = Path(sys.argv[1]); root = Path(sys.argv[2])
tmp.mkdir(parents=True, exist_ok=True)
spec = importlib.util.spec_from_file_location("draw_finish", root / "tools" / "draw_finish.py")
mod = importlib.util.module_from_spec(spec); spec.loader.exec_module(mod)
cases = []

def expect(cond, msg):
    if not cond:
        raise AssertionError(msg)

def sha(p):
    return hashlib.sha256(Path(p).read_bytes()).hexdigest()

def save_png(path, arr, mode, alpha=None, exif=False):
    im = Image.fromarray(arr, mode)
    if alpha is not None:
        im.putalpha(Image.fromarray(alpha, "L"))
    info = PngImagePlugin.PngInfo()
    info.add_text("dsh_prompt", "1girl, textured hair, fabric")
    info.add_text("Comment", "保留我")
    kw = {"pnginfo": info, "dpi": (144, 144), "icc_profile": b"probe-icc-profile"}
    if exif:
        e = Image.Exif(); e[0x0110] = "ProbeCam"; kw["exif"] = e.tobytes()
    im.save(path, **kw)

def rich(seed=7, noise=0.0035, with_alpha=False):
    w, h = 320, 240
    y, x = np.mgrid[0:h, 0:w].astype(np.float32)
    rng = np.random.default_rng(seed)
    r = 0.22 + 0.42 * x / w + 0.08 * np.sin(y * 0.10)
    g = 0.25 + 0.35 * y / h + 0.07 * np.sin(x * 0.09)
    b = 0.32 + 0.25 * np.cos((x + y) * 0.02) + 0.05 * np.cos(y * 0.15)
    rgb = np.stack([r, g, b], axis=2)
    band = ((y > 40) & (y < 110) & (x > 25) & (x < 190)).astype(np.float32)
    stripes = 0.075 * np.sin(x * 1.9 + y * 0.33) + 0.03 * np.sin(x * 3.7 + y * 0.8)
    rgb += (stripes * band)[..., None] * np.array([0.9, 0.7, 0.5], dtype=np.float32)
    dark = ((y > 145) & (y < 225) & (x > 190) & (x < 305)).astype(np.float32)
    rgb = rgb * (1 - dark[..., None] * 0.68) + (dark * 0.025 * np.sin(x * 1.1 + y * 0.6))[..., None]
    skin = ((y > 120) & (y < 190) & (x > 50) & (x < 140)).astype(np.float32)
    skin_rgb = np.array([0.86, 0.67, 0.57], dtype=np.float32) + np.stack(
        [0.04 * np.sin(y * 0.13), 0.03 * np.cos(x * 0.11), 0.02 * np.ones_like(x)], axis=2)
    rgb = rgb * (1 - skin[..., None]) + skin_rgb * skin[..., None]
    block = (y >= 205) & (y < 235) & (x >= 5) & (x < 35)
    rgb[block] = np.array([0.42, 0.55, 0.33], dtype=np.float32)
    rgb += rng.normal(0, noise, rgb.shape).astype(np.float32)
    u8 = np.floor(np.clip(rgb, 0, 1) * 255 + 0.5).astype(np.uint8)
    if not with_alpha:
        return u8, None
    a = (255 * np.clip((x - 18) / 38.0, 0, 1) * np.clip((y - 12) / 28.0, 0, 1)).astype(np.uint8)
    return u8, a

def check_png(res, accepted, style=None, size=(320, 240)):
    p = Path(res["path"]); expect(p.exists(), "输出不存在")
    with Image.open(p) as im:
        expect(im.format == "PNG", "输出不是 PNG")
        expect(im.size == size, "尺寸/几何改变")
        txt = dict(im.text or {})
        expect("dsh_finish" in txt, "缺少 dsh_finish")
        marker = json.loads(txt["dsh_finish"])
        expect(marker.get("accepted") is accepted, "dsh_finish.accepted 不一致")
        if style:
            expect(marker.get("style") == style, "dsh_finish.style 不一致")
        return im.mode, txt, dict(im.info)

def guard(m):
    expect(all(math.isfinite(float(m[k])) for k in ("luma_delta_p99", "chroma_shift_max", "skin_shift_mean", "noise_gain", "halo_max", "flat_change_p99")), "指标非有限数")
    expect(m["luma_delta_p99"] <= 9.0 and m["luma_delta_max"] <= 15.0, "亮度变化越界")
    expect(m["chroma_shift_p99"] <= 1.2 and m["chroma_shift_max"] <= 3.0, "色度偏移越界")
    expect(m["skin_shift_mean"] <= 4.5, "肤色偏移越界")
    expect(m["noise_gain"] <= 1.12, "噪声被过锐")
    expect(m["halo_max"] <= 1.5, "光晕越界")
    expect(m["flat_change_p99"] <= 1.5, "平涂区域被改动")

# 1) 正常精修 + 元数据 + 平涂保护 + 各项限制
src = tmp / "accept.png"; arr, _ = rich(); save_png(src, arr, "RGB", exif=True)
h0 = sha(src); res = mod.finish(src)
expect(res["accepted"] is True, "正常图未接收: %s" % res)
expect({"path", "accepted", "reason", "metrics"} <= set(res), "返回契约不完整")
expect(res["path"] != str(src) and sha(src) == h0, "源文件被覆盖")
mode, txt, info = check_png(res, True, "standard")
expect(mode == "RGB", "输出模式错误")
expect(txt.get("dsh_prompt") == "1girl, textured hair, fabric" and txt.get("Comment") == "保留我", "原元数据丢失")
expect(info.get("icc_profile") == b"probe-icc-profile", "ICC 丢失")
expect(abs(info.get("dpi", (0, 0))[0] - 144) < 0.2, "DPI 丢失")
with Image.open(res["path"]) as out:
    expect(out.getexif().get(0x0110) == "ProbeCam", "EXIF 丢失")
    out_u8 = np.asarray(out.convert("RGB"), dtype=np.int16)
expect(np.array_equal(out_u8[205:235, 5:35], arr[205:235, 5:35].astype(np.int16)), "纯平涂块被改动")
guard(res["metrics"]); expect(res["metrics"]["changed_pct"] > 0.2, "没有实际精修")
cases.append("accept+metadata+limits")

# 2) 风格与强度
for style in ("soft", "low_key"):
    s = tmp / (style + ".png"); a, _ = rich(seed=11); save_png(s, a, "RGB")
    r = mod.finish(s, style=style, strength=0.5)
    expect(r["accepted"] is True, style + " 未接收: %s" % r)
    check_png(r, True, style); guard(r["metrics"]); cases.append(style)
s = tmp / "strong.png"; a, _ = rich(seed=12); save_png(s, a, "RGB")
r = mod.finish(s, strength=1.0); check_png(r, r["accepted"], "standard")
if r["accepted"]:
    guard(r["metrics"])
cases.append("strength-guard")
s = tmp / "unknown.png"; a, _ = rich(seed=13); save_png(s, a, "RGB")
r = mod.finish(s, style="neon")
expect(r["accepted"] is False and "unsupported" in r["reason"], "未知风格未回退")
check_png(r, False); expect(np.array_equal(np.asarray(Image.open(r["path"]).convert("RGB")), a), "未知风格回退改像素")
r = mod.finish(s, strength=0)
expect(r["accepted"] is False and "strength" in r["reason"], "零强度未回退")
cases.append("bad-args-fallback")

# 3) 平涂 / 单色 / monochrome 风格保护
flat = tmp / "flat.png"; farr = np.full((64, 64, 3), [120, 80, 40], np.uint8); save_png(flat, farr, "RGB")
r = mod.finish(flat)
expect(r["accepted"] is False and "flat" in r["reason"], "平涂未保护: %s" % r)
check_png(r, False, None, (64, 64)); expect(np.array_equal(np.asarray(Image.open(r["path"]).convert("RGB")), farr), "平涂像素改变")
expect(dict(Image.open(r["path"]).text or {}).get("Comment") == "保留我", "平涂回退元数据丢失")
gray = tmp / "mono.png"; garr = rich(seed=14)[0][..., 0].copy(); save_png(gray, garr, "L")
r = mod.finish(gray)
expect(r["accepted"] is False and "monochrome" in r["reason"], "单色未保护: %s" % r)
mode, _, _ = check_png(r, False); expect(mode == "L", "单色回退模式未保留")
expect(np.array_equal(np.asarray(Image.open(r["path"])), garr), "单色像素改变")
colored = tmp / "colored.png"; carr, _ = rich(seed=15); save_png(colored, carr, "RGB")
r = mod.finish(colored, style="monochrome")
expect(r["accepted"] is False and "style monochrome" in r["reason"], "monochrome 风格未保护")
cases.append("flat+monochrome-protected")

# 4) RGBA：透明通道与隐藏 RGB 不变
rgba = tmp / "alpha.png"; aarr, alpha = rich(seed=21, with_alpha=True); save_png(rgba, aarr, "RGB", alpha=alpha)
r = mod.finish(rgba)
expect(r["accepted"] is True, "RGBA 未接收: %s" % r)
mode, _, _ = check_png(r, True); expect(mode == "RGBA", "RGBA 模式错误")
with Image.open(r["path"]) as out:
    oa = np.asarray(out)
expect(np.array_equal(oa[..., 3], alpha), "alpha 被改动")
hidden = alpha == 0
expect(np.array_equal(oa[hidden, :3], aarr[hidden]), "透明区隐藏 RGB 被改动")
expect(np.any(oa[~hidden, :3] != aarr[~hidden]), "可见区没有精修")
guard(r["metrics"]); cases.append("rgba-protected")

# 5) 异常 / 损坏 / 缺失回退
missing = tmp / "missing.png"; r = mod.finish(missing)
expect(r["accepted"] is False and r["path"] == str(missing), "缺失文件未回退原路径")
bad = tmp / "corrupt.png"; bad.write_bytes(b"not a png"); r = mod.finish(bad)
expect(r["accepted"] is False and r["path"] == str(bad) and "error fallback" in r["reason"], "损坏文件未回退")
boom = tmp / "boom.png"; barr, _ = rich(seed=31); save_png(boom, barr, "RGB"); h0 = sha(boom)
orig = mod._enhance
mod._enhance = lambda *a, **k: (_ for _ in ()).throw(RuntimeError("probe boom"))
try:
    r = mod.finish(boom)
finally:
    mod._enhance = orig
expect(r["accepted"] is False and "error fallback" in r["reason"], "异常未回退: %s" % r)
expect(sha(boom) == h0, "异常回退改了源文件")
mode, txt, _ = check_png(r, False)
expect(np.array_equal(np.asarray(Image.open(r["path"]).convert("RGB")), barr), "异常回退不是原像素")
expect("probe boom" in json.loads(txt["dsh_finish"]).get("detail", ""), "回退未记录异常")
cases.append("error-fallback")

# 6) 高噪声图：要么受保护拒绝，要么噪声增益在限内
noisy = tmp / "noisy.png"; narr, _ = rich(seed=41, noise=0.02); save_png(noisy, narr, "RGB")
r = mod.finish(noisy, strength=0.7)
check_png(r, r["accepted"], "standard")
if r["accepted"]:
    guard(r["metrics"])
cases.append("noise-guard")

print(json.dumps({"ok": True, "cases": cases, "sample_metrics": res["metrics"]}, ensure_ascii=False))
`;

function addCandidate(list, exe, args = ["-B"]) {
  if (!exe) return;
  const key = (exe + " " + args.join(" ")).toLowerCase();
  if (!list.some((item) => (item.exe + " " + item.args.join(" ")).toLowerCase() === key)) {
    list.push({ exe, args });
  }
}

function pythonCandidates() {
  const list = [];
  addCandidate(list, process.env.PYTHON);
  addCandidate(list, process.env.PYTHON_EXE);
  if (process.platform === "win32") {
    addCandidate(list, "py", ["-3", "-B"]);
    for (const name of ["python", "python3"]) {
      const found = spawnSync("where.exe", [name], { encoding: "utf8", timeout: 15000, windowsHide: true });
      if (found.status !== 0) continue;
      for (const raw of String(found.stdout || "").split(/\r?\n/)) {
        const p = raw.trim();
        if (!p) continue;
        const ext = extname(p).toLowerCase();
        if (ext === ".exe") addCandidate(list, p);
        else if (ext === ".cmd" || ext === ".bat") {
          try {
            const text = readFileSync(p, "utf8");
            const m = text.match(/"([^"]*python\.exe)"/i);
            if (m) {
              const exe = m[1]
                .replace(/%USERPROFILE%/ig, process.env.USERPROFILE || "")
                .replace(/%LOCALAPPDATA%/ig, process.env.LOCALAPPDATA || "")
                .replace(/%APPDATA%/ig, process.env.APPDATA || "");
              if (exe && existsSync(exe)) addCandidate(list, exe);
            }
          } catch {}
        }
      }
    }
    if (process.env.USERPROFILE) {
      const dshPy = join(process.env.USERPROFILE, ".dsh", "dsh-runtimes", "dsh-primary-runtime",
        "dependencies", "python", "python.exe");
      if (existsSync(dshPy)) addCandidate(list, dshPy);
    }
  } else {
    addCandidate(list, "python3");
    addCandidate(list, "python");
  }
  addCandidate(list, "python");
  addCandidate(list, "python3");
  addCandidate(list, "py", ["-3", "-B"]);
  return list;
}

let run = null;
try {
  mkdirSync(tmpDir, { recursive: true });
  writeFileSync(harness, HARNESS, "utf8");
  const env = { ...process.env, PYTHONDONTWRITEBYTECODE: "1", PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8" };
  let realExe = null;
  for (const item of pythonCandidates()) {
    const probe = spawnSync(item.exe, [...item.args, "-c", "import sys; print(sys.executable)"], {
      cwd: root, env, encoding: "utf8", timeout: 15000, windowsHide: true,
    });
    if (probe.error || probe.status !== 0) continue;
    const exe = String(probe.stdout || "").trim().split(/\r?\n/).pop();
    if (!exe || /[\\/]WindowsApps[\\/]/i.test(exe)) continue;
    realExe = exe;
    break;
  }
  if (!realExe) throw new Error("找不到真实 Python 可执行文件（可用 PYTHON 指定）");
  run = spawnSync(realExe, ["-B", harness, tmpDir, root], {
    cwd: root,
    env,
    encoding: "utf8",
    timeout: 180000,
    maxBuffer: 8 * 1024 * 1024,
  });
  run.exe = realExe;
  if (run.error || run.status !== 0) {
    process.stderr.write(run.stderr || "");
    process.stderr.write(run.stdout || "");
    throw new Error("Python 测试失败: exe=" + run.exe + " status=" + run.status);
  }
  const line = String(run.stdout || "").trim().split(/\r?\n/).pop();
  const summary = JSON.parse(line);
  if (!summary.ok || !Array.isArray(summary.cases) || summary.cases.length < 9) {
    throw new Error("测试结果不完整");
  }
  const m = summary.sample_metrics;
  process.stdout.write("ok 精修测试通过: " + summary.cases.length + " 组 [" + summary.cases.join(", ") + "]\n");
  process.stdout.write("样例指标: detail_gain=" + m.detail_gain + " shadow_lift=" + m.shadow_lift +
    " luma_p99=" + m.luma_delta_p99 + " chroma_max=" + m.chroma_shift_max +
    " noise_gain=" + m.noise_gain + " halo_max=" + m.halo_max + "\n");
} catch (err) {
  process.stderr.write("FAIL " + (err && err.message ? err.message : String(err)) + "\n");
  process.exitCode = 1;
} finally {
  rmSync(tmpDir, { recursive: true, force: true });
}
