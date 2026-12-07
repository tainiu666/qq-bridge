# -*- coding: utf-8 -*-
"""把 profile 的默认权限预设显式 pin 成 danger-full-access，让 purge 自检最后一条转绿（幂等）。

为什么必须 pin：purge 的 permission-state.js 里
  const state = !known ? "unknown" : !full(observed) ? "broken" : pinned ? "ok" : "inferred";
只有 pinned 且 sandbox=danger-full-access、approval=never 才是 "ok"。不写 defaultPreset
就只能落 "inferred"，自检那条永远 ⏳（点重测也不会亮）。
"""
import shutil
import sys
import time
from pathlib import Path

CFG = Path(r"C:/Users/TaiNiu/.dsh/profiles/desktop/cordis.patch.yml")
MARK = "id: permission # 权限预设固化"

BLOCK = """
# [夜煞] 权限预设固化：显式选 danger-full-access 作为新会话默认
# 注意：presets 必须整表抄一遍（cordis patch 对同 id 的 config 可能整段替换，
# 只写 defaultPreset 会有把 read-only / workspace-write 抹掉的风险）。
# 代价：以后 base bundle 更新预设表不会自动继承，改动这里即可。
- id: permission # 权限预设固化
  name: '@deepseek-ai/dsh-permission-presets'
  config:
    defaultPreset: danger-full-access
    presets:
      read-only:
        sandbox: read-only
        approval: ask
      workspace-write:
        sandbox: workspace-write
        approval: ask
      danger-full-access:
        sandbox: danger-full-access
        approval: never
"""


def main():
    text = CFG.read_text(encoding="utf-8")
    if MARK in text:
        print("SKIP 已经 pin 过了")
        return 0
    bak = CFG.with_name(f"cordis.patch.yml.bak-permpin-{time.strftime('%Y%m%d-%H%M%S')}")
    shutil.copy2(CFG, bak)
    print(f"BACKUP {bak}")
    CFG.write_text(text.rstrip("\n") + "\n" + BLOCK, encoding="utf-8")
    print(f"OK 追加 {len(BLOCK)} 字节")
    return 0


if __name__ == "__main__":
    sys.exit(main())
