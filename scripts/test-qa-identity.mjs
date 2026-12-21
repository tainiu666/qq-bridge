#!/usr/bin/env node
// 身份关接线验收（离线、临时目录、合成图，不碰真实 state/服务，不出真图）。
//
// 覆盖：
//   1) 通过 QQB_FACE_MODEL=none 强制 classic_cv 后端，用临时账本/覆盖目录与 QQB_QA_WORKER=0 隔离；
//   2) 不传 --identity-src：输出/退出码与旧行为一致（无 identity 字段、无身份文案、账本无 identity）；
//   3) 同图 + --identity-src + --min-identity 0.01：identity 存在、verdict=KEEP、不因身份判 FAIL；
//   4) 明显不同图 + 高 --min-identity 0.99：FAIL，reasons 含身份文案，退出码 1，账本同样保存；
//   5) 传 --identity-src 不带 --min-identity：输出 identity、classic_cv DIFFERENT 只告警不否决，--record 落盘；
//   6) --min-identity 缺 --identity-src：argparse 报错退出 2；
//   7) --hand-probe 透传给 identity_check.py（只记录不硬判）；
//   8) 找不到带 PIL+numpy 的 Python 时打印 BLOCKED 并以退出码 2 结束，不会假通过。
// 可用 env QQB_QA_COMFY_PY / COMFY_PY 指定解释器。
import { execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const TOOLS = path.join(ROOT, "tools");

let passed = 0;
const failures = [];

function ok(cond, msg) { if (!cond) throw new Error(msg || "断言失败"); }
function eq(actual, expected, what) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error((what || "值") + " 期望 " + e + "，实际 " + a);
}
function check(name, fn) {
  try {
    fn();
    passed += 1;
    console.log("  ok   " + name);
  } catch (error) {
    failures.push({ name, error: String(error?.message ?? error) });
    console.log("  FAIL " + name + "\n       " + String(error?.message ?? error).split("\n").join("\n       "));
  }
}

function findPython() {
  const cands = [process.env.QQB_QA_COMFY_PY, process.env.COMFY_PY, process.env.PYTHON,
    "F:/Comfy-Desktop/ComfyUI-Installs/ComfyUI/ComfyUI/.venv/Scripts/python.exe",
    "F:/Comfy-Desktop/ComfyUI-Installs/ComfyUI/.venv/Scripts/python.exe",
    "F:/Comfy-Desktop/ComfyUI-Shared/.venv/Scripts/python.exe",
    "python", "python3",
  ].filter(Boolean);
  for (const py of cands) {
    try {
      const out = execFileSync(py, ["-c", "import PIL, numpy; print('ok')"],
        { encoding: "utf8", timeout: 60000, windowsHide: true });
      if (String(out).includes("ok")) return py;
    } catch { /* 试下一个 */ }
  }
  return null;
}

const PY = findPython();
if (!PY) {
  console.log("[BLOCKED] 找不到带 PIL+numpy 的 Python；可用 QQB_QA_COMFY_PY/COMFY_PY 指定。");
  process.exit(2);
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "qa-identity-test-"));
const LEDGER_BASE = path.join(TMP, "ledger-base");
const LEDGER_ID = path.join(TMP, "ledger-id");
const LEDGER_NOMIN = path.join(TMP, "ledger-nomin");
const PICK_DIR = path.join(TMP, "pick");
const GEN_SCRIPT = path.join(TMP, "make_images.py");
const SRC = path.join(TMP, "src.png");
const SAME = path.join(TMP, "same.png");
const DIFF = path.join(TMP, "gen_diff.png");

const envBase = {
  ...process.env,
  QQB_QA_LEDGER: LEDGER_BASE,
  QQB_QA_PICK: PICK_DIR,
  QQB_QA_WORKER: "0",
  QQB_QA_WORKER_FILE: path.join(TMP, "state", "qa-worker.json"),
  QQB_IDENTITY_BACKEND: "classic_cv",
  QQB_FACE_MODEL: "none",
  QQB_HAND_MODEL: "none",
  COMFY_PY: PY,
};

function runQa(args, envExtra = {}) {
  const r = spawnSync(PY, [path.join(TOOLS, "qa.py"), ...args], {
    cwd: ROOT, encoding: "utf8", timeout: 180000, windowsHide: true,
    env: { ...envBase, ...envExtra },
  });
  let json = null;
  try { json = JSON.parse(String(r.stdout || "").trim()); } catch { /* 非 JSON 留给断言 */ }
  return { status: r.status, stdout: String(r.stdout || ""), stderr: String(r.stderr || ""), json };
}

function sha256File(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function readLedger(dir, file) {
  const recFile = path.join(dir, sha256File(file) + ".json");
  if (!fs.existsSync(recFile)) throw new Error("账本未写入：" + recFile);
  return JSON.parse(fs.readFileSync(recFile, "utf8"));
}

function dump(r) {
  return "stdout=" + String(r.stdout || "").slice(0, 400) + " stderr=" + String(r.stderr || "").slice(0, 400);
}

try {
  fs.writeFileSync(GEN_SCRIPT, [
    "import os, sys",
    "import numpy as np",
    "from PIL import Image, ImageDraw",
    "out = sys.argv[1]",
    "w, h = 768, 1024",
    "im = Image.new('RGB', (w, h), (30, 60, 150))",
    "d = ImageDraw.Draw(im)",
    "for y in range(0, h, 24):",
    "    d.line((0, y, w, y), fill=(200, 80 + (y % 120), 60), width=6)",
    "d.ellipse((240, 140, 530, 440), fill=(245, 215, 190))",
    "d.ellipse((320, 240, 360, 280), fill=(20, 20, 20))",
    "d.ellipse((420, 240, 460, 280), fill=(20, 20, 20))",
    "d.rectangle((210, 500, 560, 930), fill=(240, 240, 240))",
    "d.ellipse((330, 600, 440, 700), fill=(220, 40, 40))",
    "im.save(os.path.join(out, 'src.png'))",
    "rng = np.random.default_rng(1234)",
    "arr = rng.integers(0, 256, size=(h, w, 3), dtype=np.uint8)",
    "Image.fromarray(arr, 'RGB').save(os.path.join(out, 'gen_diff.png'))",
    "print('ok')",
  ].join("\n"), "utf8");
  execFileSync(PY, [GEN_SCRIPT, TMP], { encoding: "utf8", timeout: 60000, windowsHide: true });
  fs.copyFileSync(SRC, SAME);

  console.log("== A. 旧行为：不传 --identity-src");
  const base = runQa(["--json", "--no-prescreen", SAME]);
  check("基线：无 identity 字段、无身份文案，退出码为 0/1/2", () => {
    ok(Array.isArray(base.json) && base.json.length === 1, "JSON 输出异常：" + dump(base));
    ok([0, 1, 2].includes(base.status), "退出码 " + base.status);
    ok(!("identity" in base.json[0]), "未传 --identity-src 不应出现 identity 字段");
    const all = [...(base.json[0].reasons || []), ...(base.json[0].warns || [])].join("\n");
    ok(!all.includes("身份"), "未传 --identity-src 不应出现身份文案：" + all.slice(0, 200));
  });
  const baseRecRun = runQa(["--json", "--no-prescreen", "--record", SAME]);
  check("基线 --record：账本不写 identity 字段，verdict 与基线一致", () => {
    const rec = readLedger(LEDGER_BASE, SAME);
    ok(!("identity" in rec), "基线账本不应有 identity");
    eq(rec.verdict, base.json[0].verdict, "账本 verdict");
    eq(baseRecRun.status, base.status, "退出码");
  });
  const baseDiff = runQa(["--json", "--no-prescreen", DIFF]);

  console.log("== B. 同图 + 身份门槛通过");
  const same = runQa(["--json", "--no-prescreen", "--identity-src", SRC, "--min-identity", "0.01", SAME], { QQB_QA_LEDGER: LEDGER_ID });
  check("同图 + --identity-src + --min-identity 0.01：identity 存在、KEEP、判定不因身份改变", () => {
    const r = same.json?.[0];
    ok(r && r.identity && typeof r.identity === "object", "缺少 identity 字段：" + dump(same));
    eq(r.identity.verdict, "KEEP", "identity.verdict");
    eq(r.identity.backend, "classic_cv", "identity.backend");
    ok(typeof r.identity.identity === "number" && r.identity.identity >= 0.01, "similarity=" + r.identity.identity);
    eq(r.verdict, base.json[0].verdict, "KEEP 不应改变判定");
    eq(same.status, base.status, "KEEP 不应改变退出码");
    ok(!(r.reasons || []).some((x) => String(x).includes("身份")), "KEEP 不应追加身份 reason");
  });

  console.log("== C. 不同图 + 高门槛");
  const diffGate = runQa(["--json", "--no-prescreen", "--identity-src", SRC, "--min-identity", "0.99", "--record", DIFF], { QQB_QA_LEDGER: LEDGER_ID });
  check("明显不同图 + --min-identity 0.99：FAIL、reasons 含身份文案、退出码 1，账本保存", () => {
    const r = diffGate.json?.[0];
    ok(r && r.identity, "缺少 identity 字段：" + dump(diffGate));
    eq(r.identity.verdict, "DIFFERENT", "identity.verdict");
    ok(typeof r.identity.identity === "number" && r.identity.identity < 0.65, "similarity 应低于 classic DIFFERENT 线：" + r.identity.identity);
    eq(r.identity.passed, false, "identity.passed");
    eq(r.verdict, "FAIL", "verdict");
    ok((r.reasons || []).some((x) => String(x).includes("身份")), "reasons 应含身份文案：" + JSON.stringify(r.reasons));
    eq(diffGate.status, 1, "退出码");
    const rec = readLedger(LEDGER_ID, DIFF);
    ok(rec.identity && rec.identity.verdict === "DIFFERENT" && rec.identity.backend === "classic_cv", "账本 identity 未保存");
    eq(rec.verdict, "FAIL", "账本 verdict");
  });

  console.log("== D. 只传 --identity-src（无门槛）");
  const diffNoMin = runQa(["--json", "--no-prescreen", "--identity-src", SRC, "--record", DIFF], { QQB_QA_LEDGER: LEDGER_NOMIN });
  check("不同图无门槛：classic_cv DIFFERENT 只告警不否决，账本保存 identity", () => {
    const r = diffNoMin.json?.[0];
    ok(r && r.identity, "缺少 identity 字段：" + dump(diffNoMin));
    eq(r.identity.verdict, "DIFFERENT", "identity.verdict");
    ok(!(r.reasons || []).some((x) => String(x).includes("身份")), "无硬门槛时不应追加身份 reason");
    ok((r.warns || []).some((x) => String(x).includes("身份") && String(x).includes("classic_cv")), "应追加 classic_cv 弱指标告警：" + JSON.stringify(r.warns));
    ok(r.verdict !== "NEED_EYES", "classic_cv DIFFERENT 不应升级 NEED_EYES");
    eq(r.verdict, baseDiff.json?.[0]?.verdict === "FAIL" ? "FAIL" : "WARN", "不因身份 FAIL");
    const rec = readLedger(LEDGER_NOMIN, DIFF);
    eq(rec.identity?.verdict, "DIFFERENT", "账本 identity.verdict");
    eq(rec.identity?.backend, "classic_cv", "账本 identity.backend");
  });
  const sameNoMin = runQa(["--json", "--no-prescreen", "--identity-src", SRC, "--record", SAME], { QQB_QA_LEDGER: LEDGER_NOMIN });
  check("同图无门槛：identity KEEP、判定不变、record 保存 identity", () => {
    const r = sameNoMin.json?.[0];
    ok(r && r.identity, "缺少 identity 字段：" + dump(sameNoMin));
    eq(r.identity.verdict, "KEEP", "identity.verdict");
    eq(r.verdict, base.json[0].verdict, "判定应与基线一致");
    const rec = readLedger(LEDGER_NOMIN, SAME);
    eq(rec.identity?.verdict, "KEEP", "账本 identity.verdict");
    eq(rec.verdict, base.json[0].verdict, "账本 verdict");
  });

  console.log("== E. 参数校验与 hand-probe 透传");
  const badArgs = runQa(["--json", "--no-prescreen", "--min-identity", "0.5", SAME]);
  check("--min-identity 缺 --identity-src：argparse 报错退出 2", () => {
    eq(badArgs.status, 2, "退出码");
    ok(String(badArgs.stderr).includes("--identity-src"), "stderr 应提示 --identity-src：" + badArgs.stderr.slice(0, 200));
  });
  const handProbe = runQa(["--json", "--no-prescreen", "--identity-src", SRC, "--hand-probe", SAME], { QQB_QA_LEDGER: LEDGER_ID });
  check("--hand-probe 透传给 identity_check.py：只记录不硬判", () => {
    const r = handProbe.json?.[0];
    ok(r && r.identity, "缺少 identity 字段：" + dump(handProbe));
    ok("hand_probe" in r.identity, "identity 结果应包含 hand_probe（--hand-probe 已转发）");
    eq(r.identity.verdict, "KEEP", "hand-probe 不应改变身份判定");
    eq(r.verdict, base.json[0].verdict, "hand-probe 不应改变总检判定");
  });
} catch (error) {
  failures.push({ name: "未捕获异常", error: String(error?.stack ?? error) });
  console.log("  FAIL 未捕获异常\n       " + String(error?.stack ?? error));
} finally {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* Windows 偶发占用 */ }
}

const total = passed + failures.length;
console.log("\n== 结果");
console.log("   通过 " + passed + "/" + total);
if (failures.length) {
  console.log("   失败：");
  for (const f of failures) console.log("     - " + f.name + "：" + f.error);
  process.exit(1);
}
console.log("   OK：身份关接线（旧行为/同图 KEEP/不同图硬门槛 FAIL/无门槛记录/参数校验/hand-probe）全部通过。");
