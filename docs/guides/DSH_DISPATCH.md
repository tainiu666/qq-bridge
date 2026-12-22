# Codex 与 DeepSeek Harness 派工

`scripts/dsh-dispatch.mjs` 把任务送进本机 Harness 的 **qq-bridge · Codex 派工** 工作区。每单用 **OPS (PTC)**（`ops-ptc`）新建会话，保留派工指令、工具调用和测试结果。Codex 在独立会话监看、接收补充并验收补丁。缺少 Ops 预设时任务留待恢复。

## 派发和跟进

```powershell
node scripts/dsh-dispatch.mjs start --title '情绪清理回归' `
  --task '检查清理脚本并执行离线回归' `
  --file src/emotion.js --file src/attitude.js `
  --file scripts/emotion-prune.mjs --file scripts/test-emotion-prune.mjs

# 用 start 输出的 jobId 替换尖括号中的内容
node scripts/dsh-dispatch.mjs watch <任务ID>
node scripts/dsh-dispatch.mjs status <任务ID>
```

`--file` 可重复，每项是仓库内的相对路径。需要创建的新文件也列在这里。只读验收依赖用 `--support` 冻结，需要并行约定时加 `--subagents`，细则见下文。共享工作区内每单有自己的子目录，里面复制该单列出的文件。本地状态和配置保存在原处。默认走已确认的 `magpie / opencode-go/deepseek-v4.1-flash`。另选线路时，通过 `--provider` 和 `--model` 指定 Harness 会话当前使用的线路。

`watch` 只读取派工会话，显示执行进度、待审批项、排队补充和结果。派发或补充时加 `--watch` 可接着监看。退出监看后 DSH 继续执行。用同一个 ID 可以重新查看，也可用 `--after-seq` 从上次游标接续。

## 自动路由与任务模板

需要让路由层决定由主会话处理还是派到 DSH 时，先写一个任务规格。规格只描述目标和范围，不直接修改工作区。

```json
{
  "title": "修复批处理重试",
  "goal": "修复重试逻辑并补离线回归",
  "files": ["src/retry.mjs", "scripts/test-retry.mjs"],
  "support": ["src/store.mjs", "package.json"],
  "tests": ["scripts/test-retry.mjs"],
  "acceptance": ["测试通过", "只修改 files 中的文件"],
  "parallel": true
}
```

运行 `node scripts/dsh-auto-route.mjs --spec task.json` 可先查看计划。简单的单文件、紧密串行任务会返回 `direct`。明确要求分发、多文件、并行、长时间运行或高风险任务会生成 DSH 的 `start` 参数。确认要实际派发时再加 `--execute`。路由器不会使用 Codex 内部 GPT 子代理。

自动生成的 DSH 任务仍按本指南的验收链执行。主会话必须核对已完成回合、快照摘要、允许修改文件、只读依赖、测试清单和摘要对应关系，全部通过后才允许 `apply`。

## 补充、暂停和断线恢复

大量并行会话导致已知本机端点响应慢时，可为派工进程设置 `QQB_DISPATCH_TIMEOUT_MS=60000`。有效范围为 9000 到 120000 的整数毫秒，仅延长该进程对指定端点的探测和单次 RPC 等待。未设置或超出范围时沿用默认值。超时后用原任务 ID 执行 `recover`，避免重复创建任务。

```powershell
node scripts/dsh-dispatch.mjs followup <任务ID> --task '补一条旧数据回归' --watch
node scripts/dsh-dispatch.mjs steer <任务ID> --task '优先核对阻塞回归并继续当前任务' --watch
node scripts/dsh-dispatch.mjs pause <任务ID>
node scripts/dsh-dispatch.mjs resume <任务ID> --task '继续检查旧数据'
node scripts/dsh-dispatch.mjs recover <任务ID>
```

同一共享工作区的新会话按顺序建单，已接单的任务和已有会话的补充消息仍可并发。建单耗时超过 1 秒时，下一单会额外等待本次耗时的一半，最多 3 秒。排队超过 120 秒时用已输出的任务 ID 执行 recover，不要重复 start。dispatched 事件的 timingsMs 包含排队时间 waitMs 和各 RPC 的累计毫秒数，可用于区分模型目录、创建会话与提交提示的耗时。

`followup` 把补充要求排在该派工会话的下一轮，当前回合继续执行。多条 `--task` 合并成一条排队消息、一次 RPC。`steer` 直接向该派工的原会话发送 Harness `mode: steer`，用于优先催促当前回合，回执丢失后会用同一请求 ID 和模式重投。`steer` 需要已建立且未暂停的会话，不能带 `--defer`，也不能绕过本地待合并草稿。只有显式调用 `pause` 才会暂停本单，它会暂存脚本发出的待办；暂停期间可用 `--defer` 暂存草稿，`resume` 时一次合并发出。`resume` 在原会话继续。

监看遇到本机端口变化会重新发现已登录的 Harness，并按原会话 ID 接回。如果中断发生在建会话或等待接单回执时，`recover` 会沿用已保存的会话 ID 和请求 ID。Harness 按请求 ID 去重。`--base` 可提供一个本机端口作为探测起点。

每单的临时探针、日志、缓存和测试产物放在 `.dispatch-tmp/`，DSH 在每轮结束前清理自行生成的文件。审阅与合入完成时也会清理本单的临时目录。失败或暂停的任务停稳后，可用 `node scripts/dsh-dispatch.mjs cleanup <任务ID>` 清理。源码、补丁和验收记录继续保留。需要部署时，由 Codex 确认相关会话和服务空闲后另行发布。

## 检查并合入补丁

```powershell
node scripts/dsh-dispatch.mjs review <任务ID>
node scripts/dsh-dispatch.mjs verify <任务ID> --digest <review返回的摘要> `
  --test scripts/test-emotion-prune.mjs
node scripts/dsh-dispatch.mjs apply <任务ID> --digest <同一摘要>
```

`review` 给出变更文件、补丁路径和内容摘要。先审查补丁，再选择离线用例。`verify` 在独立副本上测试这一版文件，生成与摘要和 DSH 回合绑定的验收记录。`apply` 只接受这版测试通过的内容，并检查主工作区的对应文件是否还与派工时一致。并行修改同一文件时需要人工审查合并。测试或比较时只采用派工清单里的文件。

模型线路校验优先读取 `session/modelCatalog`。旧版 Harness 若明确返回该接口不存在（HTTP 404），派工会回退读取 `settings/describe` 中的 `agent-default-model`；设置缺失或线路不匹配时仍拒绝提交。超时、鉴权失败等其他 RPC 错误继续报错，不会被当成接口缺失。

任务记录、原始文件副本和审查补丁保存在 `state/dsh-dispatch/<任务ID>/`。任务子目录和会话 ID 可以从同目录的 `job.json` 查到，共享工作区绑定保存在 `state/dsh-dispatch/workspace.json`。旧派工会话继续使用原来的工作区绑定。

## 批量补充与草稿

多条 `--task` 合成一个排队回合，等当前回合结束后执行。`--defer` 将补充保存在本单的 `job.json`。下一次普通 `followup` 会把待发送草稿和本次新要求合并，草稿在前。以下命令中的 `$jobId` 来自 `start` 输出的 `jobId`。

```powershell
# 将已知的补充合成一条排队消息
node scripts/dsh-dispatch.mjs followup $jobId --task '补一条旧数据回归' --task '再补边界值' --watch

# 陆续记录补充，收齐后再发送
node scripts/dsh-dispatch.mjs followup $jobId --defer --task '补测首次启动'
node scripts/dsh-dispatch.mjs followup $jobId --defer --task '核对断线恢复'

node scripts/dsh-dispatch.mjs followup $jobId --watch
```

草稿转成正式消息和清空草稿在同一次 `save` 落盘。`--defer` 完全离线，不能和 `--watch` 同用。断线后 `recover` 沿用已保存的 `requestId` 重投，不会把草稿自行发出，也不会丢草稿。`resume` 先恢复暂停时扣留的更早队列项，再合并本地草稿，最后接新的要求。`status` 和 `watch` 报 `queued`（会话队列里还没消费的总条数，包含脚本已派发的补充）、`ownQueued`（其中由本脚本派发的条数）和 `drafts`（待合并数量）；`pendingUserInputs` 仍然只列 DSH/原生补充。原有游标、`pause`/`resume` 和旧 `job.json` 继续可用。尚有草稿时 `review`、`verify`、`apply` 会拒绝执行并给出合并命令，避免验收漏掉补充。

## 只读验收依赖（--support）

`--support` 可重复，每项是仓库内相对文件路径。派工时固定依赖字节，原件留在 `state/dsh-dispatch/<任务ID>/support-original/`。DSH 作业拿到这份原件的副本，`verify` 根据审阅摘要中的哈希校对原件并用它运行测试。`review` 会标记作业中被改过的依赖副本。

`--file` 列出可修改和合入的交付文件，`--support` 列出只读依赖。同一路径只能放在一份清单里。依赖必须是工作区内的普通文件，并通过派工的路径校验。`--test` 可指定任一清单中的测试文件。示例使用主仓库已安装的 Node.js 依赖。

```powershell
# 交付文件 + 冻结依赖 + 并行约定
node scripts/dsh-dispatch.mjs start --title '批量草稿与冻结依赖' `
  --task '实现批量草稿' --task '补离线测试' `
  --file scripts/dsh-dispatch.mjs --file src/dsh-dispatch-files.mjs `
  --file src/dsh-dispatch.mjs --file scripts/test-dsh-dispatch.mjs `
  --support package.json --support src/dsh-client.js --support src/dsh-endpoint.js `
  --subagents --watch

# 将 review 输出的 digest 赋给 $digest
node scripts/dsh-dispatch.mjs review $jobId
node scripts/dsh-dispatch.mjs verify $jobId --digest $digest --test scripts/test-dsh-dispatch.mjs
node scripts/dsh-dispatch.mjs apply $jobId --digest $digest
```

## 并行与串行

每单有独立子目录。启用 `--subagents` 后，派工提示会约定按互不重叠的文件范围或只读检查委派子代理。同一文件由一个执行者修改，主会话整合结果并统一验收。

