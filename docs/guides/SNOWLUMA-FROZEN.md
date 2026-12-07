# SnowLuma 弃更 · 冻结自保与回滚 Runbook

> 状态：✅ 2026-11-14 落地（第 1 层「冻结自保」，零运行风险）

## 0. 背景

- SnowLuma 上游 GitHub 仓库已被作者删除；官方文档站 snowluma.github.io 与若干 fork 仍在。
- npm 仍托管 @snowluma/sdk 与 @snowluma/mcp（本项目锁 1.14.22），但**不保证永远可供**。
- 本项目运行时直接依赖 @snowluma/sdk 的 WebSocket 客户端；QQ 原生 hook（DLL）是上游专有组件。
- 结论：今天的收发完全不受影响；本方案只做「冻结 + 可离线重建 + 回滚/换网关指引」，不改运行代码。

## 1. 冻结了什么（三处版本对齐）

| 文件 | 冻结后 |
| --- | --- |
| package.json | @snowluma/sdk = 1.14.22，@snowluma/mcp = 1.14.22（精确，去掉 ^） |
| package-lock.json | 顶部声明 + 两个 node_modules 节点 version/resolved/integrity 均为 1.14.22 |
| pnpm-lock.yaml | @snowluma/*@1.14.22 + specifier 1.14.22 |

原先三者不一致（package.json ^1.14.20 / package-lock 1.14.20 / pnpm-lock 1.14.22），已统一到 1.14.22。
test-snowluma-upstream-health.mjs 有一条断言专门盯这个，任何一处漂移都会红灯。

## 2. 离线恢复包（个人缓存，不入库）

- 生成：node scripts/freeze-snowluma.mjs  →  state/frozen-snowluma/
- 内容：当前**已打过 postinstall 补丁**的 sdk(116 文件) + mcp(15 文件) 完整目录 + 逐文件 sha256 + manifest.json + RESTORE.md。
- state/ 已被 .gitignore 排除：这是**个人离线重装缓存**，不入库、不再分发（NOTICE 2.2 / 设计不变量 L6）。
- 校验：node scripts/freeze-snowluma.mjs --check（或 npm run verify:snowluma-frozen 的第 4 步）。

## 3. 离线重建 node_modules（断网也能复活）

场景：pnpm/npm 拉不到 @snowluma/*，或 node_modules 被误删。

1. 先还原基础依赖（@modelcontextprotocol/sdk、zod、js-yaml 等 MIT 包，本恢复包不管它们）：
   若整棵树都没了，运行 pnpm install --offline（从本机 pnpm store 还原）。
2. node scripts/freeze-snowluma.mjs --restore   （先全量校验 sha256，再写回 node_modules/@snowluma/*）。
3. node scripts/verify-snowluma-frozen.mjs       （应 ALL PASS）。
4. 重启桥接。

## 4. 一键验收

- npm run verify:snowluma-frozen   —— 6 组本地断言（精确锁 / 双 lockfile / 恢复包完整性 / 离线 import / 现装补丁），无网络。
- node --test scripts/test-snowluma-upstream-health.mjs —— 含精确锁一致性断言。

## 5. 回滚 Runbook

- 想把版本退回旧状态：从本目录 backups 或 git 恢复 package.json / package-lock.json / pnpm-lock.yaml，再 pnpm install。
- 恢复包版本与 package.json 不一致时：改完 lockfile 后重跑 node scripts/freeze-snowluma.mjs 刷新恢复包。
- 桥接本身无需回滚（本方案未改 bridge.js）。

## 6. 换网关 Runbook（SnowLuma 彻底跑不动时）

大肥鱼只认 OneBot v11 协议，理论上可换任何 OneBot v11 网关（SnowLuma 旧版 / fork / NapCat / LLOneBot 等）。

改 config.json 的 snowluma 段（无需改代码）：

- snowluma.wsUrl     ：新网关的 OneBot WebSocket 地址（收事件）。
- snowluma.httpUrl   ：新网关的 OneBot HTTP API 地址（发消息/查资料）。
- snowluma.accessToken / wsAccessToken ：HTTP 与 WS 两个 token（不同网关可能不同）；
  SnowLuma 的 token 按账号分文件存在其安装目录 config/onebot_<QQ号>.json（HTTP 与 WS 各一份）。
- snowluma.followDiscoveredEndpoint ：是否跟随自动探测到的端口改连；多实例/多账号建议设 false。

换网关后可能**静默退化但仍可用**的 SnowLuma 专有能力（桥接已 try/catch 兜住，不影响主链路）：

- bot_status 账号上下线事件（SnowLuma 1.14.17+ 才有）；
- 心跳 status.good（SnowLuma 对接收链路的自评）；
- *_custom_face 系列收藏表情动作（Lagrange/SnowLuma 扩展）；
- 视频消息透传的三个字段（依赖 patch-snowluma-video-meta 补丁）。

换完自检：/api/status 的 snowluma 快照应 reachable/online；MCP 工具 snowluma_status 应能取到账号信息。

## 7. 本方案不做什么

- 不改 bridge.js、不动原生组件、不代启停 SnowLuma（L6 只探测不部署）。
- 不把 SnowLuma 源码/二进制/catalog 入仓分发（NOTICE 2.2）。
- 不做「去 SDK 化」（第 2 层，自写 OneBot v11 本地客户端替换 @snowluma/sdk）与「换网关实测」（第 3 层）——
  这两项是后续方向；NOTICE 也记录了「计划在 QSH 中移除 @snowluma/* 依赖」。本方案为过渡，已把过渡期的可重建性与回滚路径备好。

## 8. 钩子看门狗（自动恢复）

背景：SnowLuma 原生 [Hook] 的消息上报通道会静默死亡——心跳/状态还活着（get_status 假报 good=true），群里新消息不再作为 [Event] 投递，于是“看着健康、实际哑掉”（2026-11-15 12:41 实测过一次，群历史有 12:46–13:21 消息但日志零 [Event]）。

原理：对比两个时间——
- T_qq：用 get_group_msg_history（读 QQ 客户端本地存储，钩子死时仍可用）取允许群里“他人”最新消息时间；
- T_chat：桥接最近一次真正收到“他人消息事件”的时间（snowlumaHealth.lastChatAt）。
若群近 activeMs 内有他人消息、且 T_qq 比 T_chat 新超过 graceMs，连续 consecutiveHits 轮 → 判定钩子静默 → 默认自动重启 SnowLuma（restart-snowluma.ps1 重注入钩子）并告警。实现见 src/snowluma-hook-watchdog.js。

配置（config.json 的 snowluma.hookWatchdog，均有默认值，不配也生效）：
- enabled：总开关（默认 true）
- autoRestart：静默时是否自动重启 SnowLuma（默认 true；设 false = 只告警不重启）
- intervalMs / activeMs / graceMs / consecutiveHits / cooldownMs：见 src/config-docs.js
状态：/api/status 的 hookWatchdog 字段（status / hits / lastQqMsgAgoMs / lastChatAgoMs / lastRestartAt）可观测。

合规提醒：只读探测无碍；但 autoRestart 是“程序化启停 SnowLuma 进程”，触碰本项目 L6 不变量与 SnowLuma EULA 5.4 的保守立场。因此做成开关，默认按主人要求开启，随时可设 autoRestart:false 降为仅告警。

注意：改 bridge.js 后需重启桥接生效（控制台重启或 guard 自动重拉；重启期消息入队不丢）。

测试：npm run test:hook-watchdog 与 node --test scripts/test-snowluma-upstream-health.mjs。

