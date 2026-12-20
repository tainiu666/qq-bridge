# QQ Bridge 21 项修复与验收记录 · 2026-12-12

> 本文为 2026-12-12 当时审计快照；版本号、行号、测试数量与现场路径均为当时记录，现行以 `package.json` / `scripts/test-all.mjs --list` 与实际文件为准。

对应[原始核查记录](functional-audit-2026-12-12.md)。6 项 P1、11 项 P2、4 项 P3 均在本地工作区修复并通过各自的复现场景。没有向真实 QQ 发消息，没有修改线上配置或重启服务。

## 验收结论

- Windows、Node 26.14.0。最终一次联合运行包含 21 个测试入口，Node 测试运行器报告 175 项通过、0 项失败。部分入口内部还有独立断言，未重复相加。独立语音工具和上级启动器在本机缺失，相关脚本内部明确跳过了这些外部组件。
- Chrome 真实页面套件两轮均为 51/51，每轮 48 次模拟写入。覆盖桌面和 390、768 像素宽度。测试使用临时 Playwright Core 和本机 Chrome。
- 另把 Chrome 的配置、暂停、梗词库、用量请求接至独立桥接的真实 HTTP 处理函数，核对临时配置、定时器、SQLite 和账本。其余界面请求由离线夹具提供。该联动检查覆盖 01、02、03、08、18、19、20、21。
- 视频处理用仓库 FFmpeg 实际裁剪有声视频、转换 GIF、抽帧。外站下载、QQ 回执、DSH 对话和语音合成使用测试替身。没有验证真实群聊送达、外站可用性、GPU 唱转试听或正式进程热更新。未跑含真实写入的全仓 `test-all`。

## 逐项回归

表内各项均通过。脚本位于 `scripts/`。

| 编号 | 实际检查与结果 | 主要测试入口 |
| --- | --- | --- |
| 01 | 配置首次读取 503 时两个保存按钮禁用。恢复后只提交改动的字数上限 360。临时磁盘中两个关闭的开关、预设和 31 级用语强度不变。已有草稿重读失败也保留。 | `test-console-ui.mjs`、`test-functional-audit.mjs` |
| 02 | 临时配置损坏时，暂停和恢复立刻生效，接口返回 500、`persisted=false`，页面提示未持久化。重试成功后重建实例，状态正确。 | `test-functional-audit.mjs`、`test-console-ui.mjs` |
| 03 | 剩余 120 秒的潜水在修改发送参数、重复提交和只改触发概率后保留原截止时间和定时器。加速测试中有限改无限触发 0 次，改回有限触发 1 次。管理员配置保留。 | `test-functional-audit.mjs` |
| 05 | 一代私聊首条、活跃、试探各提交一次。群聊活跃时仍等待批量处理。 | `test-functional-audit.mjs` |
| 06 | 紧贴、空格、中文标点与秒数前空格均保留 `p=2`。裁剪目标整条下载与整条发送均为 0。末尾斜杠及与 X 链接混排也能区分。 | `test-video-auto.mjs`、`test-video-clip.mjs` |
| 07 | 改名和正文一次提交。空正文拒绝写入，原文件仍在，编辑器可直接补正文重试。当前启用角色跟随改名。 | `test-functional-audit.mjs`、`test-console-ui.mjs` |
| 08 | 潜水下限、连发间隔、基础间隔和每字间隔的 0 值经过浏览器、磁盘、接口及运行时验证。固定、按字数、随机三种间隔模式可得到 0。 | `test-functional-audit.mjs`、`test-console-ui.mjs` |
| 09 | 读取失败显示状态未知。重置 503 后页面保留列表。临时配置无法写入时后台 3 个会话和暂停状态也保留，修复后重试成功。 | `test-functional-audit.mjs`、`test-console-ui.mjs` |
| 10 | 中文逗号分隔的两条 B 站链接按序投递，各自保留分 P。X 链接以逗号、句号、顿号或分号分隔时保留两个位次。 | `test-video-auto.mjs` |
| 11 | 同一条消息分别要求 GIF 和视频，实际模拟路径各处理一次。能力询问未触发转换，单独裁剪也未拦住另一条视频。 | `test-video-auto.mjs` |
| 12 | 省略类型的抖音作品页进入视频下载器，返回 `saved=true`、`sent=false`，QQ 投递数为 0。 | `test-functional-audit.mjs` |
| 13 | 恢复 51 条时首批 50、待续 1，第一次快照仍有 51 条。核对顺序、重复恢复、接收新任务、清空与跨批去重。 | `test-voice-chain.mjs`、`test-functional-recovery.mjs` |
| 14 | 201 字正文以纯文本保留，3 个标记合成前两条、第三条正文保留，空参数标记不朗读。核对模拟 QQ 收到的文本和合成队列。 | `test-functional-audit.mjs`、`test-voice-chain.mjs` |
| 15 | 原唱和参考音频通过设置的解释器调用探测脚本。模拟执行器两次返回 221 Hz，空结果回退为 0。 | `test-functional-audit.mjs` |
| 16 | 同一份峰时快照在谷时重放，金额仍为 ¥10，日志仅 1 行，重新载入仍为 ¥10。 | `test-token-usage.mjs` |
| 17 | 同群旧会话 201 轮、新会话 1 轮，查询最近 200 轮时新会话第 1 轮排首位。 | `test-token-usage.mjs` |
| 18 | 相同前缀的两个未归属会话分别显示，浏览器按完整键点开，各自读回 1000 和 2000 个未命中输入 token。 | `test-functional-audit.mjs`、`test-token-usage.mjs` |
| 19 | 已知模型不提示缺价。峰时采样 ¥10 与谷时基线 ¥5 分开核算，页面说明两者的计价时间和差额。金额均为本地估算。 | `test-token-usage.mjs`、`test-console-ui.mjs` |
| 20 | 页面点编辑、确认覆盖后只改别名。临时库的摘要、用法和出处仍在，已删除的词条不会被过期编辑重新创建。 | `test-console-ui.mjs`、`test-functional-audit.mjs` |
| 21 | 51 条词库删除第二页唯一一项，自动重新查询第一页，显示 50 行和第 1 / 1 页，翻页按钮禁用。 | `test-console-ui.mjs`、`test-functional-audit.mjs` |

## 回归中追加处理

补齐了回执测试临时副本中的 `share-card.js` 依赖。去掉测试进程临时指定的 `FFMPEG_PATH` 后，仓库自带的 Linux 文件名回退场景也通过。另覆盖链接尾部斜杠、中文查询值、语音任务重复恢复与重置写盘失败。浏览器用例改为验证字段级提交、现有二代预设、14 个视图和独立 GET 次数。

## 复跑

从仓库根目录执行，确保 `QQ_BRIDGE_TEST_LIVE` 未启用，FFmpeg 查找测试使用默认环境。浏览器入口需要可用的 Playwright 和 Chrome 或 Edge，可通过 `PLAYWRIGHT_MODULE` 指定已安装的模块。

```powershell
node --test --test-concurrency=3 scripts/test-voice-chain.mjs scripts/test-voice.mjs scripts/test-voice-system.mjs scripts/test-token-usage.mjs scripts/test-functional-audit.mjs scripts/test-functional-recovery.mjs scripts/test-console-operations.mjs scripts/test-qq-media-send.mjs scripts/test-video-clip.mjs scripts/test-video-auto.mjs scripts/test-video-link-chain.mjs scripts/test-ytdlp-merge.mjs scripts/test-ytdlp-download-audio.mjs scripts/test-qq-delivery-receipts.mjs scripts/test-v2-initial-prompt.mjs scripts/test-reply-wait.mjs scripts/test-qq-model-view.mjs scripts/test-token-economy.mjs scripts/test-qq-preset-contract.mjs src/core/session-router.test.mjs
npm run test:console-ui
```

工作区仍有原有未提交改动及未跟踪文件。发布时应包含被引用的 `src/bili-links.js`、`src/share-card.js`、`src/video-clip.js`、`src/video-link-batch.js` 及新增测试。后端运行实例需重载，控制台需刷新。未在本次操作中执行部署或 Git 提交。
