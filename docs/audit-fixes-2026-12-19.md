# 2026-12-19 审计补齐记录

对应 2026-12-19 只读体检里确认的各项缺陷，逐条落地与回归口径如下。未重启线上桥接/7799/3100，也未对真实 QQ 投递消息。

## 已修

| 项 | 修复 | 回归 |
| --- | --- | --- |
| 语音情绪/风格档位不生效 | 实际配置在 `socialV2.voice.tts.profiles`，`bridge.js` 的 `voiceCfg()` 之前漏透出该字段；现返回 `v.tts?.profiles`；把档位选择/参数套用抽成纯函数 `applyVoiceProfile()`（`src/voice-synthesis.js`），换嗓子副作用仍在调用方处理；数值校验增加 `Number.isFinite`，非法值不再污染 plan；`src/config-docs.js` 补 `socialV2.voice.tts.profiles` 说明。 | `scripts/test-voice-profiles.mjs`（daily/sweet/spicy/explain、显式标记优先、非法值、接线守卫） |
| X 推文 ego 失败被当成功 | `src/x-tweet-ego.js` 的 close 回调按退出码判定 `ok`，非零退出带 `ego 异常退出（code=…）` 与 stderr 摘要；导出 `runEgo` 便于单测。 | `scripts/test-ego-exit.mjs` |
| 参考图索引重建后中文检索静默失效 | 新增 `tools/refs_index_util.py:search_text()`：优先用已生成的 `srch`，缺失时从条目的字符串/列表字段现算小写检索串；`tools/refs.py` 的 `-q`、`tags`、`pose-lock` 三处全部改用它；`tools/wardrobe_index.py` 重建索引时主动写 `srch`。 | `tools/test_refs_index_util.py`（需有 Python 解释器执行） |
| `test-all` 无分层、可能打真实环境 | `scripts/test-all.mjs` 改为三层：默认 `offline`（并强制子进程 `QQ_BRIDGE_TEST_LIVE=0`）、`--online` 加外网只读、`--live` 同时要求 `QQ_BRIDGE_TEST_LIVE=1` 否则退出 2；`LIVE_TESTS` 登记 `test-console.mjs`、`test-video-frames.mjs`、`test-dsh-session-retire.mjs`，`ONLINE_TESTS` 登记 `test-ego-structured*.mjs`、`test-mcp-web-search.mjs`；`--list` 输出层级标签与跳过数。 | `node scripts/test-all.mjs --list [--online] [--live]`、无同意时 `--live` 退出码 2 |
| Node 引擎线低于测试实际要求 | `package.json` 与 `package-lock.json` 根 `engines.node` 从 `>=22.13.0` 提到 `>=22.15.0`（`module.registerHooks` 需要）。 | JSON 解析检查 |
| 7799 运维动作接口本机无鉴权 | `scripts/console-ui.mjs` 的 `POST /api/action` 在 `/healthz`、读接口保持免令牌的前提下，要求 `x-console-token` 与 `config.consoleToken` / `state/console-token` 定时安全比较相等；未配置令牌返回 503，缺失/错误返回 401；`scripts/console-7799/poll.js` 的 `actionRequest()` 支持令牌请求、401 时提示输入并写入 `localStorage.consoleToken` 后重试一次。 | `scripts/test-console-7799-auth.mjs`（临时端口，无令牌/错令牌/坏 Origin 均被拒，不触发真实动作） |
| 旧机器用户目录硬编码 | `bridge.js` QA Python 候选、`singing.js`/`voice-clone.js` 的 `TORCH_HOME` 默认值、`web-read.js` 的 Chrome 候选路径改用 `os.homedir()`。 | `node --check` 与关键字残留检查（`src` 仅注释里保留历史说明） |
| AGENTS 过重且数字过期 | 原 101,439 字节 / 474 行完整归档到 `docs/AGENTS-archive-2026-12-19.md`；根 `AGENTS.md` 收紧到现行规则（约 12KB / 84 行），更新 `bridge.js` 约 616KB、Node 22.15、测试分层、7799 令牌与语音档位口径。 | 文档核对 |

## 未在本轮落代码的架构性债

- 同类小工具仍有多份实现（`runEgo`/`runFfmpeg`/`httpJson`/`stripTags`/`resolveFfmpeg` 等），去重需要单独重构并逐调用点回归，风险与本次缺陷修复不同，留待后续专项。
- 真实 GPU 唱转、真实 QQ 送达回执、24 小时实机观察与 DSH 断连根因验证依赖正式运行环境与时间，本轮未做线上操作。
- `qq-mode-console` 的设置页 UI 补齐、唱歌排队任务持久化属于功能增量，未在本次审计补齐中改设计；需要单独立项。

## 本轮实际运行的检查

- `node scripts/test-voice-profiles.mjs`、`node scripts/test-ego-exit.mjs`、`node scripts/test-console-7799-auth.mjs` 通过。
- `npm test`（12 条关键回归套件）退出码 0；另单独跑过 `test-voice-chain`、`test-voice-plan`、`test-voice`、`test-code-scanning-boundaries`、`test-console-static`、`test-console-routes`、`test-refactor-regressions`、`test-audit-regressions`、`test-functional-audit`、`test-console-operations`，均退出码 0。
- `node scripts/test-all.mjs --list`（默认 offline 137 个、`--online` 140 个、带同意 `--live` 143 个）、无同意 `--live` 退出码 2。
- `node --check` 覆盖：`src/bridge.js`、`src/voice-synthesis.js`、`src/x-tweet-ego.js`、`src/config-docs.js`、`src/singing.js`、`src/voice-clone.js`、`src/web-read.js`、`scripts/test-all.mjs`、`scripts/console-ui.mjs`、`scripts/console-7799/poll.js`、`scripts/test-console-7799-auth.mjs`。
- 用实际解释器 `C:\Users\28612\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\python\python.exe` 跑 `tools/test_refs_index_util.py` 通过；`python -m py_compile` 覆盖 `tools/refs.py`、`tools/wardrobe_index.py`、`tools/refs_index_util.py`、`tools/test_refs_index_util.py`；`refs.py --help` 入口可正常加载（`where python` 的 `python.cmd` 仍指向旧环境变量路径，属于本机 PATH 问题，不是本次代码问题）。
