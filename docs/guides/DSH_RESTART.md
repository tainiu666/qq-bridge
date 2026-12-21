# 7799 运维系统 V2

打开 http://127.0.0.1:7799/ 。实际写操作需与 3100 相同的控制台令牌。页面的“已受理”只表示执行进程持有操作锁，最终看操作进度与服务状态。

| 操作 | 执行与验收 |
| --- | --- |
| 启动全部 | 优先拉起 guard，QQ 和 SnowLuma 登录并行等待。检查桥接、账号端口、画图、守护和 DSH。 |
| 关闭全部 | 可取消进行中的启动，等待启动流程交出执行权后关闭项目服务，保留 QQ 和 DSH。 |
| 安全重启 | 保留运行中的 DSH，缺失时补拉。会短暂中断桥接。 |
| 完整重启 | 包含当前 Windows 会话的 DSH，会中断任务并可能丢失未保存工作，先确认空闲。 |
| 启动 DSH / 恢复守护 | 由运行中的 guard 接收启动请求，解除暂停、重置退避，等待进程和接口确认。 |
| 暂停守护 | 保留桌面进程，仅暂停 DSH 自动补拉。 |
| 重启 DSH | 等待守护暂停后仅关闭本会话 DSH，再恢复并检查新 PID 和接口。检测到任务或运行中的宿主任务状态未知时拒绝关闭。 |

## 并发与报告

7799 使用独立的 Node 执行进程，启动、关闭与重启计划任务也经相应脚本入口执行。每个项目根目录使用一条独占命名管道，进程退出自动释放。重启内部的停止与启动步骤由同一轮编排控制。启动中的关闭请求会写入本次操作专属的取消标记。重启保留 restart-all.lock，无法取锁时不再继续。

- state/ops-current.json 和 ops-history.jsonl 保存当前与历史操作。页面报告按 attempt 匹配，回执超时请先重新同步，避免重复操作。
- state/ops-start.json、ops-stop.log、restart-all.json 记录分阶段结果、关闭明细与重启验收。重启报告中的 PID 用于核对 DSH 是否被保留或更换。
- 7799 的运行日志提供操作记录、DSH 守护、启动、关闭、重启和桥接日志。/healthz 只反映 7799 本身，服务健康见 /api/state。

## DSH 守护

- 运行于本机交互桌面。通过 Explorer 激活 shell:AppsFolder\com.deepseek.dsh，避免继承 ChatGPT 包身份。可运行 Get-StartApps -Name 'DeepSeek Harness' 核对注册信息。
- 默认约每 10 秒核对桌面主进程和桥接就绪状态。退出码 0 且此前已就绪视为手动关闭，暂停补拉。强制结束可能被视为崩溃。暂停状态写入 state/dsh-supervisor.json，显式启动全部或重启会恢复。
- 异常退出首次补拉后按 15、30、60 秒退避，三次重试后冷却 10 分钟再次尝试。连续就绪 60 秒后重置次数。残留辅助进程单独提示，避免重复启动。
- 进程存在但接口不可用时，在 30、60、120、180 秒分级记录诊断，持续复探，不自动强杀。长时间未恢复请检查桌面登录、残留进程与 state/guard.log。
- 界面端口来自桥接当前实际连接。任务数来自 DSH 返回的会话列表，未知不能视为空闲。dsh.autoStart=false 可禁用本机补拉。远程或关闭自动发现时默认不拉起本机宿主。部署验收针对本机桌面。

离线回归可执行 node --test scripts/test-ops*.mjs scripts/test-console-7799-*.mjs scripts/test-dsh-supervisor.mjs scripts/test-desktop-v2.mjs scripts/test-start*.mjs scripts/test-restart-*.mjs scripts/test-guard-*.mjs scripts/test-stop-targets.mjs 。不要使用真实令牌对动作接口做自动化测试。
