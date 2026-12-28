# 文档索引

项目简介和启动方式见 [README](../README.md)，权限约定见 [RULES](../RULES.md)。

## 使用与运维

| 文档 | 用途 |
| --- | --- |
| [仓库目录](FOLDER_MAP.md) | 源码、脚本、运行数据和测试入口的位置 |
| [配置参考](config-reference.md) | 配置项及其用途 |
| [DSH 安装](guides/DSH_SETUP.md) | 安装预设与 MCP 服务 |
| [DSH 派工](guides/DSH_DISPATCH.md) | 派工、监看、验收和应用补丁 |
| [DSH 重启](guides/DSH_RESTART.md) | 服务重启和运行状态核对 |
| [SnowLuma 冻结与恢复](guides/SNOWLUMA-FROZEN.md) | 版本锁定、离线恢复与故障处理 |
| [控制台测试](guides/CONSOLE-UI-TESTING.md) | 离线预览、基线和回归测试 |
| [令牌与花费](guides/TOKEN_USAGE_CONSOLE.md) | 看板数据来源、计价、API 和配置 |
| [语音与唱歌](guides/VOICE_SINGING.md) | 音色调优、说话档位、点歌与唱歌链路 |
| [情绪系统](guides/EMOTION_SYSTEM.md) | 情绪、关系、语音偏置和调试工具 |
| [安全基线](guides/SECURITY_BASELINE.md) | 威胁模型、实现边界和发布回归 |
| [隐私检查](guides/PRIVACY.md) | 文件与 Git 历史的发布前扫描 |

## 画图与视频

| 文档 | 用途 |
| --- | --- |
| [SDXL 画图](DRAW-SDXL.md) | 提示词、LoRA、默认参数、画质与姿势控制 |
| [千问写实](DRAW-QWEN21.md) | 写实提示词、换装和 LoRA |
| [参考图库](DRAW-REFS.md) | 服装、姿势和人像检索与取图 |
| [ComfyUI 工具](guides/COMFY-FLOW.md) | 节点组合、工具参数和调试 |
| [本地模型清单](MODELS-INVENTORY.md) | 当前模型目录、索引来源和刷新方法 |
| [画图选优与回收](draw-selection-2026-12-20.md) | 试稿选优、身份参考、局部修复和任务对账 |

## 当前架构与验收

| 文档 | 用途 |
| --- | --- |
| [桥接拆分模块地图](guides/BRIDGE_MODULES.md) | 阶段 2 拆出的 bridge 模块职责与夹具注入约定 |
| [五批升级验收](five-batch-upgrade.md) | 当前功能升级总览和验收入口 |
| [六批性能与 Rust 验收](performance-six-batches.md) | 性能、资源限制和 Rust 试点边界 |
| [七批底层性能验收](performance-seven-batches.md) | 当前基准、回退和启用说明 |
| [八批架构升级](performance-eight-batches.md) | 当前资源、存储和索引开关 |
| [Rust 群聊计算内核](rust-chat-core.md) | WASM 内核职责、构建和回退方式 |

## 历史资料

历史审计、旧版本适配、早期画图试验和完整约定统一归档在 [`archive/`](archive/README.md)，不作为现行执行规则。
