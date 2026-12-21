// 离线验收：tools/draw_score.py 的 fish_score 缓存/worker回退、draft_budget、free_vram_mb
// 仅使用合成数据与本机 127.0.0.1 mock，不联网、不触碰正式服务、不出图。
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const TMP_ROOT = path.join(ROOT, ".dispatch-tmp");
fs.mkdirSync(TMP_ROOT, { recursive: true });
const TMP = fs.mkdtempSync(path.join(TMP_ROOT, "up-cache-test-"));

function resolvePython() {
  const explicit = [process.env.UP_CACHE_PYTHON, process.env.PYTHON, process.env.DSH_PYTHON, process.env.COMFY_PY].filter(Boolean);
  for (const p of explicit) {
    if (fs.existsSync(p)) return p;
  }
  const probeArgs = ["-c", "import sys; print(sys.executable)"];
  const probes = [];
  if (process.platform === "win32") {
    probes.push(["python", probeArgs]);
    probes.push([process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", "python -c \"import sys; print(sys.executable)\""]]);
    probes.push(["py", ["-3", ...probeArgs]]);
  } else {
    probes.push(["python3", probeArgs]);
    probes.push(["python", probeArgs]);
  }
  for (const [cmd, args] of probes) {
    const r = spawnSync(cmd, args, { encoding: "utf8", windowsHide: true });
    if (r.status !== 0) continue;
    const lines = String(r.stdout || "").trim().split(/\r?\n/).filter(Boolean);
    const exe = lines[lines.length - 1];
    if (exe && fs.existsSync(exe)) return exe;
  }
  if (process.platform === "win32" && process.env.USERPROFILE) {
    const p = path.join(process.env.USERPROFILE, ".dsh", "dsh-runtimes", "dsh-primary-runtime", "dependencies", "python", "python.exe");
    if (fs.existsSync(p)) return p;
  }
  throw new Error("找不到可用的 Python 解释器（可用 UP_CACHE_PYTHON/PYTHON/DSH_PYTHON 指定）");
}

const FAKE_TOOLS = path.join(TMP, "fake_tools");
const fakeScript = "# -*- coding: utf-8 -*-\nimport json\nimport os\nimport sys\nhere = os.path.dirname(os.path.abspath(__file__))\nargs = sys.argv[1:]\nstyle = \"\"\nif \"--style\" in args:\n    i = args.index(\"--style\")\n    if i + 1 < len(args):\n        style = args[i + 1]\npath = args[-1]\nwith open(os.path.join(here, \"calls.log\"), \"a\", encoding=\"utf-8\") as f:\n    f.write(style + \"\\t\" + path + \"\\n\")\nif not os.path.exists(path):\n    print(json.dumps([{\"file\": path, \"error\": \"not found\"}]))\nelse:\n    scores = {\"\": 80.0, \"standard\": 80.0, \"soft\": 75.5, \"monochrome\": 90.0, \"low_key\": 70.0}\n    score = scores.get(style, 66.0)\n    item = {\"file\": os.path.basename(path), \"score\": score, \"verdict\": \"PASS\" if score >= 85 else \"RETRY\", \"style\": style or \"standard\", \"issues\": []}\n    print(json.dumps([item], ensure_ascii=False))";
const pythonCode = "# -*- coding: utf-8 -*-\nimport http.server\nimport json\nimport os\nimport sys\nimport threading\nimport time\nfrom pathlib import Path\n\nTOOLS = Path(os.environ[\"DRAW_SCORE_TOOLS\"])\nTMP = Path(os.environ[\"TEST_TMP\"])\nFAKE_TOOLS = Path(os.environ[\"FAKE_TOOLS\"])\nsys.path.insert(0, str(TOOLS))\nimport draw_score\n\n_checks = 0\n\ndef ok(name, cond, detail=\"\"):\n    global _checks\n    if not cond:\n        raise AssertionError(name + (\": \" + str(detail) if detail else \"\"))\n    _checks += 1\n    print(\"ok - \" + name)\n\ndef calls():\n    p = FAKE_TOOLS / \"calls.log\"\n    if not p.exists():\n        return 0\n    return len([x for x in p.read_text(encoding=\"utf-8\").splitlines() if x.strip()])\n\ndraw_score.PY = sys.executable\ndraw_score.clear_cache()\ndraw_score.TOOLS = str(FAKE_TOOLS)\nos.environ[\"QQB_QA_WORKER\"] = \"0\"\nos.environ[\"QQB_QA_WORKER_FILE\"] = str(TMP / \"missing-state.json\")\n\n# ---- draft_budget ----\nok(\"draft_budget 全未知保持\", draw_score.draft_budget(4, None, None, None) == 4)\nok(\"draft_budget 时间显存充足保持\", draw_score.draft_budget(4, 600, 8192, [30, 30]) == 4)\nok(\"draft_budget 显存未知时间充足保持\", draw_score.draft_budget(4, 600, None, [30, 30]) == 4)\nok(\"draft_budget 时间未知显存充足保持\", draw_score.draft_budget(4, None, 8192, [30]) == 4)\nok(\"draft_budget 耗时未知保持\", draw_score.draft_budget(4, 10000, 8192, None) == 4)\nok(\"draft_budget 空历史保持\", draw_score.draft_budget(4, 10000, 8192, []) == 4)\nok(\"draft_budget 时间紧张压到1\", draw_score.draft_budget(4, 30, 8192, [60, 60]) == 1)\nok(\"draft_budget 剩余时间为0压到1\", draw_score.draft_budget(4, 0, 8192, None) == 1)\nok(\"draft_budget 显存紧张减量\", draw_score.draft_budget(4, None, 200, [30]) == 1)\nok(\"draft_budget 显存一般减量\", 1 <= draw_score.draft_budget(4, 10000, 1500, None) < 4)\nmid = draw_score.draft_budget(4, 100, None, [30, 30])\nok(\"draft_budget 时间部分减量\", 1 <= mid < 4, mid)\nok(\"draft_budget 非法值保持未知\", draw_score.draft_budget(3, \"abc\", \"bad\", [\"x\", -1]) == 3)\nok(\"draft_budget 单张固定1\", draw_score.draft_budget(1, 0, 0, [100]) == 1)\nok(\"draft_budget 非正请求兜底1\", draw_score.draft_budget(0, 600, 8192, [30]) == 1)\nloops = 0\nfor req in (1, 2, 3, 5, 8):\n    for rem in (None, 0, 1, 5, 50, 10000):\n        for free in (None, 0, 100, 1500, 8192, True, float(\"nan\")):\n            for hist in (None, [], [0], [10, 20], [-1, 1000, float(\"nan\")], (12.5, 7.5)):\n                v = draw_score.draft_budget(req, rem, free, hist)\n                if not (isinstance(v, int) and not isinstance(v, bool) and 1 <= v <= req):\n                    raise AssertionError(\"draft_budget 范围: %r -> %r\" % ((req, rem, free, hist), v))\n                loops += 1\nprint(\"ok - draft_budget 组合范围校验 (%d)\" % loops)\n_checks += 1\n\n# ---- fish_score 旧命令 + 缓存 ----\nimg = TMP / \"第一 张 space.png\"\nimg.write_bytes(b\"content-1\")\nbefore = calls()\nr1 = draw_score.fish_score(str(img), None)\nok(\"fish_score 旧命令返回二元组\", isinstance(r1, tuple) and len(r1) == 2 and isinstance(r1[0], float) and isinstance(r1[1], dict), r1)\nok(\"fish_score 旧命令分数\", r1[0] == 80.0 and r1[1][\"score\"] == 80.0, r1)\nok(\"fish_score 旧命令文件名为basename\", r1[1][\"file\"] == img.name, r1[1].get(\"file\"))\nok(\"fish_score 首次调用执行旧命令\", calls() == before + 1, calls())\nr1[1][\"file\"] = \"mutated\"\nr2 = draw_score.fish_score(str(img), None)\nok(\"fish_score 二次命中缓存且不被污染\", r2[0] == 80.0 and r2[1][\"file\"] == img.name and calls() == before + 1, (r2, calls()))\nr3 = draw_score.fish_score(str(img), \"soft\")\nok(\"fish_score 风格变化缓存失效\", r3[0] == 75.5 and calls() == before + 2, (r3, calls()))\nr4 = draw_score.fish_score(str(img), \"monochrome\")\nok(\"fish_score mono 分数\", r4[0] == 90.0 and r4[1][\"style\"] == \"monochrome\", r4)\nimg.write_bytes(b\"content-2-changed\")\nr5 = draw_score.fish_score(str(img), None)\nok(\"fish_score 内容变化缓存失效\", r5[0] == 80.0 and calls() == before + 4, (r5, calls()))\ncopy_img = TMP / \"副本 copy.png\"\ncopy_img.write_bytes(img.read_bytes())\nbase_calls = calls()\nr6 = draw_score.fish_score(str(copy_img), None)\nok(\"fish_score 同内容不同路径共享缓存\", r6[0] == 80.0 and r6[1][\"file\"] == copy_img.name and calls() == base_calls, (r6, calls()))\nold_version = draw_score.CACHE_VERSION\ndraw_score.CACHE_VERSION = str(old_version) + \"-test-v2\"\nr7 = draw_score.fish_score(str(img), None)\nok(\"fish_score 版本变化缓存失效\", r7[0] == 80.0 and calls() == base_calls + 1, (r7, calls()))\ndraw_score.CACHE_VERSION = old_version\n\n# ---- 有界缓存与 LRU ----\ndraw_score.clear_cache()\ndraw_score.CACHE_LIMIT = 2\nfiles = []\nfor i in range(3):\n    p = TMP / (\"bounded-%d.png\" % i)\n    p.write_bytes((\"bounded-%d\" % i).encode(\"utf-8\"))\n    files.append(p)\nc0 = calls()\nfor p in files:\n    draw_score.fish_score(str(p), None)\nok(\"cache 有界且条目上限生效\", draw_score.cache_size() == 2, draw_score.cache_size())\nok(\"cache 三次不同内容各执行一次\", calls() == c0 + 3, calls())\ndraw_score.fish_score(str(files[0]), None)\nok(\"cache LRU 淘汰最旧项\", calls() == c0 + 4 and draw_score.cache_size() == 2, (calls(), draw_score.cache_size()))\ndraw_score.fish_score(str(files[2]), None)\nok(\"cache 最近项仍命中\", calls() == c0 + 4, calls())\ndraw_score.CACHE_LIMIT = 64\ndraw_score.clear_cache()\n\n# ---- 失败返回 None ----\nmissing = TMP / \"not-there.png\"\nok(\"fish_score 文件不存在返回None\", draw_score.fish_score(str(missing), None) is None)\ndraw_score.TOOLS = str(TMP / \"no-such-tools\")\nok(\"fish_score 脚本缺失返回None\", draw_score.fish_score(str(img), None) is None)\ndraw_score.TOOLS = str(FAKE_TOOLS)\ndraw_score.clear_cache()\n\n# ---- 常驻 worker 优先 + 失败回退 ----\nclass MockWorker(http.server.ThreadingHTTPServer):\n    daemon_threads = True\n\nwstate = {\"mode\": \"ok\", \"requests\": []}\n\nclass WorkerHandler(http.server.BaseHTTPRequestHandler):\n    def log_message(self, *args):\n        pass\n    def _reply(self, code, payload):\n        raw = json.dumps(payload, ensure_ascii=False).encode(\"utf-8\")\n        self.send_response(code)\n        self.send_header(\"Content-Type\", \"application/json\")\n        self.send_header(\"Content-Length\", str(len(raw)))\n        self.end_headers()\n        try:\n            self.wfile.write(raw)\n        except Exception:\n            pass\n    def do_POST(self):\n        length = int(self.headers.get(\"Content-Length\") or 0)\n        raw = self.rfile.read(length) if length else b\"{}\"\n        try:\n            body = json.loads(raw.decode(\"utf-8\"))\n        except Exception:\n            body = {}\n        wstate[\"requests\"].append({\"path\": self.path, \"token\": self.headers.get(\"X-QA-Token\"), \"body\": body})\n        if self.path != \"/fish\":\n            self._reply(404, {\"error\": \"no\"})\n            return\n        mode = wstate[\"mode\"]\n        if mode == \"ok\":\n            self._reply(200, {\"file\": os.path.basename(str(body.get(\"image\", \"\"))), \"score\": 77.7, \"verdict\": \"RETRY\", \"style\": body.get(\"style\") or \"standard\", \"issues\": [], \"worker\": True})\n        elif mode == \"error\":\n            self._reply(200, {\"file\": body.get(\"image\"), \"error\": \"mock evaluate failed\"})\n        elif mode == \"http500\":\n            self._reply(500, {\"error\": \"boom\"})\n        else:\n            self._reply(200, {\"file\": body.get(\"image\")})\n\nworker = MockWorker((\"127.0.0.1\", 0), WorkerHandler)\nwport = worker.server_address[1]\nwthread = threading.Thread(target=worker.serve_forever, daemon=True)\nwthread.start()\nstate_file = TMP / \"worker-state.json\"\nstate_file.write_text(json.dumps({\"version\": 1, \"port\": wport, \"token\": \"tok-test\", \"pid\": os.getpid()}), encoding=\"utf-8\")\nos.environ[\"QQB_QA_WORKER_FILE\"] = str(state_file)\nos.environ.pop(\"QQB_QA_WORKER\", None)\ndraw_score.clear_cache()\n\nwimg = TMP / \"worker 图.png\"\nwimg.write_bytes(b\"worker-content-1\")\nbefore = calls()\nwr = draw_score.fish_score(str(wimg), \"soft\")\nok(\"worker 优先返回结果\", wr is not None and wr[0] == 77.7 and wr[1].get(\"worker\") is True and wr[1].get(\"style\") == \"soft\", wr)\nok(\"worker 请求格式正确\", len(wstate[\"requests\"]) == 1 and wstate[\"requests\"][0][\"path\"] == \"/fish\" and wstate[\"requests\"][0][\"token\"] == \"tok-test\", wstate[\"requests\"])\nreq_body = wstate[\"requests\"][0][\"body\"] if wstate[\"requests\"] else {}\nok(\"worker 请求参数完整\", req_body.get(\"image\") == os.path.abspath(str(wimg)) and req_body.get(\"style\") == \"soft\" and req_body.get(\"ignoreSize\") is False and req_body.get(\"profile\") == \"auto\", req_body)\nok(\"worker 成功时不再跑旧命令\", calls() == before, calls())\nwr2 = draw_score.fish_score(str(wimg), \"soft\")\nok(\"worker 结果写入缓存\", wr2 is not None and wr2[0] == 77.7 and len(wstate[\"requests\"]) == 1 and calls() == before, (wr2, len(wstate[\"requests\"]), calls()))\nwstate[\"mode\"] = \"error\"\nwr3 = draw_score.fish_score(str(wimg), \"monochrome\")\nok(\"worker 返回error时回退旧命令\", wr3 is not None and wr3[0] == 90.0 and calls() == before + 1, (wr3, calls()))\nwstate[\"mode\"] = \"http500\"\nwr4 = draw_score.fish_score(str(wimg), \"low_key\")\nok(\"worker HTTP500时回退旧命令\", wr4 is not None and wr4[0] == 70.0 and calls() == before + 2, (wr4, calls()))\nos.environ[\"QQB_QA_WORKER\"] = \"0\"\nbefore_req = len(wstate[\"requests\"])\nwimg2 = TMP / \"worker-disabled.png\"\nwimg2.write_bytes(b\"worker-content-2\")\nwr5 = draw_score.fish_score(str(wimg2), None)\nok(\"QQB_QA_WORKER=0 禁用 worker\", wr5 is not None and wr5[0] == 80.0 and len(wstate[\"requests\"]) == before_req and calls() == before + 3, (wr5, len(wstate[\"requests\"]), calls()))\nos.environ.pop(\"QQB_QA_WORKER\", None)\nworker.shutdown()\nworker.server_close()\nwimg3 = TMP / \"worker-unreachable.png\"\nwimg3.write_bytes(b\"worker-content-3\")\nwr6 = draw_score.fish_score(str(wimg3), None)\nok(\"worker 不可达时回退旧命令\", wr6 is not None and wr6[0] == 80.0 and calls() == before + 4, (wr6, calls()))\n\n# ---- free_vram_mb ----\nvstate = {\"mode\": \"ok\", \"methods\": [], \"paths\": []}\n\nclass VramServer(http.server.ThreadingHTTPServer):\n    daemon_threads = True\n\nclass VramHandler(http.server.BaseHTTPRequestHandler):\n    def log_message(self, *args):\n        pass\n    def do_GET(self):\n        vstate[\"methods\"].append(self.command)\n        vstate[\"paths\"].append(self.path)\n        mode = vstate[\"mode\"]\n        if mode == \"slow\":\n            time.sleep(0.8)\n        if mode == \"http500\":\n            self.send_response(500)\n            self.end_headers()\n            return\n        if mode == \"badjson\":\n            raw = b\"{not json\"\n        elif mode == \"empty\":\n            raw = b\"{}\"\n        else:\n            raw = json.dumps({\"devices\": [{\"name\": \"gpu0\", \"vram_total\": 12 * 1024 ** 3, \"vram_free\": 6 * 1024 ** 3}]}).encode(\"utf-8\")\n        self.send_response(200)\n        self.send_header(\"Content-Type\", \"application/json\")\n        self.send_header(\"Content-Length\", str(len(raw)))\n        self.end_headers()\n        try:\n            self.wfile.write(raw)\n        except Exception:\n            pass\n\nvserver = VramServer((\"127.0.0.1\", 0), VramHandler)\nvport = vserver.server_address[1]\nthreading.Thread(target=vserver.serve_forever, daemon=True).start()\nurl = \"http://127.0.0.1:%d\" % vport\ndraw_score.VRAM_TIMEOUT_S = 1.5\nfv = draw_score.free_vram_mb(url)\nok(\"free_vram_mb 正常解析且为只读GET\", fv == 6144.0 and vstate[\"methods\"] == [\"GET\"] and vstate[\"paths\"] == [\"/system_stats\"], (fv, vstate))\nfv2 = draw_score.free_vram_mb(url + \"/\")\nok(\"free_vram_mb 末尾斜杠\", fv2 == 6144.0 and vstate[\"methods\"][-1] == \"GET\", fv2)\nvstate[\"mode\"] = \"empty\"\nok(\"free_vram_mb 无设备返回None\", draw_score.free_vram_mb(url) is None)\nvstate[\"mode\"] = \"badjson\"\nok(\"free_vram_mb 坏JSON返回None\", draw_score.free_vram_mb(url) is None)\nvstate[\"mode\"] = \"http500\"\nok(\"free_vram_mb HTTP错误返回None\", draw_score.free_vram_mb(url) is None)\nvstate[\"mode\"] = \"slow\"\ndraw_score.VRAM_TIMEOUT_S = 0.2\nt0 = time.monotonic()\nfv3 = draw_score.free_vram_mb(url)\nelapsed = time.monotonic() - t0\nok(\"free_vram_mb 短超时快速失败\", fv3 is None and elapsed < 1.0, (fv3, elapsed))\ndraw_score.VRAM_TIMEOUT_S = 1.5\nvserver.shutdown()\nvserver.server_close()\nok(\"free_vram_mb 连接失败返回None\", draw_score.free_vram_mb(url) is None)\nok(\"free_vram_mb 非法地址返回None\", draw_score.free_vram_mb(\"not a url\") is None)\n\nprint(\"ALL_OK checks=%d\" % _checks)";

let exitCode = 0;
try {
  fs.mkdirSync(FAKE_TOOLS, { recursive: true });
  fs.writeFileSync(path.join(FAKE_TOOLS, "fish_check.py"), fakeScript, "utf8");
  fs.writeFileSync(path.join(FAKE_TOOLS, "calls.log"), "", "utf8");
  const py = resolvePython();
  console.log("python: " + py);
  const env = {
    ...process.env,
    PYTHONDONTWRITEBYTECODE: "1",
    PYTHONIOENCODING: "utf-8",
    DRAW_SCORE_TOOLS: path.join(ROOT, "tools"),
    TEST_TMP: TMP,
    FAKE_TOOLS,
  };
  delete env.QQB_QA_WORKER;
  delete env.QQB_QA_WORKER_FILE;
  const run = spawnSync(py, ["-B", "-"], {
    input: pythonCode,
    encoding: "utf8",
    env,
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (run.stdout) process.stdout.write(run.stdout);
  if (run.stderr) process.stderr.write(run.stderr);
  if (run.error) throw run.error;
  if (run.status !== 0) throw new Error("Python 测试失败 exit=" + run.status);
  if (!String(run.stdout || "").includes("ALL_OK")) throw new Error("缺少 ALL_OK 标记");
  console.log("PASS test-up-cache");
} catch (err) {
  exitCode = 1;
  console.error("FAIL test-up-cache:", err && err.stack ? err.stack : err);
} finally {
  try {
    fs.rmSync(TMP, { recursive: true, force: true });
  } catch (err) {
    console.error("清理临时目录失败:", err && err.message ? err.message : err);
    exitCode = 1;
  }
}
process.exit(exitCode);
