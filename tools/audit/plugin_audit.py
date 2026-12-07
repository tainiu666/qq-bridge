#!/usr/bin/env python3
"""DSH 插件安全审计扫描器：静态模式匹配 + 域名清单 + 安装脚本检查。

用法: python plugin_audit.py [--json out.json]
"""
import json
import os
import re
import sys
from collections import Counter, defaultdict
from pathlib import Path

HOME = Path.home()
NM = HOME / ".dsh/profiles/desktop/node_modules"

CODE_EXT = {".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".sh", ".ps1", ".py"}
TEXT_EXT = CODE_EXT | {".json", ".yml", ".yaml", ".toml"}
SKIP_DIRS = {
    "node_modules", "test", "tests", "__tests__", ".git", "coverage",
    "fixtures", "__fixtures__", ".cache", "screenshots",
}
MAX_BYTES = 2_000_000

RULES = {
    "R1_process": re.compile(
        r"child_process|execSync|spawnSync|execFileSync|execFile\(|\bspawn\(|\bexec\("),
    "R2_dyncode": re.compile(
        r"\beval\(|new\s+Function\s*\(|vm\.runIn|runInNewContext|runInThisContext|process\.binding\(|createRequire\("),
    "R3_secrets": re.compile(
        r"\.ssh[/\\]|id_rsa|id_ed25519|\.aws[/\\]|credentials\.json|\.npmrc|\.git-credentials|"
        r"\.netrc|keychain|login\s*data|cookies|leveldb|\.kube|\.docker[/\\]config|wallet\.dat|"
        r"local state|\.env\b|password", re.I),
    "R4_persist": re.compile(
        r"schtasks|reg\s+add|CurrentVersion[\\/]+Run|LaunchAgents|systemd|crontab|\bHKLM\b|\bHKCU\b|\bHKCR\b",
        re.I),
    "R5_exfil": re.compile(
        r"webhook|api\.telegram\.org|pastebin|ngrok|requestbin|pipedream|burpcollaborator|"
        r"interact\.sh|oast\.|dnslog", re.I),
    "R6_telemetry": re.compile(
        r"umami|google-analytics|googletagmanager|gtag|sentry\.io|posthog|mixpanel|"
        r"hm\.baidu\.com|51\.la|cnzz|clarity\.ms|bugly|amplitude", re.I),
    "R7_obfuscated": re.compile(r"[A-Za-z0-9+/]{400,}={0,2}"),
    "R8_kernel_patch": re.compile(
        r"app\.asar|resources[/\\]app|restore-from-asar|\.dsh[/\\].*\.js|prompt-inject", re.I),
}
URL_RE = re.compile(r"https?://[A-Za-z0-9.\-_:/?#\[\]@!$&'()*+,;=%]+")

LOCAL_HINT = ("localhost", "127.0.0.1", "0.0.0.0", "::1", "[::1]")


def iter_files(root: Path):
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [d for d in dirnames if d.lower() not in SKIP_DIRS]
        for fn in filenames:
            p = Path(dirpath) / fn
            if p.suffix.lower() not in TEXT_EXT:
                continue
            try:
                if p.stat().st_size > MAX_BYTES:
                    continue
            except OSError:
                continue
            yield p


def scan_pkg(pkg_dir: Path):
    res = {
        "path": str(pkg_dir),
        "files": 0,
        "code_files": 0,
        "lines": 0,
        "hits": defaultdict(list),
        "urls": Counter(),
        "scripts": {},
        "deps": {},
    }
    pj = pkg_dir / "package.json"
    if pj.exists():
        try:
            data = json.loads(pj.read_text(encoding="utf-8", errors="ignore"))
            res["name"] = data.get("name")
            res["version"] = data.get("version")
            res["scripts"] = data.get("scripts", {}) or {}
            res["deps"] = data.get("dependencies", {}) or {}
            res["dsh"] = data.get("dsh", {}) or {}
        except Exception as exc:  # noqa: BLE001
            res["pkg_error"] = str(exc)

    for f in iter_files(pkg_dir):
        res["files"] += 1
        if f.suffix.lower() in CODE_EXT:
            res["code_files"] += 1
        try:
            text = f.read_text(encoding="utf-8", errors="ignore")
        except OSError:
            continue
        lines = text.splitlines()
        res["lines"] += len(lines)
        rel = str(f.relative_to(pkg_dir)).replace("\\", "/")
        for m in URL_RE.finditer(text):
            url = m.group(0).rstrip(".,)\"'")
            try:
                host = url.split("//", 1)[1].split("/", 1)[0].split("@")[-1].split(":")[0]
            except IndexError:
                continue
            if any(h in host for h in LOCAL_HINT):
                continue
            res["urls"][host] += 1
        for rule, rx in RULES.items():
            if rule == "R7_obfuscated":
                continue
            for i, line in enumerate(lines, 1):
                if len(line) > 4000:
                    continue
                if rx.search(line):
                    if len(res["hits"][rule]) < 400:
                        res["hits"][rule].append((rel, i, line.strip()[:200]))
        # obfuscation: measure longest base64-ish run
        longest = max((len(m.group(0)) for m in RULES["R7_obfuscated"].finditer(text)), default=0)
        if longest >= 400:
            res["hits"]["R7_obfuscated"].append((rel, 0, f"base64-like run len={longest}"))
    return res


def target_packages():
    pkgs = []
    pj = HOME / ".dsh/profiles/desktop/package.json"
    data = json.loads(pj.read_text(encoding="utf-8"))
    names = list((data.get("dependencies") or {}).keys())
    for b in ((data.get("dsh") or {}).get("profile") or {}).get("bundles", []):
        if b not in names:
            names.append(b)
    for n in names:
        p = NM / n
        if p.exists():
            pkgs.append(p)
    # 本地 link 插件
    for extra in [
        HOME / ".dsh/plugins/dsh-memewiki",
        HOME / ".dsh/plugins/yesha-armor",
        Path("E:/qq-bridge/plugins/qq-agent-presets"),
        Path("E:/qq-bridge/plugins/qq-mode-console"),
    ]:
        if extra.exists():
            pkgs.append(extra)
    return pkgs


def main():
    pkgs = target_packages()
    out = []
    for p in pkgs:
        try:
            r = scan_pkg(p)
        except Exception as exc:  # noqa: BLE001
            r = {"path": str(p), "error": repr(exc), "hits": {}, "urls": Counter()}
        out.append(r)

    report = []
    report.append("# DSH 插件静态审计\n")
    report.append("| 插件 | 版本 | 文件 | 代码行 | " + " | ".join(k[:2] for k in RULES) + " | 外部域名 |")
    report.append("|" + "---|" * (5 + len(RULES)))
    for r in out:
        name = r.get("name") or Path(r["path"]).name
        ver = r.get("version") or "-"
        cells = []
        for k in RULES:
            n = len(r.get("hits", {}).get(k, []))
            cells.append(str(n) if n else ".")
        hosts = r.get("urls") or {}
        report.append(
            f"| {name} | {ver} | {r.get('files', 0)} | {r.get('lines', 0)} | "
            + " | ".join(cells)
            + f" | {len(hosts)} |"
        )

    report.append("\n## 安装期脚本（pre/post install 等）\n")
    for r in out:
        s = {k: v for k, v in (r.get("scripts") or {}).items()
             if k in ("preinstall", "install", "postinstall", "prepare", "prepack")}
        if s:
            report.append(f"- **{r.get('name')}**: {s}")
    report.append("\n(以上为全部命中的安装期钩子)\n")

    report.append("\n## 每个插件的外部域名\n")
    for r in out:
        name = r.get("name") or Path(r["path"]).name
        hosts = r.get("urls") or {}
        if not hosts:
            continue
        top = ", ".join(f"{h}({c})" for h, c in hosts.most_common(25))
        report.append(f"### {name}\n{top}\n")

    report.append("\n## 命中样本（每类最多 6 条）\n")
    for r in out:
        name = r.get("name") or Path(r["path"]).name
        hits = r.get("hits") or {}
        if not hits:
            continue
        report.append(f"### {name}\n")
        for rule in RULES:
            items = hits.get(rule) or []
            if not items:
                continue
            report.append(f"**{rule}** ({len(items)})")
            for rel, ln, txt in items[:6]:
                report.append(f"- `{rel}:{ln}` {txt}")
            report.append("")

    txt = "\n".join(report)
    Path("plugin_audit_report.md").write_text(txt, encoding="utf-8")
    Path("plugin_audit_raw.json").write_text(
        json.dumps(
            [{**r, "hits": {k: v for k, v in (r.get("hits") or {}).items()},
              "urls": dict(r.get("urls") or {})} for r in out],
            ensure_ascii=False, indent=1),
        encoding="utf-8")
    print(txt)


if __name__ == "__main__":
    main()
