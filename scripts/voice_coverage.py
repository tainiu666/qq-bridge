"""与 src/voice-tune-select.js 共用的转录覆盖率实现（数据源 src/voice-tune-pairs.json）。"""
import json
import sys
import unicodedata
from pathlib import Path

_PAIRS = json.loads((Path(__file__).resolve().parents[1] / "src" / "voice-tune-pairs.json").read_text(encoding="utf8"))

def _clean(s):
    return "".join(_PAIRS.get(c, c) for c in unicodedata.normalize("NFKC", s) if c.isalnum())

def transcript_coverage(text, heard):
    a, b = _clean(text), _clean(heard)
    dp = [0] * (len(b) + 1)
    for x in a:
        prev = 0
        for i, y in enumerate(b, 1):
            prev, dp[i] = dp[i], prev + 1 if x == y else max(dp[i - 1], dp[i])
    return dp[-1] / max(1, len(a), len(b))

if __name__ == "__main__":
    print(f"{transcript_coverage(sys.argv[1], sys.argv[2]):.6f}")
