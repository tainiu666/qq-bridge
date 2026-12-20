# 控制台离线预览与回归测试

这些脚本只读取控制台 HTML，使用内存中的演示数据模拟 API。不会加载项目入口、配置文件、真实 state，也不会连接 QQ 或 DSH。重启、清空、发送消息等按钮只改变内存或返回模拟结果。

## 构建完整控制台

在 `src/console-ui/` 下维护源码。`index.html` 决定样式和页面片段顺序，`main.js` 装配各功能模块并启动页面。安装开发依赖后运行 `node scripts/build-console.mjs`，把生成的 `public/console.html` 和源码一起提交。桥接与离线预览都直接读取这一个页面。

运行 `node scripts/build-console.mjs --check` 可只读核对产物。`node scripts/test-console-static.mjs` 也会执行一致性检查。

## 启动预览

在项目根目录执行：

```sh
npm run preview:console          # 等价于 node scripts/console-ui-fixture.mjs
```

浏览器访问 `http://127.0.0.1:4173`。写请求会打印到终端，也可以访问 `/__fixture/requests` 查看记录。服务只监听 loopback 地址。按 `Ctrl+C` 退出，演示数据随之丢弃。

可用选项：

```sh
node scripts/console-ui-fixture.mjs --port=4174
node scripts/console-ui-fixture.mjs --original --port=4174
node scripts/console-ui-fixture.mjs --html=path/to/console.html
```

`--original` 读取 `scripts/fixtures/console.before.html`（改造前的原版，随仓库保留），仅用于对照预览；正常预览读取 `public/console.html`。

## 离线运维回归

```sh
node scripts/test-console-operations.mjs   # 纯 Node，离线，不需要 playwright
```

脚本直接驱动真实的 `src/video-delivery.js` 投递跟踪器，并启动随机端口（`port: 0`）的 fixture。不启动桥接、不监听 3100、不加载生产配置、不发送真实 QQ / DSH 消息。全部通过退出码 0；任何失败打印 `FAIL` 行并以非 0 退出。

覆盖范围：

- 媒体事件：未传 `mediaType` 时默认 `video`；image / gallery / video / gif 四类；按 `mediaType` / `status` / `scope` 筛选（非法值忽略，counts 仍为整窗计数）；事件里不出现 URL、文件路径、令牌与指纹；2 小时 / 240 条有界截断；磁盘上的旧事件（无 `mediaType`）按视频读出。
- fixture HTTP：`/api/operations/media-deliveries` 的四类媒体、未确认 / 失败 / 去重与一条旧事件；三种筛选；旧 `/api/operations/video-deliveries` 仍可用；`/api/config/raw` 的 revision 往返、并发冲突 409（不落盘、不改运行时）以及不带 revision 的旧调用；`/api/sessions` 的 label / lastActivityAt / busy（含未知 null）；`/api/pending` 的固定 createdAt；`/api/restart` 返回 `old` 并换成新 boot。
- 静态契约（读 `public/console.html` 文本）：运行自检与最近媒体投递排在高级操作之前；重启 / 安全重启全部 / 清空工作区收进 `operationsAdvanced`；媒体筛选 ID 与保留的旧 ID；搜索别名词条；`sessionSearch` 与忙碌 / 空闲 / 未知；待处理等待时长与定位按钮；`restartHealth` 三服务及 `boot.pid` / `boot.startedAt` 比较（只认双方都有的同一字段变化）；`probeBridgeUp` / 401「需重新验证」/「桥接已恢复」仅在三项就绪后出现；`/api/config/raw` 的 POST 带 revision 并处理 `config_conflict`，保存前可用「查看变更」预览脱敏差异。
- 后端源码契约：`readConfigSnapshot` 用同一份字节产出 config 与 revision（含 BOM）；旧 `/api/operations/video-deliveries` 只回 video/gif 且 counts 同步过滤；`lastActivityAtOf` 按 `baseKeyOfConv(key)` 查二代会话，而不是 DSH sessionId。
- 基线：`console-ui-contracts.json` 仍为 24 条写请求，且不含 `/api/config/raw`。

fixture 新增的 mock 只影响离线预览与这套测试：`/api/operations/media-deliveries`、`/api/config/raw` 的 `revision` 与 409、`/api/restart` 的 `old`、`/api/sessions` 的 label / lastActivityAt / busy、`/api/pending` 的 createdAt，以及 `/api/status` 的 `boot`。写请求记录与 `/__fixture/requests` 的行为不变。

## 浏览器回归

```sh
npm run test:console-ui          # 等价于 node scripts/test-console-ui.mjs
node scripts/test-console-ui.mjs --artifacts=docs/ui-verification
```

脚本需要 `playwright` 模块。Windows 上可用本机 Chrome 或 Edge 执行，无需另下 Chromium。用以下环境变量可指定模块和浏览器的位置。

- `PLAYWRIGHT_MODULE`：Playwright 模块目录（例如 `npm install --no-save playwright` 后指向 `node_modules/playwright`）。
- `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH`：Chromium / Chrome 可执行文件。

测试自行启动随机端口的 fixture，并在退出时关闭浏览器和服务。浏览器请求被限制到该 fixture 的 origin，外部请求会被阻止并使检查失败。

覆盖范围：

- 改造前 225 个元素 ID 保留，DOM ID 唯一。
- 14 个导航视图及切换后草稿保留，跨越实际的 3 秒状态轮询。
- 直接进入外号、LoRA 或用量页面，各接口只加载一次。待处理列表支持按会话跳转，黑话滑块实时同步说明。
- 从 GIF 筛选切换到搜索“发图”时按图片查询。投递面板开启自动刷新后，使用浏览器虚拟时钟验证第 3 秒刷新总览，第 5 秒刷新投递。
- 模式及预设、角色创建与切换、静默模式、白名单、安全设置。
- 二代配置上下两个保存按钮的完整 payload，时间单位、零值、工具开关、暂停及恢复。
- 二代配置保存后保留 90 秒等待值。群友外号用单次请求改名，锁定标记继续保留。
- 一代社交参数与会话阶段。
- 黑话添加、搜索、标签切换、确认对话框与学习参数。
- 测试消息、AI 提醒仅发送到 mock API。
- 全部 24 次写请求与改造前的 API payload 基线逐项完全比较。
- 手机 390px 与平板 768px 下各视图没有页面级横向溢出。
- 深色模式：切换生效、写入 `localStorage`、刷新后保持、`aria-pressed` 与 `color-scheme` 同步、正文对比度 ≥ 7:1、深色下 390 / 768px 无横向溢出。
- 未做选择时跟随系统 `prefers-color-scheme`。
- `prefers-reduced-motion: reduce` 下关闭背景动效、页面切换动画与过渡。
- 人格管理全流程：新建 → 点列表载入编辑（内容回填、按钮切到「保存修改」）→ 保存修改 → 改名保存（先重命名再保存）→ 删除（确认框自动接受），每步都断言列表随之更新。
- 仿真提示词：默认可查看且只读、解锁后可编辑、保存后回到只读并提示「需重启 DSH」。
- 思考强度：档位来自 DSH 公布的能力（low/high/max）、默认 max、可切换保存，并断言页面明示只作用于 QQ 会话、不会改 DSH 全局默认。
- 无 JavaScript 错误、未知 API 或外部网络请求。

新增的控制台 API 都已在 `console-ui-fixture.mjs` 里 mock；**改动控制台时若加了新接口，必须同步补 mock**，否则本套件会在「未知 API」这一项失败。

媒体投递、配置 revision、重启 `old`、会话 / 待处理的新字段由上面的「离线运维回归」一并校验，不需要浏览器。

`--artifacts` 会保存检查结果 JSON、模拟写请求记录和桌面 / 手机截图（浅色与深色各一组），截图时会静止动画以保证可复现。默认不生成额外文件。

## 基线说明

`console-ui-legacy-ids.json` 保存改造前的 225 个元素 ID。`console-ui-contracts.json` 来自原控制台在相同 fixture 中执行相同操作后的 24 次写请求，包含二代配置的完整嵌套参数。

只有后端契约经过明确调整时才更新基线。`scripts/fixtures/console.before.html` 是改造前的原版控制台（通常无需改动），重录时运行：

```sh
node scripts/test-console-ui.mjs --original --record-baseline
```

普通回归不依赖 `console.before.html`。不要用真实的 `test-console.mjs` 替代本脚本：那个脚本可能向真实 QQ 发送消息。

此回归验证前端行为和提交契约，不能替代真实 QQ / DSH 集成测试。
