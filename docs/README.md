# 文档索引

项目简介和启动方式见 [README](../README.md)，权限约定见 [RULES](../RULES.md)。

## 使用与运维

| 文档 | 用途 |
| --- | --- |
| [仓库目录](FOLDER_MAP.md) | 源码、脚本、运行数据和测试入口的位置 |
| [配置参考](config-reference.md) | 配置项及其用途 |
| [DSH 安装](guides/DSH_SETUP.md) | 安装预设与 MCP 服务 |
| [DSH 0.2.1 适配](guides/DSH_021_ADAPTATION.md) | 版本兼容、环境变更和升级核对（历史记录） |
| [DSH 0.2.0 适配](guides/DSH_020_ADAPTATION.md) | 协议迁移、升级清单和验证方法（历史记录） |
| [DSH 派工](guides/DSH_DISPATCH.md) | 派工、监看、验收和应用补丁 |
| [SnowLuma 冻结与恢复](guides/SNOWLUMA-FROZEN.md) | 版本锁定、离线恢复与故障处理 |
| [控制台测试](guides/CONSOLE-UI-TESTING.md) | 离线预览、基线和回归测试 |
| [令牌与花费](guides/TOKEN_USAGE_CONSOLE.md) | 看板数据来源、计价、API 和配置 |
| [情绪系统](guides/EMOTION_SYSTEM.md) | 情绪、关系、语音偏置和调试工具 |
| [安全基线](guides/SECURITY_BASELINE.md) | 威胁模型、实现边界和发布回归 |
| [隐私检查](guides/PRIVACY.md) | 文件与 Git 历史的发布前扫描 |

## 画图与视频

| 文档 | 用途 |
| --- | --- |
| [SDXL 画图](DRAW-SDXL.md) | 提示词、LoRA、默认参数、画质与姿势控制 |
| [千问写实](DRAW-QWEN21.md) | 写实提示词、换装和 LoRA |
| [特写与素材重绘](DRAW-EXPLICIT.md) | 历史试验记录；现行成人向流程见 [SDXL 成年角色插画](DRAW-SDXL.md#成年角色插画) |
| [参考图库](DRAW-REFS.md) | 服装、姿势和人像检索与取图 |
| [ComfyUI 工具](guides/COMFY-FLOW.md) | 节点组合、工具参数和调试 |
| [本地模型清单](MODELS-INVENTORY.md) | 模型与 LoRA |

## 历史审计与重构记录

| 文档 | 用途 |
| --- | --- |
| [画图链路升级与验收（2026-12-20）](audit-fixes-2026-12-20.md) | GPU 租约/排队对账、QA worker、身份与保真指标、试稿选优、云端质检、配方 lint、姿势素材与索引监听 |
| [修复与验收记录（2026-12-19）](audit-fixes-2026-12-19.md) | 当日只读体检缺陷的逐条修复与回归口径 |
| [AGENTS 归档（2026-12-19）](AGENTS-archive-2026-12-19.md) | 精简前的完整约定、历史踩坑与旧行号 |
| [功能与体验核查（2026-12-12）](functional-audit-2026-12-12.md) | 21 项问题的原始复现证据 |
| [修复与验收（2026-12-12）](functional-audit-regression-2026-12-12.md) | 21 项修复的验收与回归记录 |
| [重载与实机补测（2026-12-12）](functional-audit-live-2026-12-12.md) | 上线后的实机验证记录 |
| [重构缺陷记录](refactor-defects.md) | 12 月重构中发现的问题、性能基线与修复说明 |
| [重构回归索引](refactor-regression-index.md) | 回归用例编号、场景与对应测试位置 |
