# qq-bridge · tainiu666 fork（本地增强版）

[English](README.en.md) · [文档索引](docs/README.md) · [问题反馈](https://github.com/tainiu666/qq-bridge/issues) · [上游项目](https://github.com/Derpyu520/qq-bridge)

qq-bridge 是一个本地消息桥接工具，把 **SnowLuma 提供的 OneBot v11 接口** 和 [DeepSeek Harness（DSH）](https://github.com/deepseek-ai/deepseek-harness) 连起来：QQ 群聊/私聊事件变成 DSH 会话输入，AI 的文本回复、图片、语音和视频再送回 QQ。

本仓库是 **tainiu666/qq-bridge** 的个人增强 fork。上游 [Derpyu520/qq-bridge](https://github.com/Derpyu520/qq-bridge) 已归档在 `v0.2.2-final`；本 fork 继续维护，默认同步分支是 `local-sync-20261215`，在真实群聊、语音和本地 ComfyUI 画图链路里持续迭代。

> [!IMPORTANT]
> **qq-bridge 是独立维护的第三方工具，不是 SnowLuma 的子项目，也不隶属于 SnowLuma、DeepSeek 或腾讯 / QQ。**
> 本项目通过 SnowLuma 提供的 **OneBot v11 接口**互通；桥接与 SnowLuma 后端分别部署、独立维护，无隶属、合作或背书关系。OneBot v11 是公开协议，并非 SnowLuma 专有协议。

```text
QQ ↔ SnowLuma ↔ qq-bridge ↔ DeepSeek Harness ↔ 模型服务
             OneBot v11
```

## 这个 fork 能做什么

| 场景 | 能力 |
| --- | --- |
| 消息桥接 | 群聊 / 私聊独立会话与预设（`qq-chat-v2` / `qq-chat-v2-owner`，以及 `chat`、`reserved` / `reserved2`、仅管理员私聊的 `closed-agent`）；文本、图片、引用、表情包、语音和视频；长任务期间的新消息在回合结束后补看；发送回执未知时先核对，不静默重发 |
| 群聊与记忆 | 群上下文、回复链与引用溯源、群记忆、唤醒调度、群成员别名表（按群作用域和锁定项管理）、梗百科 `state/memewiki/memes.db`（`qq_meme_search` / `qq_meme_add`）、情绪偏置按人记录 |
| 媒体链路 | B 站视频解析与下载（官方直连 / yt-dlp / dyx 回退）、X / 抖音等链接解析、图集与视频下载、抽帧、转 GIF、ffprobe 音轨校验、按会话/来源/位次去重；视频走视频通道，图片与 GIF 走图片通道 |
| 语音与唱歌 | TTS 情绪档位（`daily` / `sweet` / `spicy` / `explain`）、`[voice:...]` 后台队列、标记参数白名单、克隆 TTS 懒启动与空闲回收、`[sing:...]` 唱歌队列、ASMR 工具组；GPU 租约 `state/gpu-lease.json` 统一协调 TTS / 唱歌 / 画图 |
| 本地画图（ComfyUI） | 本地优先：光辉 SDXL 文生图（`draw_hq2.py` / `comfy_flow.py`）与千问 `qwen21` 图生图、参考编辑；LoRA 底座不匹配拦截；参考图库 `tools/refs.py`（检索 / stage / pose-lock）；ControlNet canny / depth / openpose 约定；配方 v2 复用与 lint；自动技术重试、试稿选优（`--draft-variants`）；质量闸与人工复核；身份 / 保真检查；GPU 租约、单飞排队、任务台账与超时对账；常驻 QA worker；云端兜底出图也纳入发图质量闸 |
| DSH 与 MCP | `node scripts/setup-dsh.mjs` 安装聊天预设和 MCP 工具；本地 MCP 包括 ComfyUI 画图（`mcp-comfy.js`）、参考图（`mcp-refs.js`）、SnowLuma 安全转发（`mcp-snowluma-safe.js`）、网页搜索（`mcp-web-search-safe.js`）等；`dsh-dispatch.mjs` 可用于派工 |
| 控制台与运维 | 3100 完整控制台（模式、白名单、配置、日志、梗词库、用量）与 7799 轻量运维台；`start-lifecycle.mjs` / `restart-all.mjs` / `stop-targets.ps1` 启停；`lora_watch.py` / `refs_watch.py` 常驻监听；guard 与 TTS 看门狗 |
| 质量与回归 | `scripts/test-all.mjs` 分层测试（默认 offline，`--online` 只读外网，`--live` 需显式 `QQ_BRIDGE_TEST_LIVE=1`）；关键回归走 `npm test`；2026-12-20 当前离线用例 149 个 |

### 相对上游的主要变更（截至 2026-12-20）

- **工程拆分**：从单体 `src/bridge.js` 拆出消息、媒体、视频、语音、群聊、控制台、画图路由等模块（`src/media/`、`src/console/`、`src/console-ui/`、`src/draw-*.js` 等），统一配置与角色存储、ffmpeg 路径和辅助函数。
- **语音与 GPU 仲裁**：情绪档位接线、克隆语音按需回收、唱歌队列、歌词/音质复核；`src/gpu-lease.js` 与 `tools/gpu_lease.py` 让 `draw` / `tts` / `sing` 共用租约，画图与唱歌/TTS 不再互相抢显存。
- **画图链路升级（2026-12-20）**：GPU 租约、单飞等待、任务台账 `state/draw-jobs.jsonl` 与超时对账（`tools/draw_jobs.py`）；QA 常驻 worker（`tools/qa_worker.py`）；身份检查（`tools/identity_check.py`）与保真辅助指标；试稿选优；配方 v2 + lint；云端兜底来源识别（`src/cloud-provenance.js`）与发图闸；OpenPose 骨架图约定、`pose_fill.py` 和 `refs_watch.py`。详见 [画图链路升级与验收记录（2026-12-20）](docs/archive/audit-fixes-2026-12-20.md)。
- **媒体与群聊体验**：B 站 / X / 抖音等视频与图集链路、回执去重、群聊上下文补看、表情包、梗百科与别名表、工具开关。
- **运维与测试**：7799 动作接口令牌、生命周期管理接入 `refs_watch`、离线/联网/实机测试分层与画图链路回归。

## 快速开始

需要 **Windows 10 / 11、Node.js ≥ 22.15**，以及两个独立运行的服务：

- **DSH**：桌面版或 Web；本 fork 当前维护环境为 DSH Desktop `0.3.0-rc.4`，历史版本兼容与协议说明见 [DSH 安装指南](docs/guides/DSH_SETUP.md#兼容范围)。
- **SnowLuma**：按[上游文档](https://github.com/SnowLuma/SnowLuma)安装、启动并登录，开启 OneBot **WebSocket 服务端**和 **HTTP API**。
- **可选**：本地 ComfyUI（默认 `http://127.0.0.1:8188`）与 Python（numpy / Pillow 等，画图时使用）；`ffmpeg`（媒体处理）。

### 1. 获取项目

在 PowerShell 中运行：

```powershell
git clone https://github.com/tainiu666/qq-bridge.git
cd qq-bridge
npm install
Copy-Item config.example.json config.json
```

默认克隆到的分支是 `local-sync-20261215`（本 fork 的同步线）；`origin/main` 保留的是上游归档代码，不用于本 fork 部署。

### 2. 填写配置

编辑 `config.json`，至少核对这些字段（完整字段见[配置参考](docs/config-reference.md)）：

| 字段 | 填写内容 |
| --- | --- |
| `dsh.baseUrl` | DSH Web 地址，默认 `http://127.0.0.1:3080`；模型选择需与 DSH 中可用的配置一致 |
| `snowluma.wsUrl` / `httpUrl` | OneBot WebSocket / HTTP 地址，示例分别为 `ws://127.0.0.1:3001` / `http://127.0.0.1:3000`，不要混用端口 |
| `snowluma.accessToken` / `homeDir` | 按实际配置填写令牌与 SnowLuma 安装目录；HTTP、WS 令牌不同时，需能从该目录发现各自令牌 |
| `ownerQQ` | 你的管理员 QQ 号 |
| `allow.private` / `allow.groups` | 允许接入的 QQ 号 / 群号；默认空白名单不响应任何会话 |

同机运行时，`dsh.authToken` 通常留空，由桥接使用本机 DSH 凭据完成鉴权。完整配置与连接排查见[安装指南](docs/guides/DSH_SETUP.md)。

### 3. 安装 DSH 插件

```powershell
node scripts/setup-dsh.mjs
```

这一步会把聊天预设（`qq-chat-v2` / `qq-chat-v2-owner`）和 MCP 工具接入 DSH，**首次安装必须执行**。完成后重启 DSH；使用非 `web` profile 或需要桌面版端口发现时，见[安装指南](docs/guides/DSH_SETUP.md#安装步骤)。

### 4. 启动并测试

```powershell
npm start
```

打开 [本地控制台](http://127.0.0.1:3100)，用启动日志中的令牌登录；自动生成的令牌保存在 `state/console-token`。新装默认使用二代仿真模式（`reserved2`），会选择性发言；测试收发时可先切到 `chat`，再从白名单会话发送消息。

Windows 也可双击 `start.bat` 以守护模式运行，关闭窗口即停止。轻量运维台在 [http://127.0.0.1:7799](http://127.0.0.1:7799)（`scripts/console-ui.mjs` / `scripts/start-console.ps1`），启停与动作接口需要 `x-console-token` 令牌。

### 5. 可选：本地画图

画图默认走本地 ComfyUI（模型、LoRA 与参数以 [SDXL 分册](docs/DRAW-SDXL.md)、[千问分册](docs/DRAW-QWEN21.md)、[参考图分册](docs/DRAW-REFS.md)为准）：

- 文生图默认光辉 `waiIllustriousSDXL_v170`，图生图 / 参考编辑默认千问 `qwen21`；显式 `--base illustrious` / `--denoise` / ControlNet / `--ckpt` 才走 SDXL img2img。
- 画图提交前会领取 `draw` GPU 租约并写任务台账；超时可用 `$PY tools/draw_jobs.py pending` / `reconcile` 对账找回，不要重复提交。
- 质检常驻 worker 在首次质检时自动拉起；`NEED_EYES` 必须看拼版并 `comfy_audit(confirm=true)` 复核后才可发送；云端兜底图（`generate_image` / `edit_image`）同样要过发图质量闸。
- 详细命令和参数速查表见三本分册；`$PY` 指本机 Python 解释器，按实际环境设置。

## 文档与开发

| 我想…… | 入口 |
| --- | --- |
| 安装、升级或排查连接 | [DSH 安装指南](docs/guides/DSH_SETUP.md) |
| 了解模式、权限与管理命令 | [使用规则](RULES.md) |
| 画图提示词、参数与姿势控制 | [SDXL 分册](docs/DRAW-SDXL.md) · [千问分册](docs/DRAW-QWEN21.md) · [参考图库](docs/DRAW-REFS.md) |
| 画图工具参数与调试 | [ComfyUI 工具](docs/guides/COMFY-FLOW.md) |
| 2026-12-20 画图链路升级验收 | [修复与验收记录](docs/archive/audit-fixes-2026-12-20.md) |
| 仓库维护约定、测试分层与目录约定 | [AGENTS.md](AGENTS.md) |
| 查看模型用量与费用口径 | [用量看板](docs/guides/TOKEN_USAGE_CONSOLE.md) |
| 参与开发 | [贡献指南](CONTRIBUTING.md) · [安全基线](docs/guides/SECURITY_BASELINE.md) |
| 报告安全漏洞 | [安全报告](SECURITY.md) |
| 查找其他说明 | [文档索引](docs/README.md) |

开发与提交前跑离线回归（默认不碰正式服务）：

```powershell
node scripts/test-all.mjs --list          # 列出分层与用例
node scripts/test-all.mjs                 # 只跑 offline
node scripts/test-all.mjs --online        # 加只读外网用例
$env:QQ_BRIDGE_TEST_LIVE='1'; node scripts/test-all.mjs --live   # 显式同意后才读写真实服务
npm test                                  # 关键回归集合
```

## 使用边界与许可

- 仅在知情并获准的会话中使用，遵守平台规则；使用非官方 QQ 后端可能导致账号受限。
- 聊天内容会经 DSH 发送给所配置的模型服务；黑话自动研究默认开启，可能将提取的关键词发送给搜索服务。数据流与关闭方式见 [NOTICE](NOTICE.md#四数据传输)。
- 保护 `config.json`、`state/` 与控制台令牌，保持服务仅在本机可访问；`state/`、日志和运行数据不入库。
- 本工具不实现 QQ 登录或底层协议，不安装、打包或启停 SnowLuma 后端；当前客户端仍依赖 `@snowluma/sdk` 等包，第三方组件适用各自条款。

当前代码按 [PolyForm Noncommercial 1.0.0](LICENSE) 提供，限非商业用途；上游 `v0.2.1-r1` 及更早已发布版本沿用其发布时的 MIT 许可。上游归属、第三方组件、独立关系与使用风险见 [NOTICE](NOTICE.md)。
