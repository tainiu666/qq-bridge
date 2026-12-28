# 仓库目录地图（FOLDER_MAP）

> 说明仓库目录、主要脚本和运行数据的用途。
> 本文**只描述现状**，不构成改动指令。文档索引见 [README.md](README.md)。
>
> 最后核对：2026-12-19。

---

## 一、顶层布局

```
DSH/                         ← 工作区根（不是仓库根）
├── qq-bridge/               ← 本仓库（QQ ↔ DSH 桥接）
├── voice-tool/              ← 独立「发语音」工具（从 qq-bridge 拆出；不依赖桥接运行）
├── 发语音-图形界面.cmd      ← 工作区根的双击启动器 → 进 voice-tool/ 起图形界面
└── 重启DSH-加载语音工具.cmd  ← 工作区根的运维启动器（重启 DSH 让 MCP 工具重新挂载）
```

`qq-bridge/` 内部：

| 目录 | 作用 | 能不能删/动 |
| --- | --- | --- |
| `src/` | **桥接内核**：主程序、DSH 客户端、三个 MCP server、黑话/表情/语音共享库 | 不能动。`bridge.js` 是主程序（约 481KB / 8,271 行，阶段 2 拆分后）；`voice-core.js` 与 `snowluma-conn.js` 是**独立工具也在用的单一实现**。目录以 `.js` 为主，另有 `dsh-auto-route.mjs` / `dsh-dispatch.mjs` / `dsh-dispatch-files.mjs` / `state-acl.mjs`；`bridge.js` 超过 512KiB 不进代码索引，历史 `.bak-*` 不入库 |
| `scripts/` | 启动 / 运维 / 测试 / 夹具脚本；分类索引见 [`scripts/README.md`](../scripts/README.md) | 测试脚本不能删；不再被引用的一次性工具移入 `scripts/legacy/`，不要混在顶层 |
| `dsh/` | 要装进 DSH 的东西：`agent-presets/qq-chat-v2`、`agent-presets/qq-chat-v2-owner`（preset 的**权威源**，含工具白名单 `qq-tool-restrict.mjs` 的 re-export 壳）。DSH 0.1.7 起 preset 以 bundle patch 形式安装，patch 由 `scripts/build-agent-preset-patches.mjs` 从这里的源生成到 `plugins/qq-agent-presets/presets/` | 改 preset 会影响所有人设行为；改完必须重新生成 patch |
| `plugins/` | DSH 插件：`qq-mode-console`（暴露 `qq-mode` 设置命名空间；**只有 host 半**，浏览器 UI 卡片未实现）、`qq-agent-presets`（生成两个 preset 行；守卫实现为 `qq-tool-restrict-lean7.mjs` 群聊版与 `qq-tool-restrict-fullpower.mjs` 主人版，`qq-tool-restrict.mjs` 仅为兼容转发壳） | 改了要重装/重启 DSH |
| `roles/` | 人格卡（共 5 个 .md：小鲸鱼 / 傲娇助手 / 游戏懂哥 / 肉便器 / README）：控制台「人格与角色」页可编辑，保存即生效 | 用户内容，别乱动 |
| `public/` | 浏览器静态资源：`console.html`（桥接自带控制台，127.0.0.1:3100）与 `console-login.html`（离线铸造登录页） | 只保留这两个入口；历史备份 `console.html.bak` 已移出仓库 |
| `assets/` | 仓库用图片等资源（`deepseek娘.png`；`project-intro.mp4` 已改为 Release 附件、不入库） | 别加体积大的二进制 |
| `audio/` | **语音库**（用户的真实音频）。桥接的 AI 语音工具只能发这里的文件；独立 `voice-tool` 默认也指向这里 | **用户文件，绝不删除/移动** |
| `state/` | **运行时数据**（会话映射、模式、角色、黑话库、日志、锁、令牌）。`.gitignore` 排除 | **用户数据，绝不删除/移动** |
| `docs/` | 全部文档，按用途分子目录（见第三节） | 见第三节 |
| `node_modules/` `.npm-cache/` | 依赖与 npm 缓存 | 忽略 |
| `config.json` | 运行配置（真实配置**不入库**）；模板是 `config.example.json` | 值属于用户，别改 |

---

## 二、`scripts/` 命名约定

脚本目录包含启动、安装、运维、自动化测试和测试夹具。

| 前缀 / 形态 | 含义 | 归宿 |
| --- | --- | --- |
| `test-*.mjs` | **自动化测试**。其中被 `scripts/test-audit.mjs` 列进 `tests[]` 的那些会跑在 `npm run test:audit` 里（离线、不发真 QQ 消息、不用生产凭据） | 保留，改动需同步 test-audit 清单 |
| `test-dsh-*.mjs` | **需要活的 DSH**（不在 `test:audit` 里）：`test-dsh-auth.mjs`（鉴权链路）、`test-dsh-inbox-projection.mjs`（会话队列投影解析，离线）、`test-dsh-session-retire.mjs`（退役会话的端到端回归）、`test-dsh-v2-wait.mjs`（preset 工具面） | 保留（改 DSH 契约时必须跑） |
| `test-audit-*.mjs` | test-audit 的子模块（`test-audit-bridge` / `-protocol` / `-security` / `-setup` 及其 `-helpers`/`-guards`），被上一个直接运行 | 保留 |
| `test-console-ui.mjs` + `console-ui-*.json` / `console-ui-fixture.mjs` / `fixtures/` | 控制台**离线浏览器回归**与基线（`npm run test:console-ui` / `npm run preview:console`），说明见 [guides/CONSOLE-UI-TESTING.md](guides/CONSOLE-UI-TESTING.md) | 保留（基线只在后端契约真变时才重录） |
| `send-*.mjs` | 面向 SnowLuma/QQ 的**真发送**小工具（`send-voice.mjs` 走桥接；`send-test-group.mjs` 发测试群） | 保留，但注意会真的发消息 |
| `setup-*.mjs` | **安装/初始化**：把 preset、MCP 挂载写进目标设备的 DSH（`setup-dsh.mjs`，幂等） | 保留 |
| `verify-*.mjs` | **一致性校验**：`verify-dsh-021-adaptation.mjs`（DSH 适配；`npm run verify:adaptation`）、`verify-persona-config.mjs`（人格配置） | 保留 |
| `probe-*.mjs` | **探针**：用来问 DSH/SnowLuma「实际支持什么」（RPC 形状、工具清单、事件流、工作区、模型、协议帧、settings 命名空间）。鉴权统一走 `probe-auth.mjs` | 保留，按需重跑 |
| `probe-020-protocol.mjs` / `probe-020-settings.mjs` | 0.2.0 版探针：前者采样 `session/control` baseline、`session/projections`、`session/follow`、`$events`、`session/cancel` 的**原始帧结构**；后者列 settings 命名空间并**幂等写回**验证 `qq-mode` 可写。控制台「改模式不生效」时的第一手诊断 | 保留（`npm run probe:protocol` / `probe:settings`） |
| `scan-dsh-tool-names.mjs` + `dsh-tool-names.mjs` | **工具名对账**：从已安装的 DSH 包里抽真实工具名，与 QQ 守卫的 restrict 名单双向求差（防拼错假名静默失效 / 防新版本新增能力漏隐藏）。抽取实现只有 `dsh-tool-names.mjs` 一份，`test-preset-local-tools.mjs` 与 `scan-dsh-tool-names.mjs` 共用 | 保留（每次升级 DSH 后跑一次） |
| `probe-snowluma-heartbeat.mjs` | 只读探针：连 SnowLuma 的 OneBot WS，等一个 `meta_event/heartbeat`，打印载荷里的 `status.online` / **`status.good`**。桥接的上游健康主信号就是这个字段——它存不存在、拼写对不对只能拿**真实运行时**验证（SDK 不校验 data 载荷，取错字段不会报错）。不发消息、不建会话 | 保留（`npm run probe:heartbeat`） |
| `voice-tool-locator.mjs` | 「发语音」独立工具（在仓库上一级 `../voice-tool/`）的位置解析 + 「它不在本仓库」时的统一跳过口径；支持 `QQ_BRIDGE_VOICE_TOOL_DIR` 覆盖 | 保留（被 8 个测试引用） |
| `audit-bridge-harness.mjs` | 虚拟网关 + 沙箱化的桥接行为审计脚手架（被 `test-audit-bridge.mjs` 使用） | 保留 |
| `harden-state-acl.mjs` | 收紧 `state/` 目录权限（Windows 上 `mode 0o600` 是空操作，必须动 ACL）。直接试 → 失败提权重试 → 仍失败则打印可复制命令；**任何路径都以 0 退出，绝不阻断启动**。被 `start.bat` 调用 | 保留（`start.bat` 依赖） |
| `diagnose-acl.mjs` | 只读盘点：列出仓库里所有被**切断 ACL 继承**的路径，分「有意收紧（`state/`、`config.json`）」与「非预期收紧」两类，并对后者打印恢复继承的命令。背景见 [guides/SECURITY_BASELINE.md](guides/SECURITY_BASELINE.md) §2.6：DSH 沙箱的写权限只靠继承下发能力 SID，切断继承 ⇒ 沙箱里写不进去。**必须在无沙箱终端跑**（沙箱禁止以管道 stdio 拉起 icacls） | 保留（`npm run diagnose:acl`） |
| `dsh-modules.mjs` | 小工具：按路径加载 DSH 安装内的模块 | 保留 |
| `check-onebot-status.mjs` | 手工排查：查 OneBot 连通性 | 保留（运维常用） |
| `patch-snowluma-sdk.mjs` | 修复 SnowLuma SDK 的 ESM 打包问题 | `postinstall` 依赖 |
| `check-refs.mjs` | 引用检查：`package.json` 脚本入口、文档相对链接、正文仓库路径引用 | 保留（`npm run check:refs`，CI 语法 job 执行） |
| `audit-scripts.mjs` | `scripts/` 体检：语法 / 重复 / 孤儿 / npm 悬挂指向 | 保留（`npm run audit:scripts`，手工运行） |
| `legacy/` | 已脱离 CI 与现行文档的一次性归档工具（如 SnowLuma 2.4.2 旧补丁/校验） | 确认不再需要后清理，说明见 `legacy/README.md` |

---

## 三、`docs/` 结构

```
docs/                     # 本机实际结构（2026-12-19 核实）
├── README.md             # 文档索引  ← 先看这个
├── FOLDER_MAP.md         # 本文件
├── config-reference.md   # 配置项字段说明（已脱敏，不含真实值）
├── MODELS-INVENTORY.md   # 本地模型清单
├── DRAW-SDXL.md          # 光辉/SDXL 主力线
├── DRAW-QWEN21.md        # 千问写实线
├── DRAW-REFS.md          # 参考图库 refs.py
├── archive/                     # 历史审计、旧适配、早期试验和旧约定
└── guides/               # 安装、适配、运维与测试
```

文档按用途放在 `docs/` 或 `docs/guides/`，并加入 [文档索引](README.md)。本机专用资料的忽略规则见根目录 `.gitignore`。

---

## 四、测试入口

- `node scripts/test-all.mjs` 运行全部 offline 离线回归（子进程强制 `QQ_BRIDGE_TEST_LIVE=0`）。
- `node scripts/test-all.mjs --online` 额外跑可能联网的只读用例；`--live` 需同时设置 `QQ_BRIDGE_TEST_LIVE=1` 才会读写真实服务状态。
- `node scripts/test-all.mjs --list` 查看各用例层级与跳过统计。
- `npm run test:audit`、`npm run test:video`、`npm run test:console-ui` 分别跑独立审计子集/视频链路/控制台回归；对照预览使用 `scripts/fixtures/console.before.html`。
- `npm run verify:adaptation` 检查已安装 DSH 的适配情况。

---

## 五、独立工具 `voice-tool/`（不在本仓库内）

| 路径 | 作用 |
| --- | --- |
| `voice-tool/voice-cli.mjs` | 命令行：交互菜单 / `send` / `list` / `check` / `remove` / `status` |
| `voice-tool/voice-gui.mjs` | 图形界面：只监听 127.0.0.1 的本地小服务 + 一次性令牌 + 浏览器 UI |
| `voice-tool/public/voice.html` | 图形界面前端（拖拽上传、试听、音量、发送、历史） |
| `voice-tool/发语音.cmd` | 命令行启动器（纯 ASCII，双击即用） |
| `voice-tool/config.json` | 工具自己的配置（**可选**）。本机显式把 `voice.voiceDir` 指向 `../qq-bridge/audio`，让已有音频继续可见 |
| `voice-tool/config.example.json` | 配置模板 |
| `voice-tool/state/` | 运行时：`voice-gui-url.txt`（当前界面地址 + 一次性令牌） |

共享内核**不复制**：工具经 `../qq-bridge/src/voice-core.js` 与 `../qq-bridge/src/snowluma-conn.js`
引同一份实现（qq-bridge 里的 `src/send-voice-lib.js` 也是转发这同一份）。

---

## 六、`state/` 运行时数据细分（2026-11-11 实测）

`state/` 是运行时数据区，**不是代码**，动它要格外小心（上面第一节已写明「用户数据，绝不删除/移动」）。
这里只解释每一项是什么，删不删由主人决定。

| 路径 | 里面是什么 | 能不能清 |
| --- | --- | --- |
| `sessions.json` | 会话 key（group:/private:）→ DSH sessionId 的映射 | 不能删（删了会重建会话、丢历史关联） |
| `social-v2.json` | 二代仿真状态：唤醒配置、未读水位、唤醒次数、上次唤醒原因 | 不能删 |
| `current-role.json` | 当前人格卡（只在私聊生效，群聊固定用群友版） | 不能删 |
| `slang.json` / `member-aliases.json` | 群聊黑话库、群友外号表（文件级持久） | 不能删 |
| `stickers.json` / `emotion.json` | 收藏表情索引、情绪状态 | 不能删 |
| `voices/` | **克隆音色库**（`cute77` 是常驻默认嗓子） | 不能删 |
| `wb-profile-*/` | `qq_browse` 的持久浏览器 profile。当前只有 `wb-profile-douyin`（约 620MB，**含迁移来的抖音登录态**） | 删了就要重新登录 |
| `wb-cache/` | 刷站结果缓存（30 分钟内回放，防抖音限流给空） | 可清，自重建 |
| `douyin-play.json` | 抖音无水印直链缓存（`qq_watch_video` 秒回靠它） | 可清，自重建 |
| `nekowhale/` | 表情包素材（约 128MB） | 功能数据，别删 |
| `asmr/` | ASMR 索引（约 74MB） | 功能数据，别删 |
| `agents/` | DSH agent 状态备份（约 23MB） | 别删 |
| `tool-calls.jsonl` / `token-usage.jsonl` | 工具调用与 token 记账（只追加） | 可截断 |
| `bridge.log` / `guard.log` / `bridge-stdout.log` | 运行日志（stdout 那份是崩溃取证用的） | 可截断 |
| `*.lock` | 单实例锁（`guard.lock` / `bridge.lock`） | **不要手删**（会让守护判定错乱） |
| `tmp/` | 临时区：历次排查写的调试脚本（.mjs/.py/.cjs/.ps1）都在这里，2026-11-11 已清空 | 随便清 |
| `acceptance/`、`bench/` | 本地验收和基准测试产物 | 验收完成后可清理 |
| `edge-profile/` | 旧 Edge 的 profile（现在全链路已改 Chrome 优先） | 可删，但 `prune-browser-profiles.mjs` 里列为 SKIP，故保留 |

`audio/`（仓库根，不在 state 里）是**语音库**：`sing-*.wav` 是唱歌产物（每条 3~10MB，占 187MB 的大头），
其余是发过的语音条。桥接的 `qq_send_voice` 只能发这里的文件，所以**脚本不会自动删它**。

---

## 七、2026-11-11 本轮新增 / 变更

| 文件 | 作用 |
| --- | --- |
| `src/song-source.js` | 找歌：网易云 / QQ音乐 / 酷狗 / Meting 多源，只认正规音源（过滤翻唱/伴奏/串烧/片段），带搜索缓存 |
| `scripts/sing-review.py` + `src/sing-review.js` | 唱歌自审：拿原唱干轨同一时间轴比音高命中/有声覆盖/节奏包络，出 0~100 分 |
| `scripts/browser-login.mjs` + `.cmd` | 给持久 profile 做一次人工登录（扫码）。`node scripts/browser-login.mjs douyin` |
| `scripts/sync-chrome-login.mjs` | 从日常 Chrome 同步登录态到刷站 profile（需 Chrome 没在跑，或加 `--kill`） |
| `scripts/prune-browser-profiles.mjs` | 网页 profile 瘦身：只清 Cache / Code Cache / Service Worker / component_crx_cache 等可再生数据，**不碰 Cookies / Local Storage / IndexedDB** |
| `src/web-read.js` | 浏览器探测改为 **Chrome 优先**（原来是 Edge 优先） |
| `src/web-browse.js` | ① 新增 B站/知乎/贴吧/微博四处 XHR 条目映射（原来只有抖音/小红书，导致「抓到 45 个接口、条目 0 条」）；② 磁盘/媒体缓存硬上限 + 跑完自动清；③ 禁用 Chrome 组件下载（每次省 447MB 白下载） |
| `src/lookup.js` | `hot_list` 增加微博热搜源（需浏览器 UA + referer，裸请求会 403） |

改这些之前都留了 `.bak-20261111-*` 备份；`src/` 里 2026-11-10 那批 `bridge.js.bak-*` 已在本轮清掉（改动早已稳定）。
