# -*- coding: utf-8 -*-
"""Give SnowLuma a pre-injection uin allowlist gate.

Background: hookAutoLoad=true injects the hook DLL into every discovered QQ.exe
process, so the owner's main account also gets a DLL inside it (login propagation
is blocked, but the injection itself still happens). This patch decides *before*
injecting: probe the pid's uin from QQ's login database, inject only allowlisted
uins, leave everything else untouched.
"""
import io
import json
import os
import shutil
import sys
import time

# 用法：patch-snowluma-uinallow.py [安装根目录] [--check]
#   不给根目录默认 E:\SnowLuma；--check 只校验锚点是否唯一，不写任何文件（升级后先跑这个）。
ROOT = next((a for a in sys.argv[1:] if not a.startswith("--")), r"E:\SnowLuma")
CHECK_ONLY = "--check" in sys.argv[1:]
TARGET = os.path.join(ROOT, "index.mjs")
CFG_DIR = os.path.join(ROOT, "config")
ALLOW_FILE = os.path.join(CFG_DIR, "hook-allow-uins.json")

ALLOW_UIN = "1955853490"  # 欧鲸鲸

MARK = "[本地补丁 v5]"

# v5（适配 SnowLuma 2.4.0）：2.4.0 上游没有 SNOWLUMA_BLOCKED_HOOK_PIDS（那是上一版本地补丁
# 自己加的），所以锚点换成 detectUinForPid 的函数头，并把我们自己的 Set 一起声明出来。
# 2.2.1 的 index.mjs 里同样有这一行，所以脚本对两版都能打。
CONST_ANCHOR = 'async function detectUinForPid(pid) {\n'
CONST_NEW = '''// ''' + MARK + ''' 注入前的「只注入这几个号」白名单。
// 为什么要在注入前拦：hook 是进程级 DLL 注入，一旦注入，QQ 进程里就多了一个能读消息的
// 模块 —— 即使下游 login 被掐断，DLL 本身还在。所以正确的位置是「发现进程 → 先问它是谁
// → 只有白名单里的号才注入」。
// 名单来源优先级：config/hook-allow-uins.json 的 allow 数组 → 环境变量
// SNOWLUMA_HOOK_ALLOW_UINS（逗号/空格分隔）→ 下面的兜底常量。
var SNOWLUMA_BLOCKED_HOOK_PIDS = /* @__PURE__ */ new Set(); // 验过号、明确不允许注入的 pid
var SNOWLUMA_HOOK_ALLOW_UINS = (() => {
	let list = [%r];
	const apply = (raw) => {
		try {
			const parsed = JSON.parse(raw);
			if (Array.isArray(parsed?.allow)) list = parsed.allow;
		} catch (error) {
			console.warn("[hook-gate] config/hook-allow-uins.json 不是合法 JSON，按内置名单处理:", error?.message ?? error);
		}
	};
	try {
		let base;
		try {
			base = path.dirname(fileURLToPath$1(import.meta.url));
		} catch {
			base = process.cwd();
		}
		apply(fs$1.readFileSync(path.join(base, "config", "hook-allow-uins.json"), "utf8"));
	} catch (error) {
		if (!(error && error.code === "ENOENT")) console.warn("[hook-gate] config/hook-allow-uins.json 读取失败，按内置名单处理:", error?.message ?? error);
	}
	const envRaw = process.env.SNOWLUMA_HOOK_ALLOW_UINS;
	if (typeof envRaw === "string" && envRaw.trim()) list = envRaw.split(/[,\\s]+/);
	return new Set(list.map((value) => String(value).trim()).filter((value) => /^\\d{5,10}$/.test(value)));
})();
''' % (ALLOW_UIN,) + CONST_ANCHOR

DISPATCH_OLD = "\t\t\t\tif (this.autoLoadOnDiscovery && shouldAutoLoadPid(info.pid, this.log)) this.runAutoLoad(session);\n"
DISPATCH_NEW = "\t\t\t\tif (this.autoLoadOnDiscovery && shouldAutoLoadPid(info.pid, this.log)) this.gatedAutoLoad(session); // " + MARK + " 先验号再注入\n"

TICK_OLD = "\t\t\tthis.refreshAccounts();\n\t\t\tfor (const session of this.sessions.values()) {\n\t\t\t\tconst autoLoad = this.autoLoadAttempts.get(session.pid);\n"
TICK_NEW = ("\t\t\tthis.refreshAccounts();\n"
            "\t\t\t// " + MARK + " 名单还没判出来的进程，每个 tick 继续验号（QQ 刚起来时 login.db 还没写好）\n"
            "\t\t\tfor (const [gatePid, gateState] of [...this.pendingGates]) {\n"
            "\t\t\t\tconst gateSession = this.sessions.get(gatePid);\n"
            "\t\t\t\tif (!gateSession || gateSession.isDisposed) {\n"
            "\t\t\t\t\tthis.pendingGates.delete(gatePid);\n"
            "\t\t\t\t\tcontinue;\n"
            "\t\t\t\t}\n"
            "\t\t\t\tthis.runGateProbe(gateSession, gateState);\n"
            "\t\t\t}\n"
            "\t\t\tfor (const session of this.sessions.values()) {\n"
            "\t\t\t\tconst autoLoad = this.autoLoadAttempts.get(session.pid);\n")

GONE_OLD = "\t\t\t\tthis.autoLoadAttempts.delete(pid);\n\t\t\t\tconst session = this.sessions.get(pid);\n"
GONE_NEW = "\t\t\t\tthis.autoLoadAttempts.delete(pid);\n\t\t\t\tthis.pendingGates.delete(pid); // " + MARK + " 进程没了就别再验号\n\t\t\t\tconst session = this.sessions.get(pid);\n"

FIELD_OLD = "\tautoLoadAttempts = /* @__PURE__ */ new Map();\n"
FIELD_NEW = "\tautoLoadAttempts = /* @__PURE__ */ new Map();\n\tpendingGates = /* @__PURE__ */ new Map(); // " + MARK + " pid → 验号状态\n"

METHOD_OLD = "\trunAutoLoad(session, existing) {\n"
METHOD_NEW = '''\t// ''' + MARK + ''' 注入闸门：先问「这个 QQ 进程是哪个号」，只有白名单里的号才允许物理注入。
\tgatedAutoLoad(session) {
\t\tconst state = this.pendingGates.get(session.pid) ?? { inFlight: false, attempts: 0 };
\t\tthis.pendingGates.set(session.pid, state);
\t\tthis.runGateProbe(session, state);
\t}
\trunGateProbe(session, state) {
\t\tif (this.disposed || session.isDisposed || state.inFlight) return;
\t\tstate.inFlight = true;
\t\trunWithTraceRequest(async () => {
\t\t\tlet uin = null;
\t\t\ttry {
\t\t\t\tuin = await detectUinForPid(session.pid);
\t\t\t} catch (error) {
\t\t\t\tthis.log.warn("auto-load gate: uin probe failed PID=%d err=%s", session.pid, errorMessage(error));
\t\t\t}
\t\t\tstate.inFlight = false;
\t\t\tif (this.disposed || session.isDisposed) {
\t\t\t\tthis.pendingGates.delete(session.pid);
\t\t\t\treturn;
\t\t\t}
\t\t\tif (!uin) {
\t\t\t\tstate.attempts += 1;
\t\t\t\tif (state.attempts === 1 || state.attempts % 10 === 0) this.log.info("auto-load gate: PID=%d 账号未判出（QQ 还没登录完？）第 %d 次，暂不注入", session.pid, state.attempts);
\t\t\t\treturn;
\t\t\t}
\t\t\tthis.pendingGates.delete(session.pid);
\t\t\tif (SNOWLUMA_HOOK_ALLOW_UINS.has(String(uin))) {
\t\t\t\tthis.log.info("auto-load gate: PID=%d uin=%s 在白名单 → 注入", session.pid, uin);
\t\t\t\tthis.runAutoLoad(session);
\t\t\t} else {
\t\t\t\tSNOWLUMA_BLOCKED_HOOK_PIDS.add(session.pid);
\t\t\t\tthis.log.info("auto-load gate: PID=%d uin=%s 不在白名单 → 永不注入（进程保持原样）", session.pid, uin);
\t\t\t}
\t\t});
\t}
''' + METHOD_OLD

DISPOSE_OLD = "\t\tthis.autoLoadAttempts.clear();\n"
DISPOSE_NEW = "\t\tthis.autoLoadAttempts.clear();\n\t\tthis.pendingGates.clear();\n"

PATCHES = [
    ("const", CONST_ANCHOR, CONST_NEW),
    ("field", FIELD_OLD, FIELD_NEW),
    ("dispatch", DISPATCH_OLD, DISPATCH_NEW),
    ("tick", TICK_OLD, TICK_NEW),
    ("gone", GONE_OLD, GONE_NEW),
    ("dispose", DISPOSE_OLD, DISPOSE_NEW),
    ("method", METHOD_OLD, METHOD_NEW),
    # 启动日志别骗人：上游写的是「every discovered QQ process will be injected」，
    # 打过闸门后实际只注入白名单里的号，日志得跟着改（可选补丁，锚点不在就跳过）。
    ("log",
     '\tif (autoLoadOnDiscovery) log.info("hook auto-load enabled: every discovered QQ process will be injected");\n',
     '\tif (autoLoadOnDiscovery) log.info("hook auto-load enabled: only allowlisted uins get injected (allow=%s)", [...SNOWLUMA_HOOK_ALLOW_UINS].join(",")); // ' + MARK + ' 上游原文说的是「每个发现的 QQ 进程都会注入」，与闸门后的实际行为不符\n'),
]
OPTIONAL = {"log"}


def main():
    src = io.open(TARGET, "r", encoding="utf-8", newline="").read()
    if MARK in src and "gatedAutoLoad" in src:
        print("already patched", TARGET)
        return 0
    failed = False
    plan = []
    for name, old, new in PATCHES:
        count = src.count(old)
        if count == 1:
            plan.append((name, old, new))
            continue
        if name in OPTIONAL and count == 0:
            print("optional anchor missing, skip:", name)
            continue
        print("ANCHOR FAIL", name, "matches=", count)
        failed = True
    if failed:
        print("锚点不唯一/找不到 → 新版代码结构变了，需要人工对齐后再打补丁")
        return 2
    if CHECK_ONLY:
        print("check ok: %d/%d anchors unique ->" % (len(plan), len(PATCHES)), TARGET)
        return 0
    for name, old, new in plan:
        src = src.replace(old, new, 1)
    stamp = time.strftime("%Y%m%d-%H%M%S")
    backup = TARGET + ".bak-uinallow-" + stamp
    shutil.copy2(TARGET, backup)
    io.open(TARGET, "w", encoding="utf-8", newline="").write(src)
    if not os.path.isdir(CFG_DIR):
        os.makedirs(CFG_DIR)
    if os.path.exists(ALLOW_FILE):
        print("allowlist 已存在，保持原样：", ALLOW_FILE)
    else:
        cfg = {
            "_note": "只有 allow 里的 QQ 号才会被 SnowLuma 注入 hook。改完重启 SnowLuma 生效。",
            "allow": [ALLOW_UIN],
        }
        io.open(ALLOW_FILE, "w", encoding="utf-8").write(json.dumps(cfg, ensure_ascii=False, indent=2) + "\n")
        print("allowlist 已写入：", ALLOW_FILE)
    print("patched ok, backup=", backup)
    return 0


if __name__ == "__main__":
    sys.exit(main())
