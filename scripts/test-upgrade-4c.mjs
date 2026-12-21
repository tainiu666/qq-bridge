// 纯离线行为回归：拆出的 comfy_payload 模块 + comfy_flow 实际提交接线。
// 只用内置模块与合成节点图，不读真实配置/状态，不联网，不启动服务，不跳过。
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const jobRoot = path.resolve(scriptDir, "..");
const toolsDir = path.join(jobRoot, "tools");
// 主仓库用 .tmp，隔离派工目录仍用 .dispatch-tmp。
const isolatedJob = /^job-[0-9a-f-]+$/i.test(path.basename(jobRoot));
const tmpRoot = path.join(jobRoot, isolatedJob ? ".dispatch-tmp" : ".tmp");
fs.mkdirSync(tmpRoot, { recursive: true });
const tmpDir = fs.mkdtempSync(path.join(tmpRoot, "upgrade-4c-"));
const probePath = path.join(tmpDir, "probe.py");

const probeLines = [
  "import contextlib",
  "import json",
  "import os",
  "import sys",
  "",
  "TOOLS = sys.argv[1]",
  "sys.path.insert(0, TOOLS)",
  "",
  "state = {\"passed\": 0, \"failures\": []}",
  "",
  "",
  "def ok(name, cond):",
  "    if cond:",
  "        state[\"passed\"] += 1",
  "    else:",
  "        state[\"failures\"].append(name)",
  "",
  "",
  "def raises(exc, fn, needle=None):",
  "    try:",
  "        fn()",
  "    except exc as e:",
  "        if needle is not None and needle not in str(e):",
  "            state[\"failures\"].append(\"needle %r not in %r\" % (needle, str(e)))",
  "        else:",
  "            state[\"passed\"] += 1",
  "        return e",
  "    except BaseException as e:",
  "        state[\"failures\"].append(\"wrong exception %s: %s\" % (type(e).__name__, e))",
  "        return None",
  "    state[\"failures\"].append(\"did not raise %s\" % exc.__name__)",
  "    return None",
  "",
  "",
  "def graph():",
  "    return {",
  "        \"1\": {\"class_type\": \"CheckpointLoaderSimple\",",
  "              \"inputs\": {\"ckpt_name\": \"synthetic.safetensors\"},",
  "              \"_meta\": {\"title\": \"load\"}},",
  "        \"2\": {\"class_type\": \"CLIPTextEncode\",",
  "              \"inputs\": {\"text\": \"synthetic prompt\", \"clip\": [\"1\", 1]}},",
  "        \"3\": {\"class_type\": \"KSampler\",",
  "              \"inputs\": {\"seed\": 42, \"steps\": 28, \"cfg\": 5.5, \"denoise\": 1.0,",
  "                         \"model\": [\"1\", 0], \"positive\": [\"2\", 0], \"negative\": [\"2\", 0],",
  "                         \"latent_image\": [\"1\", 2], \"sampler_name\": \"dpmpp_2m\",",
  "                         \"scheduler\": \"karras\", \"flag\": True, \"none\": None,",
  "                         \"nested\": {\"a\": [1, 2.5, \"x\"]}}},",
  "        \"4\": {\"class_type\": \"SaveImage\",",
  "              \"inputs\": {\"images\": [\"3\", 0], \"filename_prefix\": \"flow/test\"}},",
  "    }",
  "",
  "",
  "import comfy_payload as cp",
  "",
  "ok(\"exports\", all(hasattr(cp, n) for n in (",
  "    \"prompt_payload\", \"check_style_tag\", \"parse_hires\", \"_parse_hires\",",
  "    \"validate_workflow\", \"validate_payload\", \"PayloadError\")))",
  "ok(\"payloaderror is valueerror\", issubclass(cp.PayloadError, ValueError))",
  "src = open(os.path.join(TOOLS, \"comfy_payload.py\"), encoding=\"utf-8\").read()",
  "ok(\"pure module does not import comfy_flow\",",
  "   \"import comfy_flow\" not in src and \"from comfy_flow\" not in src)",
  "ok(\"pure module has no network or file io\",",
  "   all(word not in src for word in (\"urllib\", \"socket\", \"subprocess\", \"open(\")))",
  "",
  "ok(\"tag none\", cp.check_style_tag(\"t1\", None) == \"t1\")",
  "ok(\"tag standard\", cp.check_style_tag(\"t1\", \"standard\") == \"t1\")",
  "ok(\"tag empty\", cp.check_style_tag(\"t1\", \"\") == \"t1\")",
  "ok(\"tag style\", cp.check_style_tag(\"t1\", \"anime\") == \"t1_anime\")",
  "ok(\"tag default tag\", cp.check_style_tag(\"\", \"anime\") == \"_anime\")",
  "",
  "ok(\"hires none\", cp.parse_hires(None) == (1.5, 0.45, 12))",
  "ok(\"hires empty\", cp.parse_hires(\"\") == (1.5, 0.45, 12))",
  "ok(\"hires true\", cp.parse_hires(True) == (1.5, 0.45, 12))",
  "ok(\"hires full\", cp.parse_hires(\"2:0.5:20\") == (2.0, 0.5, 20))",
  "ok(\"hires scale only\", cp.parse_hires(\"2\") == (2.0, 0.45, 12))",
  "ok(\"hires scale den\", cp.parse_hires(\"2:0.5\") == (2.0, 0.5, 12))",
  "ok(\"hires keep default den\", cp.parse_hires(\"2::8\") == (2.0, 0.45, 8))",
  "ok(\"hires custom defaults\", cp.parse_hires(\"\", defaults=(2.0, 0.3, 10)) == (2.0, 0.3, 10))",
  "ok(\"hires alias\", cp._parse_hires is cp.parse_hires)",
  "for bad in (\"nan\", \"inf\", \"-inf\", \"1:nan:5\", \"1:inf:5\", \"1:0.5:inf\", \"0:0.5:5\",",
  "            \"-1:0.5:5\", \"1:1.5:5\", \"1:-0.1:5\", \"1:0.5:0\", \"abc\", \"1:x:3\", \"1:2:3:4\"):",
  "    raises(SystemExit, lambda bad=bad: cp.parse_hires(bad), \"--hires\")",
  "raises(SystemExit, lambda: cp.parse_hires(None, defaults=(float(\"nan\"), 0.45, 12)), \"--hires\")",
  "raises(SystemExit, lambda: cp.parse_hires(\"1\", defaults=(1.5, 0.45, float(\"inf\"))), \"--hires\")",
  "",
  "g = graph()",
  "pl = cp.prompt_payload(g, \"client-abc\")",
  "ok(\"payload keys\", set(pl.keys()) == {\"prompt\", \"client_id\"})",
  "ok(\"payload prompt identity\", pl[\"prompt\"] is g)",
  "ok(\"payload client\", pl[\"client_id\"] == \"client-abc\")",
  "ok(\"payload strict json\", json.loads(json.dumps(pl, allow_nan=False)) == pl)",
  "ok(\"payload validate identity\", cp.validate_payload(pl) is pl)",
  "ok(\"style metadata\", cp.prompt_payload(g, \"c\", \"anime\").get(\"extra_data\") ==",
  "   {\"extra_pnginfo\": {\"qq_check_style\": \"anime\"}})",
  "ok(\"standard no metadata\", \"extra_data\" not in cp.prompt_payload(g, \"c\", \"standard\"))",
  "ok(\"none no metadata\", \"extra_data\" not in cp.prompt_payload(g, \"c\", None))",
  "ok(\"empty style no metadata\", \"extra_data\" not in cp.prompt_payload(g, \"c\", \"\"))",
  "multi = {\"1\": {\"class_type\": \"X\", \"inputs\": {}},",
  "         \"2\": {\"class_type\": \"Y\", \"inputs\": {\"items\": [[\"1\", 0], [\"1\", 0]]}}}",
  "ok(\"link list valid\", cp.prompt_payload(multi, \"c\")[\"prompt\"] is multi)",
  "",
  "bad_graphs = [",
  "    (\"list\", []), (\"none\", None), (\"empty\", {}), (\"str\", \"x\"),",
  "    (\"node list\", {\"1\": []}),",
  "    (\"missing class\", {\"1\": {\"inputs\": {}}}),",
  "    (\"empty class\", {\"1\": {\"class_type\": \"  \", \"inputs\": {}}}),",
  "    (\"class int\", {\"1\": {\"class_type\": 5, \"inputs\": {}}}),",
  "    (\"missing inputs\", {\"1\": {\"class_type\": \"X\"}}),",
  "    (\"inputs list\", {\"1\": {\"class_type\": \"X\", \"inputs\": []}}),",
  "    (\"dangling link\", {\"1\": {\"class_type\": \"X\", \"inputs\": {\"a\": [\"9\", 0]}}}),",
  "    (\"negative slot\", {\"1\": {\"class_type\": \"X\", \"inputs\": {\"a\": [\"1\", -1]}}}),",
  "    (\"nan input\", {\"1\": {\"class_type\": \"X\", \"inputs\": {\"a\": float(\"nan\")}}}),",
  "    (\"inf input\", {\"1\": {\"class_type\": \"X\", \"inputs\": {\"a\": float(\"inf\")}}}),",
  "    (\"-inf nested\", {\"1\": {\"class_type\": \"X\", \"inputs\": {\"a\": [1, {\"b\": float(\"-inf\")}]}}}),",
  "    (\"object input\", {\"1\": {\"class_type\": \"X\", \"inputs\": {\"a\": object()}}}),",
  "    (\"bytes input\", {\"1\": {\"class_type\": \"X\", \"inputs\": {\"a\": b\"x\"}}}),",
  "    (\"nan meta\", {\"1\": {\"class_type\": \"X\", \"inputs\": {}, \"_meta\": {\"x\": float(\"nan\")}}}),",
  "    (\"bad node key\", {\"\": {\"class_type\": \"X\", \"inputs\": {}}}),",
  "    (\"bad input key\", {\"1\": {\"class_type\": \"X\", \"inputs\": {1: \"x\"}}}),",
  "]",
  "for name, bad in bad_graphs:",
  "    raises(cp.PayloadError, lambda bad=bad: cp.prompt_payload(bad, \"c\"))",
  "raises(cp.PayloadError, lambda: cp.prompt_payload(graph(), \"\"), \"client_id\")",
  "raises(cp.PayloadError, lambda: cp.prompt_payload(graph(), None), \"client_id\")",
  "raises(cp.PayloadError, lambda: cp.prompt_payload(graph(), 5), \"client_id\")",
  "raises(cp.PayloadError, lambda: cp.prompt_payload(graph(), \"c\", 5), \"check_style\")",
  "raises(cp.PayloadError, lambda: cp.validate_payload(",
  "    {\"prompt\": graph(), \"client_id\": \"c\", \"extra_data\": {\"x\": float(\"nan\")}}), \"extra_data\")",
  "raises(cp.PayloadError, lambda: cp.validate_payload(",
  "    {\"prompt\": graph(), \"client_id\": \"c\", \"extra_data\": {\"x\": object()}}), \"extra_data\")",
  "raises(cp.PayloadError, lambda: cp.validate_payload({\"client_id\": \"c\"}), \"prompt\")",
  "",
  "import comfy_flow as cf",
  "ok(\"reexport prompt_payload\", cf.prompt_payload is cp.prompt_payload)",
  "ok(\"reexport check_style_tag\", cf.check_style_tag is cp.check_style_tag)",
  "ok(\"reexport _parse_hires\", cf._parse_hires is cp.parse_hires)",
  "",
  "events = []",
  "calls = {\"json\": [], \"reconcile\": 0}",
  "",
  "",
  "@contextlib.contextmanager",
  "def fake_lease(*args, **kwargs):",
  "    events.append(\"lease_enter\")",
  "    try:",
  "        yield {\"lease_file\": \"synthetic\", \"lease_wait_ms\": 0, \"note\": \"synthetic\"}",
  "    finally:",
  "        events.append(\"lease_exit\")",
  "",
  "",
  "def fake_json(path, payload=None, timeout=30, headers=None):",
  "    events.append(\"json\")",
  "    calls[\"json\"].append((path, payload, timeout))",
  "    return {\"prompt_id\": \"pid-synthetic\"}",
  "",
  "",
  "def fake_reconcile(comfy_url, timing=None):",
  "    calls[\"reconcile\"] += 1",
  "    events.append(\"reconcile\")",
  "    if timing is not None:",
  "        timing[\"reconciled\"] = []",
  "    return []",
  "",
  "",
  "names = (\"_json\", \"_reconcile_for_submit\", \"draw_lease\", \"append_job\", \"update_job\",",
  "         \"new_job_id\", \"wait_for_images\", \"history_timing\", \"jobs_now_ms\")",
  "orig = {name: getattr(cf, name) for name in names}",
  "cf._json = fake_json",
  "cf._reconcile_for_submit = fake_reconcile",
  "cf.draw_lease = fake_lease",
  "cf.append_job = lambda rec: True",
  "cf.update_job = lambda *a, **k: None",
  "cf.new_job_id = lambda: \"job-synthetic\"",
  "cf.wait_for_images = lambda *a, **k: ([], {})",
  "cf.history_timing = lambda *a, **k: {}",
  "cf.jobs_now_ms = lambda: 0",
  "",
  "bad = graph()",
  "bad[\"3\"][\"inputs\"][\"cfg\"] = float(\"nan\")",
  "raises(cp.PayloadError, lambda: cf.submit(bad, [\"4\"], timeout=60, out_dir=\"synthetic-out\"))",
  "ok(\"invalid submit no side effects\", calls[\"json\"] == [] and calls[\"reconcile\"] == 0 and events == [])",
  "bad2 = {\"1\": {\"class_type\": \"X\", \"inputs\": {\"a\": [\"404\", 0]}}}",
  "raises(cp.PayloadError, lambda: cf.submit(bad2, [\"1\"], timeout=60, out_dir=\"synthetic-out\"))",
  "ok(\"corrupt submit no side effects\", calls[\"json\"] == [] and calls[\"reconcile\"] == 0 and events == [])",
  "",
  "events.clear()",
  "calls[\"json\"].clear()",
  "g = graph()",
  "timing_box = {}",
  "res = cf.submit(g, [\"4\"], timeout=60, out_dir=\"synthetic-out\", check_style=\"anime\",",
  "                timing=timing_box, engine=\"flow\", base=\"illustrious\", seed=7)",
  "ok(\"valid submit returns files\", res == [])",
  "ok(\"valid submit event order\", events == [\"reconcile\", \"lease_enter\", \"json\", \"lease_exit\"])",
  "ok(\"valid submit json count\", len(calls[\"json\"]) == 1)",
  "path, payload, timeout = calls[\"json\"][0]",
  "ok(\"submit path\", path == \"/prompt\")",
  "ok(\"submit payload keys\", set(payload.keys()) == {\"prompt\", \"client_id\", \"extra_data\"})",
  "ok(\"submit prompt graph\", payload[\"prompt\"] is g)",
  "ok(\"submit client id\", isinstance(payload[\"client_id\"], str) and len(payload[\"client_id\"]) == 32)",
  "ok(\"submit metadata\", payload[\"extra_data\"] == {\"extra_pnginfo\": {\"qq_check_style\": \"anime\"}})",
  "ok(\"submit timeout bounded\", 0 < timeout <= 60)",
  "ok(\"submit strict json\", json.loads(json.dumps(payload, allow_nan=False)) == payload)",
  "ok(\"submit timing fields\", timing_box == {\"reconciled\": [], \"job_id\": \"job-synthetic\", \"prompt_id\": \"pid-synthetic\"})",
  "",
  "events.clear()",
  "calls[\"json\"].clear()",
  "cf.submit(graph(), [\"4\"], timeout=60, out_dir=\"synthetic-out\")",
  "ok(\"submit default no metadata\", \"extra_data\" not in calls[\"json\"][0][1])",
  "ok(\"submit default payload prompt\", calls[\"json\"][0][1][\"prompt\"] is not g)",
  "",
  "events.clear()",
  "calls[\"json\"].clear()",
  "raises(RuntimeError, lambda: cf.submit(graph(), [\"4\"], timeout=0))",
  "ok(\"zero timeout no side effects\", events == [] and calls[\"json\"] == [])",
  "",
  "for name, value in orig.items():",
  "    setattr(cf, name, value)",
  "",
  "for failure in state[\"failures\"]:",
  "    print(\"FAIL: \" + str(failure))",
  "print(\"PY_TESTS passed=%d failed=%d\" % (state[\"passed\"], len(state[\"failures\"])))",
  "sys.exit(1 if state[\"failures\"] else 0)"
];
fs.writeFileSync(probePath, probeLines.join("\n") + "\n", "utf8");

const candidates = [
  process.env.PYTHON,
  path.join(os.homedir(), ".dsh", "dsh-runtimes", "dsh-primary-runtime", "dependencies", "python", "python.exe"),
  "python",
  "python3",
].filter(Boolean);
let python = null;
for (const candidate of candidates) {
  const probe = spawnSync(candidate, ["--version"], {
    windowsHide: true,
    encoding: "utf8",
    timeout: 15000,
  });
  if (!probe.error && probe.status === 0) {
    python = candidate;
    break;
  }
}
if (!python) {
  console.error("FAIL: 找不到可用的 Python 解释器（不跳过测试）");
  fs.rmSync(tmpDir, { recursive: true, force: true });
  process.exit(1);
}

let status = 1;
try {
  const run = spawnSync(python, ["-B", probePath, toolsDir], {
    cwd: jobRoot,
    windowsHide: true,
    encoding: "utf8",
    timeout: 120000,
    maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
  });
  if (run.error) {
    console.error("FAIL: 运行 Python 探针失败: " + run.error.message);
  } else {
    if (run.stdout) process.stdout.write(run.stdout);
    if (run.stderr) process.stderr.write(run.stderr);
    if (run.status !== 0) {
      console.error("FAIL: test-upgrade-4c 未通过（exit=" + run.status + "）");
    } else {
      console.log("PASS: test-upgrade-4c");
    }
    status = run.status === 0 ? 0 : 1;
  }
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
process.exit(status);
