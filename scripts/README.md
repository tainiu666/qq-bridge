# `scripts/` 目录索引

这个目录同时承载运行入口、运维工具、一次性探针和大量离线回归测试。按用途分类如下（只列代表，不是全量清单）。机器可跑的引用检查：

```powershell
node scripts/check-refs.mjs        # package.json scripts / 文档链接 / 文档路径引用
node scripts/audit-scripts.mjs     # 语法、重复、孤儿与 npm 悬挂指向
```

| 类别 | 典型脚本 | 说明 |
| --- | --- | --- |
| 启动 / 启停 | `start-all.mjs`、`restart-all.mjs`、`ops-control.mjs`、`dsh-supervisor.mjs`、`open-full-console.ps1`、`*.vbs`、`stop-targets.ps1` | 运行时运维，谨慎改动；`.vbs` 供任务计划/隐藏窗口启动器使用 |
| 构建 | `build-console.mjs`、`build-agent-preset-patches.mjs`、`build-chat-core.mjs` | 生成物由 `--check` 或 CI 校验 |
| 安装 / 校验 | `setup-dsh.mjs`、`repair-dsh-patch.mjs`、`verify-dsh-021-adaptation.mjs`、`verify-persona-config.mjs`、`freeze-snowluma.mjs` | 环境安装与一致性校验 |
| 控制台 | `console-ui.mjs`、`console-ui-fixture.mjs`、`console-7799/` | 3100/7799 控制台与离线预览 |
| 媒体 / 画图 / 语音 | `sing-review.py`、`voice-*.py`、`tune-voices.mjs`、`reference-*.mjs`、`draw` 相关 | 被 `src/` 或 `tools/` 直接调用 |
| 性能基准 | `bench-seven.mjs`、`bench-native.mjs`、`bench-native-media.mjs`、`bench-chat-core.mjs` | 离线采样，说明见 `docs/performance-eight-batches.md` |
| 探针 / 诊断 | `probe-*.mjs`、`check-onebot-status.mjs`、`diagnose-acl.mjs`、`privacy-scan.mjs` | 手工排查；探针不会自动在 CI 跑 |
| 测试 | `test-*.mjs`、`test-audit-*.mjs`、`run-upgrade-tests.mjs`、`fixtures/` | 由 `test-all.mjs` / `test:audit` 分层执行，不要随意删 |
| 归档 | `legacy/` | 脱离 CI 与现行文档的历史一次性工具，见 `legacy/README.md` |

约定：

- 新增测试默认 `test-*.mjs`，确保 `scripts/test-all.mjs` 能自动发现；涉及外网或真实服务时必须登记到 `ONLINE_TESTS` / `LIVE_TESTS`。
- 一次性补丁/探针不要混入长期维护脚本；不再被引用的移入 `scripts/legacy/`。
- 不写死本机用户目录；外部工具路径走环境变量或配置。
