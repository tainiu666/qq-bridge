# E:\qq-bridge 工作区约定（现行版，2026-12-19 整理）

> 本文件只保留**现在仍生效**的规则。2026-12-19 之前的全部复盘、历史踩坑与旧行号已归档到
> [docs/AGENTS-archive-2026-12-19.md](docs/AGENTS-archive-2026-12-19.md)，遇到疑难先在那里搜关键词。
> 现行口径：Node `>=22.15.0`（`package.json` / `package-lock.json` 已对齐）；`src/bridge.js` 约 602KB。
> 旧文里的 1.45MB / 1088KB / 114 个函数 / 107 个测试等数字均已过期，以当前文件为准。

## 1. 代码地图与检索

- 主入口 `src/bridge.js`（总装、HTTP 路由、消息主流程）+ `src/console/`、`src/console-ui/`、`src/media/` 等拆分模块。
- 代码索引 `codeidx-mcp` 活在进程内存里，DSH 退出即丢，挂载方式见归档；**`src/bridge.js` 超过 512KiB 单文件硬上限，永远不进索引**，且查询它时可能静默返回错误结果。凡涉及 `bridge.js` 一律用 `ops_grep` / `ops_inspect_local_file` 复核，不要信 codeidx 对它的回答。已知英文标识符平时用 keyword 即可，别依赖 `get_repo_map` / `trace_calls` / `lsp_*`。
- 代码修改落到运行期才算生效：`src/bridge.js`、`src/mcp-*.js`、控制台后端改动要重启桥接；agent preset 改动要新开会话；preset 文件名/守卫代码变更按仓库惯例换名（如 `lean7`）并重启 DSH，因为 DSH 按 URL 缓存 ESM 且启动时读 preset registry。
- 不要新增上一台机器的绝对路径（例如 `C:/Users/TaiNiu/...`）；需要用户目录时用 `os.homedir()` / `os.tmpdir()`，需要外部程序时优先读环境变量或配置。
- 改动尽量抽纯函数并补离线回归；核心改动跑对应 `scripts/test-*.mjs`，别再把临时验证脚本留在仓库。

## 2. 测试分层（2026-12-19 起）

- **默认离线**：`node scripts/test-all.mjs` 只跑 `offline` 层，子进程强制 `QQ_BRIDGE_TEST_LIVE=0`，不碰正式 3100/7799/QQ/DSH 运行状态。
- `--online`：额外跑可能访问真实外网的只读用例（目前登记在 `scripts/test-all.mjs` 的 `ONLINE_TESTS`）。
- `--live`：额外跑会读写真实服务/运行状态的用例（登记在 `LIVE_TESTS`，如 `test-console.mjs`、`test-video-frames.mjs`、`test-dsh-session-retire.mjs`），**必须同时显式设置 `QQ_BRIDGE_TEST_LIVE=1`**，否则退出码 2。
- 新增测试默认归 `offline`；真的联网或碰正式状态时，必须在 `scripts/test-all.mjs` 顶层清单登记，不要依赖名字猜测或把真实写入混进离线套件。
- 单测不要加载 `config.json`、`state/social-v2.json` 或向真实 QQ/DSH 发消息；用临时目录、注入桩和合成音频/视频。产物放 `.tmp/` 或每单 `.dispatch-tmp/` 并在结束前清理；`.tmp/` 已在 `.gitignore`。
- `npm test` 只挂关键回归（含 `test-voice-profiles.mjs`、`test-ego-exit.mjs`、`test-console-7799-auth.mjs` 等）；`test:all` 才是分层全集。Node 最低版本以 `package.json` 的 `engines` 为准（`registerHooks` 需要 22.15+）。

## 3. DSH 派工

- 用 `scripts/dsh-dispatch.mjs` 在专用工作区开 OPS(PTC) 会话；补充要求用 `followup --defer --task` 暂存、收齐后用 `followup` 一次发送；独立并行用 `start --subagents`，同一文件只由一个执行者改。
- 探针、日志、缓存、临时产物集中在每单的 `.dispatch-tmp/`，结束前清理自己的临时文件；保留交付文件、测试结果与审核记录。需要线上重载时确认相关任务已结束，交给 Codex 核验部署。完整命令见 [docs/guides/DSH_DISPATCH.md](docs/guides/DSH_DISPATCH.md)。

## 4. 运行数据、令牌与控制台

- `config.json`、`state/`、`*.log`、备份与本地计划稿均在 `.gitignore` 或按约定不入库；**不提交、不粘贴、不外传**令牌/账号/会话 cookie。`config.example.json` 才是示例源。
- 控制台有两个：
  - **3100 完整控制台**：桥接内置，前端源在 `src/console-ui/`（构建产物/入口以 `scripts/build-console.mjs`、`public/console.html` 为准），路由在 `src/console/*` 与 `bridge.js`。令牌 `config.consoleToken` 或 `state/console-token`，前端 `api()` 在 401 时提示输入并走 `x-console-token`。
  - **7799 轻量运维台**：`scripts/console-ui.mjs` + `scripts/console-7799/`（模板在 `server` 里拼装，改后重启 7799）。只监听 `127.0.0.1`，有 Host/Origin 校验；读接口与 `/healthz` 保持免令牌，**`POST /api/action`（start/stop/restart）自 2026-12-19 起必须带 `x-console-token`**（与 3100 共用令牌；未配置返回 503），前端 `actionRequest()` 已支持 401 时提示令牌并存 `localStorage.consoleToken`。回归：`scripts/test-console-7799-auth.mjs`。
- 不要绕过上述令牌闸门；临时测试用导出 `server` 起临时端口并只验证 401/403/503，禁止用有效令牌对真实动作端点做测试。
- `scripts/console-ui.mjs` 只在直接运行时 listen，被 import 时导出纯逻辑与 `server`；离线回归必须走 import 不占 7799。

## 5. QQ 消息与媒体

- 聊天先分清发送人和收件人：定向给别人的消息保留在上下文，不当成点名大肥鱼；明确拒绝不唤醒；补看快照区分全队列最新时间与当前批次范围；群聊文字返回 `qq_context_changed` 时整批尚未发送，按回执补读再决定。回归：`test-group-context.mjs`、`test-catchup-wake.mjs`。
- 回执未知 ≠ 失败：发图/发视频/发语音超时、断链、没拿到合法回执，一律记未确认并提示先核对，绝不静默当失败重发；地址/图集/补发都要按会话、作品 ID、位次去重。
- B 站攒视频顺序：官方直连 `downloadBiliVideo` → `yt-dlp` → `dyx`；yt-dlp 必须带 `--ffmpeg-location`，下载后走 `finalizeDownload`/`mergeParts` 合音轨并 ffprobe 校验，禁止把纯视频分片当成品发。
- 显式「发 GIF/转 GIF/发个动图」是格式指令，整条链路按 GIF 处理，失败要照实说原因，不许拿 MP4 顶替，也不许在回执未确认时换格式补发；能力询问不算格式指令。同条消息多链接各自解析邻近指令，中文逗号/顿号/分号分隔都要识别，保留 B 站分 P 与 X 媒体位次。
- 视频走视频通道（≤200MB），不塞图片通道；AVIF/HEIC/HEIF 按图片且需先转 PNG/JPEG/GIF/WebP；文件头识别见前文归档。X 图集默认最多 4 张并说明剩余，群员引用该说明说「都发/剩下的/补齐」才补未试过/明确失败的图，已确认送达的不重复发。
- 梗百科与工具名：本地 `state/memewiki/memes.db`（`src/meme-wiki.js` + `qq_meme_search`/`qq_meme_add`），不再依赖不存在的 `search_meme_wiki` 等幽灵工具；同步/导入脚本和别名回填见归档或 `scripts/meme-*.mjs`。别名表 `state/member-aliases.json` 是事实源，支持按群作用域与 `locked` 锁定；`qq_alias_remember` 有会话令牌、作用域反推与限频，智能体改不了锁定项。
- 工具开关（`src/social-tool-flags.js`、`state/tool-switches` 与控制台）：默认语音/唱歌/ASMR 工具组关闭以省 schema，但 `[voice:...]` / `[sing:...]` 标记和后台队列仍可用；云端 `generate_image` / `generate_images` / `edit_image` 仅作本地 ComfyUI 画不出来时的兜底。

## 6. 语音链路要点

- 语音合成与发送参数：`src/voice-synthesis.js` + `bridge.js`。情绪/风格档位表在 **`socialV2.voice.tts.profiles`**（`daily` / `sweet` / `spicy` / `explain`，可覆写 temperature/top_k/top_p/repetition_penalty/speed_factor/text_split_method 和可选 `voice` 换嗓子）。`voiceCfg()` 必须把 `v.tts?.profiles` 透出；纯函数 `applyVoiceProfile()` 的优先级：显式 `[voice:sweet:...]` 标记 > 自动判断（情绪/语气/长度）> 缺省 daily。回归：`scripts/test-voice-profiles.mjs`。
- 标记参数白名单与解析在 `src/voice-marks.js`；出站队列在 `src/voice-outbox.js`；空标记不朗读、超长正文保留；队列默认并发 1，失败不堵后续。
- 语音走 `[voice:文本]` 后台队列，唱歌走 `[sing:歌名]` 独立队列；无正文的纯语音/唱歌同步要回执。跨进程传文件路径必须绝对化（`absoluteVoicePath()`），防止 OneBot 按自己的 CWD 找不到文件发出空语音。
- 克隆 TTS 懒启动、按需回收：空闲阈值 `socialV2.voice.tts.idleStopMinutes`（默认 2 分钟），`state/gpu-lease.json` 协调唱歌/合成，guard 看门狗兜底；唱歌租约存续期间不得被 TTS 回收误清。
- 降级可见：克隆失败回退通用音色要打日志并记 `state/voice-stats.jsonl`；不要静默换嗓。

## 7. 画图与参考图

- **出图前必读分册**（按分支取用，别一次全读）：`docs/DRAW-SDXL.md`（二次元/大肥鱼本人/SDXL LoRA/画质锯齿与参数速查表）、`docs/DRAW-QWEN21.md`（千问人像/换装编辑）、`docs/DRAW-REFS.md`（参考图库 refs.py 与五机位）。参数必须照速查表，不在表里的组合先停。
- 默认通道本地 ComfyUI；图生图默认千问 `qwen21`（`edit_mode` 必带），文生图默认光辉 `waiIllustriousSDXL_v170`；显式 `--base illustrious` / `--denoise` / ControlNet / `--ckpt` 才走 SDXL img2img。千问不用 hires、不用 upscale，别把 2048 当目标（超约 2MP 会警告）；上千问/本地写实尺度优先本地。
- 参考图铁律：`refs/wardrobe/` 是软链（工作区外），必须先 `$PY tools/refs.py stage <ID>` 复制到 `refs/pick/` 再喂 `--image`；`refs/depth/` 与 `refs/anime_line` 可直接用。`tools/refs.py -q` 的中文检索依赖 `srch`；2026-12-19 起 `tools/refs_index_util.py` 提供回退，索引重建脚本 `wardrobe_index.py` 也会生成 `srch`，不要再绕过它手写裸索引。回归：`tools/test_refs_index_util.py`。
- LoRA 底座不匹配一律提交前拦截（`guard_lora_base` / `guard_graph_loras`，MCP 侧统一回传 stderr）；千问 LoRA 不挂光辉，H3 视频 LoRA 留「非角色/视频」。名字模糊匹配会告警，相似度低直接报错；三张表键用 basename，目录递归、子目录路径用系统分隔符。
- LoRA 目录变了跑 `$PY tools/lora_sync.py --civitai` 再 `tools/lora_organize.py --apply`（顺序反了落进其他）；常驻 `tools/lora_watch.py` 由启停脚本拉起。角色触发词以 `LORA_TUNING`/控制台回执为准，文件词表无角色词时显式置空，不拿通用外观词充数。
- 画图自检：技术分 ≠ 能发，露骨图强制 `NEED_EYES` 人工分区看；img2img/参考编辑必须过保真关；身份关的 warns 必须打印。具体见 `docs/DRAW-SDXL.md` 与 `tools/qa.py`。

## 8. 常用命令速查

```powershell
# 关键离线回归（不碰正式服务）
node scripts/test-voice-profiles.mjs; node scripts/test-ego-exit.mjs; node scripts/test-console-7799-auth.mjs
node scripts/test-all.mjs --list          # 默认 offline，带层级标签
node scripts/test-all.mjs                 # 只跑 offline
node scripts/test-all.mjs --online        # 加外网只读用例
$env:QQ_BRIDGE_TEST_LIVE='1'; node scripts/test-all.mjs --live   # 显式同意后才碰真实服务

# 画图（参数照 docs/DRAW-SDXL.md 速查表）
$PY tools/draw_hq2.py --prompt "..." --loras "DeepseekChan_illust.safetensors:0.8" --size 896x1216 --no-upscale --hires 1.68:0.55:26 --steps 20 --no-face --check
$PY tools/comfy_flow.py draw --image refs/pick/xxx.png --prompt "..."
$PY tools/refs.py stage <ID>
```

## 9. 变更记录入口

- 2026-12-19：语音档位接线、X-ego 退出码、参考索引检索回退、test-all 分层、Node 引擎线下限、7799 动作令牌、旧用户硬编码路径清理；详见 [docs/audit-fixes-2026-12-19.md](docs/audit-fixes-2026-12-19.md)。
