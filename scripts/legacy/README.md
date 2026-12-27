# `scripts/legacy/` 归档脚本

这里保存已不再被运行时、CI 或现行文档直接引用，但仍可能用于一次性人工运维的脚本。

归档不等于删除：确认不再需要后再整目录清理。当前内容：

- `snowluma/`：面向已冻结的 SnowLuma 2.4.2 源码/安装的一次性补丁与只读校验工具。
  - `patch-snowluma-receipt.mjs`
  - `patch-snowluma-video-negotiation.mjs`
  - `check-snowluma-local.ps1`
  - `verify-snowluma-source.ps1`

仍在维护的通用工具留在 `scripts/` 顶层；`scripts/README.md` 是分类索引。
