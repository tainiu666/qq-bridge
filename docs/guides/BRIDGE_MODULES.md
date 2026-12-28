# 桥接拆分模块地图（阶段 2）

`src/bridge.js` 保留启动组装、事件入口、控制台路由总装和跨模块编排；可独立验证的纯逻辑/胶水按下表拆出。

| 模块 | 职责 |
| --- | --- |
| `src/bridge-keys.js` | 会话 key 归一/槽后缀、`canonicalV2Key`、SELF_KEY 编码、`allowed`、审批词 |
| `src/agent-tokens.js` | 已知 agent token 登记、片段检测、日志/出站脱敏 |
| `src/bridge-text.js` | 静默标记、内部叙述/发送工具判断、CQ 转义、JSON 字符串解包 |
| `src/media/segments.js` | OneBot 消息段媒体摘要与元数据提取 |
| `src/bridge-log.js` | 带行数上限日志器、本地时间、`withTimeout` |
| `src/bridge-config.js` | 模式归一、`config.json` 读写/快照/迁移、默认配置合并、`loadConfig`、思考强度归一 |
| `src/bridge-runtime.js` | 单实例锁、端口探测、锁记录判定、计划任务重启控制 |
| `src/emotion/bridge-store.js` | 情绪库持久化/防抖保存/只读降级、观察回放与唤醒提示渲染 |
| `src/bridge-segments.js` | OneBot 消息段转文本、语音条转写 |
| `src/bridge-initial-prompts.js` | 会话初始提示词读写/校验/首次唤醒注入 |
| `src/media/cache-cleanup.js` | 媒体缓存启动/定时清理 |
| `src/bridge-profile.js` | 站点固定浏览器 profile 与浏览后端选择 |
| `src/bridge-support.js` | 活动日志、角色状态文件、fish identity 缓存 |
| `src/bridge-tool-log.js` | 反馈记录、工具调用日志与参数脱敏 |
| `src/dsh-model-defaults.js` | DSH 全局默认模型读取/还原 |
| `src/bridge-role.js` | 人格卡缓存、按对象切人格、热切换提示、注入节奏 |

## 维护约定

- 新拆模块优先用工厂函数注入 `fs/path/log/cfg` 等依赖，保留离线夹具的替换能力；模块本身不要写死真实 `state/` 路径。
- `scripts/audit-bridge-harness.mjs` 用 VM 执行 `bridge.js` 源码并剥离 import：**新增被 `bridge.js` 引用的模块，要同步在夹具里 import + 注入 context**，否则所有集成测试会 `ReferenceError`。
- 契约测试优先直接 import 模块做行为断言；只有确实需要检查“生产是否接线”时才读 `bridge.js` 源码，并尽量只检查调用点。
- 行为回归入口：`scripts/test-bridge-helpers.mjs`、`scripts/test-bridge-modules.mjs`（均已纳入 `test:audit`）。
