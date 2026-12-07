#!/usr/bin/env python3
"""定向扫描：找出插件里真正的网络请求端点与读取的环境变量。"""
import json
import os
import re
from collections import Counter, defaultdict
from pathlib import Path

HOME = Path.home()
NM = HOME / ".dsh/profiles/desktop/node_modules"

CODE_EXT = {".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx"}
SKIP_DIRS = {"node_modules", "test", "tests", "__tests__", ".git", "coverage", "fixtures"}
MAX_BYTES = 2_000_000

REQ_CTX = re.compile(
    r"fetch\s*\(|axios|https?\.request|https?\.get\s*\(|\bgot\s*\(|\bky\s*\(|"
    r"superagent|WebSocket|EventSource|undici|\.post\s*\(|\.put\s*\(|"
    r"url\s*:|baseURL|endpoint|apiUrl|API_URL|ENDPOINT|href\s*=.*http",
    re.I)
URL_RE = re.compile(r"https?://[A-Za-z0-9.\-_:/?#\[\]@!$&'()*+,;=%]+")
ENV_RE = re.compile(r"process\.env\.([A-Z][A-Z0-9_]*)|process\.env\[['\"]([A-Z][A-Z0-9_]*)['\"]\]")
LOCALHOST = ("localhost", "127.0.0.1", "0.0.0.0", "::1")


def iter_code(root: Path):
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [d for d in dirnames if d.lower() not in SKIP_DIRS]
        for fn in filenames:
            p = Path(dirpath) / fn
            if p.suffix.lower() not in CODE_EXT:
                continue
            try:
                if p.stat().st_size > MAX_BYTES:
                    continue
            except OSError:
                continue
            yield p


def scan(pkg):
    endpoints = []          # (host, url, file:line, snippet)
    envs = Counter()
    for f in iter_code(pkg):
        try:
            text = f.read_text(encoding="utf-8", errors="ignore")
        except OSError:
            continue
        lines = text.splitlines()
        rel = str(f.relative_to(pkg)).replace("\\", "/")
        for i, line in enumerate(lines):
            for m in ENV_RE.finditer(line):
                envs[m.group(1) or m.group(2)] += 1
            if not URL_RE.search(line):
                continue
            window = "\n".join(lines[max(0, i - 3):i + 4])
            if not REQ_CTX.search(window):
                continue
            for m in URL_RE.finditer(line):
                url = m.group(0).rstrip(".,)\"'")
                host = url.split("//", 1)[1].split("/", 1)[0].split("@")[-1].split(":")[0]
                if any(h in host for h in LOCALHOST):
                    continue
                endpoints.append((host, url, f"{rel}:{i + 1}", line.strip()[:180]))
    return endpoints, envs


def main():
    pj = HOME / ".dsh/profiles/desktop/package.json"
    data = json.loads(pj.read_text(encoding="utf-8"))
    names = list((data.get("dependencies") or {}).keys())
    for b in ((data.get("dsh") or {}).get("profile") or {}).get("bundles", []):
        if b not in names:
            names.append(b)
    pkgs = [NM / n for n in names if (NM / n).exists()]
    for extra in [HOME / ".dsh/plugins/dsh-memewiki", HOME / ".dsh/plugins/yesha-armor",
                  Path("E:/qq-bridge/plugins/qq-agent-presets"), Path("E:/qq-bridge/plugins/qq-mode-console")]:
        if extra.exists():
            pkgs.append(extra)

    out = []
    out.append("# 定向：请求端点 + 环境变量\n")
    for p in pkgs:
        name = p.name
        try:
            pj2 = json.loads((p / "package.json").read_text(encoding="utf-8"))
            name = pj2.get("name") or name
        except Exception:  # noqa: BLE001
            pass
        eps, envs = scan(p)
        hosts = Counter(e[0] for e in eps)
        out.append(f"\n## {name}\n")
        out.append(f"**端点主机**: " + (", ".join(f"{h}({c})" for h, c in hosts.most_common(30)) or "无") + "\n")
        seen = set()
        interesting = [e for e in eps if e[0] not in seen and not seen.add(e[0])]
        for host, url, loc, snip in interesting[:25]:
            out.append(f"- `{loc}` **{host}** :: {snip}")
        if envs:
            out.append(f"\n**读取的环境变量**: " + ", ".join(f"{k}({v})" for k, v in envs.most_common(40)))
        out.append("")

    Path("net_sinks.md").write_text("\n".join(out), encoding="utf-8")
    print("written", len("\n".join(out)))


if __name__ == "__main__":
    main()
