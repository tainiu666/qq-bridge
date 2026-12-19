// QQ 桥接安全硬边界：只允许 QQ MCP 工具与少量无害模型侧工具。
//
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
// 本文件是 qq-agent-presets bundle 里的**唯一权威实现**，由 qq-chat / qq-chat-v2 两个
// agent preset 的 qq-tool-restrict 行共同引用（dsh/agent-presets/<preset>/qq-tool-restrict.mjs
// 只是个 re-export 壳，避免出现两份会漂移的实现）。
//
// 为什么引用方式是「包名/子路径」而不是 `./qq-tool-restrict.mjs`（DSH 0.1.7 的机制变化）：
//   0.1.5 的 preset 是 ~/.dsh/.agent-presets/<preset>/ 目录，相对名按 preset 目录解析；
//   0.1.7 的 preset 变成一条 loader 行，子行 name 按**声明它的 loader 上下文**
//   （= profile 目录 file:///…/.dsh/profiles/<profile>/）解析，因此 `./x.mjs` 会去找
//   profile 根目录下的文件（不存在）。bundle patch 文件只对 insert 行自己的 name 做
//   「相对 patch 文件锚定」（dsh-app-boot 的 anchorInsertedPluginNames），不会走进
//   preset 行的 config.plugins —— 所以守卫只能用**从 profile 目录可解析的裸说明符**。
//   该包以 link: 依赖注册在 profile package.json，node_modules junction 由
//   scripts/setup-dsh.mjs（或 dsh-super-injector 的 dev_heal_links）维护：
//   不写死任何绝对路径，仓库搬家后重建链接即可。
// 作用：
//  1) 用 tools.restrict 把本地执行/文件类工具与开发工具从**工具清单**里隐藏（注册期）；
//  2) 用 tools.guard 白名单兜底：任何不在允许范围内的工具，执行时一律拒绝。
//
// ⚠️ 第 1 条是铁律 L7 的落点，不是"附注"：仿真会话的 preset 永不包含本地工具。
//    `tools.guard` 只能拒绝**执行**，工具名仍会出现在模型的 schema 里——
//    那既不满足"仿真会话不得拥有本地执行能力"的注册期要求，也会诱导模型去调它。
//    所以本地工具必须同时出现在下面的 restrict 名单里。
import { sessionBindingDenial } from './qq-self-key.mjs'

export const name = 'qq-tool-restrict'

export const inject = ['tools']

/**
 * 完全体开关（2026-11-04 主人亲自要求：「让 QQ 桥接会话成为完全体，能使用所有功能，
 * 不要没有权限调用这那接口；让我可以远程使用电脑」）。
 *
 * true  ⇒ 不做 restrict（本地执行/文件/进程/派生 agent 的工具全部留在 schema 里），
 *         guard 只保留「QQ 会话绑定」这一条（防止模型拿别的会话 key 串会话），
 *         其余工具一律放行。
 * false ⇒ 恢复原来的 QQ 安全边界（隐藏本地工具 + 执行期白名单）。
 *
 * 默认 true（主人已明确授权）。想收回就设环境变量 QQB_FULL_POWER=0 再重启桥接/DSH。
 */
// 2026-11-04 主人定调：「不需要全量，变成精干版，要简洁不要乱加东西。我也只是想要让
// 小肥鱼能自己看见自己的状态、可以自己处理」。于是默认走 minimal：
// 只保留本机执行/文件/任务与 QQ 桥接 MCP，其余（ssh/任务板/团队/浏览器/acp/purge/画布/
// 桌面破甲那一挂）从 schema 里摘掉。想临时放开：QQB_TOOL_MODE=full。
const MODE = (() => {
  const raw = String(process.env.QQB_TOOL_MODE ?? 'minimal').trim().toLowerCase()
  return raw === 'full' ? 'full' : 'minimal'
})()

// 2026-12-12 加载标记（lean7）：lean 系列靠「换文件名」绕开 DSH 的 ESM URL 缓存，
// 所以「新文件到底有没有被加载」必须可观测。看到这一行 = lean7 真的在跑；
// 只有「精干版：known=…」而没有这一行 = 会话仍在用 lean6 的旧模块。
// 换名原因：给群聊加云端出图后，DSH 进程仍缓存 lean6 的旧 URL——改文件不生效，
// 实调 generate_image 依旧报「不在 QQ 精干版名单内」（2026-12-12 实测）。
console.error(`[qq-tool-restrict] lean7 已加载（mode=${MODE}）`)

/** 精干版保留的本机工具：看状态、读日志、改配置、跑命令、管进程。 */
const KEEP_LOCAL = new Set([
  // 2026-12-07：win_bash 摘除 —— 宿主没有这个工具（只有 pwsh/bash），白名单留着它纯噪声。
  'pwsh', 'bash',
  'read', 'write', 'edit', 'glob', 'grep', 'read_image',
  'job_list', 'job_output', 'job_kill',
  // 【2026-12-12 恢复放行·主人要求】dsh-image-gen 的三个出图工具（generate_image /
  // generate_images / edit_image）重新进白名单：profile 的 image-gen 行已配好 openai-compat
  // 云端通道（gpt-image-2.6），本地 ComfyUI 没开、超时或显存不够时靠它们兜底。
  // 默认路线仍是 mcp__comfy__ 的 comfy_draw（本机、带质量闸）；云端只在本地画不出来时才用。
  // ── 2026-11-27 主人要求「别卡这么死」：放行派生 / 技能 / 交付类模型侧工具 ──────────
  // 放行标准：不装插件、不改宿主配置、不读别的会话、不无人值守自我调度、不碰终端与 cordis。
  // 仍**不放**：terminal_*（等价交互 shell，pwsh 已够）、plugin_manager / plugin_market（装插件
  // = 任意代码）、cordis_*（读宿主运行期）、session_search / session_event_*（能读别的会话正文）、
  // schedule_*（无人值守调度）、create_worktree、load_workspace_dependencies、dsh_snapshot /
  // dsh_rollback、dev_*、team_task_*，以及 mnemon_runtime_memory / mnemon_recall / mnemon_related。
  // 那三个 mnemon 有实测记录（2026-11-11）：每调一次卡 84~166 秒且写不进去 —— 是功能不通，
  // 不是权限问题；她的记忆走 qq_memory_append 才是毫秒级，放开只会让她每次白等两分钟。
  // 【2026-11-27 复核】这里原先放行 subagent / skill / present / goal 等 15 个名字，
  // 但对应插件并没有挂进群聊预设（挂 tool-subagent 时缺 $.provider，直接让 preset 装配失败）。
  // 结果就是「白名单放了、工具根本不存在」：看着像放开，工具面一个字没变，还误导过一次排查。
  // 兼容 0.2.1 全局层的 working_directory。0.3.0-rc.2 的桌面包已改用上下文提供目录。
  'working_directory',
])

/**
 * 精干版保留的 MCP 面：QQ 桥接本体 + 宿主探活 + 安全联网 + 本地素材库（姿势/换装参考图）。
 *
 * 2026-11-10 补 mcp__snowluma-host__：它提供 snowluma_status（OneBot 网关探活）。
 * 缺了这一条时 guard 放行、schema 里却没有这个工具，群里实测拿到的是
 * `unknown tool "mcp__snowluma-host__snowluma_status"`（state/tool-calls.jsonl 2026-11-09T08:43）。
 */
const KEEP_PREFIXES = ['mcp__snowluma__', 'mcp__snowluma-host__', 'mcp__web-search-safe__', 'mcp__refs__',
  // 2026-11-27 主人要求：QQ 大肥鱼也要能用 ops_* 这一套（带路径策略与审计的文件/命令工具）。
  // 它们由 profile 全局层的 dsh-ops 行提供；这里只负责执行期放行 —— 注册期不摘是因为
  // ops_* 从不进 KNOWN_DANGEROUS_GLOBAL_TOOLS。缺了这一条，工具在 schema 里可见、一调就报
  // 「不在 QQ 精干版名单内」，正是之前「什么都调不了」的观感来源。
  'ops_',
  // 2026-11-15：画图从「挑预设 workflow」换成「自己拼节点图」。
  // mcp__comfy__ 提供 comfy_catalog / comfy_nodes / comfy_draw / comfy_graph，
  // 少这一条她手里就只剩 dsh-image-gen 那几个预设档，等于把笔还锁着。
  'mcp__comfy__']

/**
 * 注册期保留判定（restrict 的 deny 补集）。
 *
 * 2026-11-10 修（两套标准打架）：这里原先只认 KEEP_LOCAL + KEEP_PREFIXES，而执行期
 * guard 另外还认 SAFE_EXACT。结果是「guard 允许调、schema 里却根本没有」：
 *   · mnemon_*（记记忆）、search_meme_wiki（梗百科）、platform_search / research（查梗查源）
 *     这类 SAFE_EXACT 工具，只要出现在全局层就会被 restrict 摘掉，群里表现为「没这个工具」。
 * 现在注册期保留集合包含执行期白名单：isKept ⊆ guard 允许。
 */
function isKept(name) {
  if (KEEP_LOCAL.has(name)) return true
  if (SAFE_EXACT.has(name)) return true
  return KEEP_PREFIXES.some((prefix) => name.startsWith(prefix))
}

/**
 * 从 restrict 的报错里读出当前 agent 可见的工具名全集。
 * restrict({deny:[不存在]}) 会在写入限制之前抛错，因此这个探测没有副作用。
 */
function probeKnownNames(ctx) {
  try {
    ctx.tools.restrict({ deny: ['__qq_probe_absent__'] })
  } catch (error) {
    const matched = /known global tools: (.*)$/s.exec(String(error?.message ?? ''))
    if (matched) {
      const names = matched[1]
        .split(',')
        .map((item) => item.trim())
        // 2026-11-04 审计修复：没有工具时 DSH 会回 "(none)"，旧代码把它当工具名，
        // deny=['(none)'] 必然抛错 → 一条都没摘（精干版静默降级成完全体）。
        .filter((item) => item && item !== '(none)' && /^[A-Za-z0-9_.:-]+$/.test(item))
      if (names.length > 0) return new Set(names)
    }
  }
  return null
}

/**
 * 本地执行 / 文件访问 / 进程控制类工具：仿真会话**不得**拥有。
 *
 * 名字**逐个核对过** DSH 0.1.7-rc.2 实际注册的工具名（来源包见每条注释），
 * 不是凭印象列举。教训：本名单初版把 `pwsh_persistent`/`bash_persistent`/
 * `cordis`/`goal_write`/`goal_read` 当成工具名，这五个**根本不存在**——
 * 而 `tools.restrict()` 对未知名字会抛错、被下面的 try/catch 逐个吞掉，
 * 于是坏名字**静默失效**。`test-preset-local-tools.mjs` 现在会把本数组与
 * DSH 真实工具名集合求差，专门防这类拼写假名。
 *
 * 2026-09-27 针对 0.1.7-rc.2 重新对账（不是逐个打补丁）：`dsh-tool-cordis` 仍在，
 * 但 `cordis_define`/`cordis_undefine`/`cordis_run`/`cordis_stop` 四个名字**已被删除**，
 * 现在只注册 `cordis_inspect_list`/`cordis_inspect_query`——旧名字留在名单里
 * 只会换来四条静默失效的 restrict（正是本名单最怕的失败模式），
 * 而新名字能读宿主运行期状态，属于必须隐藏的那一类，所以是**替换**不是删除。
 * 同一轮对账还补上了 0.1.7 新增的两个能力：
 *   - `load_workspace_dependencies`（自带 Python/Node/pnpm 的绝对路径 ⇒ 等于递上执行能力）
 *   - `list_subagent_models`（派生 agent 家族，暴露宿主模型路由配置）
 *
 * 来源包（0.1.7-rc.2）：
 *   dsh-tool-pwsh / -pwsh-persistent   → pwsh（persistent 变体注册的就是 "pwsh"）
 *   dsh-tool-bash / -bash-persistent   → bash（同上）
 *   dsh-tool-fs                        → read / read_image / write / edit
 *   dsh-tool-fs-search                 → glob / grep
 *   dsh-tool-str-replace-editor        → str_replace_editor
 *   dsh-tool-workspace-dependencies    → load_workspace_dependencies
 *                                        （返回内置 Python/Node/pnpm 的绝对路径）
 *   dsh-tool-subagent                  → subagent / subagent_fork / list_subagent_models
 *   dsh-tool-subagent-control          → send_message / interrupt_agent / list_agents
 *   dsh-tool-workflow / -ralph         → workflow / ralph
 *   dsh-tool-jobs                      → job_list / job_output / job_kill
 *   dsh-tool-todo / -skill / -present  → todo_write / skill / present
 *   dsh-tool-goal                      → get_goal / create_goal / update_goal
 *   dsh-tool-cordis                    → cordis_inspect_list / cordis_inspect_query
 *                                        （读宿主运行期状态；0.1.7 已无装载类工具名）
 *   dsh-plugin-guard（web profile bundle）→ dsh_snapshot / dsh_rollback / incident_resolved
 *                                        （读写 package.json/lockfile/patch 并 **spawn pnpm**）
 *   dsh-mode-boost（已装插件，当前未进 bundles）→ dev_mode_set / _status / _subagent
 *                                        （dev_mode_subagent 会派生 agent）
 *
 * ⚠️ 硬证据：2026-08-29 的一次 **qq-chat-v2 仿真会话**记录下来的工具清单里，
 * 除了 MCP 工具就只有 `ask_user_question`、`todo_write`、`dev_mode_*`、
 * `dsh_rollback`、`dsh_snapshot`、`incident_resolved`。也就是说
 * **`dsh_snapshot`/`dsh_rollback` 真的进过仿真会话的 schema**——本名单初版漏了它们。
 *
 * 2026-09-29 针对 DSH 0.2.0-rc.2 重新对账（同样不是逐个打补丁，而是拿安装包重扫）。
 * 对账工具：`node scripts/scan-dsh-tool-names.mjs`（可重复运行；它从已安装的
 * `@deepseek-ai/dsh-*` 里抽真实工具名，与本名单求双向差）。
 * 该轮结论：**旧名字全部还在**（0 个假名，0.1.7 那次替换后没有再次改名），
 * 但 0.2.0 的包里多出 13 个「危险语义」名字是名单没覆盖的，逐条判定如下：
 *
 *   ① 真的会进仿真会话、必须隐藏的（它们在**全局层**，所有 preset 都继承）：
 *      · `list_mcp_resources` / `list_mcp_resource_templates` / `read_mcp_resource`
 *        —— `dsh-base` 的 `mcp-resources` 行**默认启用**（cordis.patch.yml 里没有
 *        disabled），所以每个 QQ 会话都会继承这三个工具。`read_mcp_resource` 的
 *        `server` 参数可以指向**任意已配置的 MCP server**：用户一旦挂了
 *        filesystem 之类的能力型 MCP，QQ 群就通过它拿到了文件读取权。
 *        这正是 L7 要挡的那类越权路径，因此必须从 schema 里隐藏。
 *   ② 会派生 agent / 执行外部代码（当前只在 DSH 自带 preset 里挂载，QQ preset 不挂；
 *      列进来是**回归网**：别的 composition 一旦把它们推进全局层就被挡住）：
 *      · `subagent_codex` / `subagent_claude_code`（Codex / Claude Code 子智能体）
 *      · `spawn_teammate` / `team_task_create|get|list|update`（实验性 Team 模式）
 *   ③ 等于把插件装载权交出去 ⇒ 任意代码执行：
 *      · `plugin_manager`（安装/卸载/启停插件，内部会 spawn pnpm）
 *   ④ 无人值守的自我调度（`dsh-schedule`，0.2.0 起是可选 bundle）：
 *      · `schedule_create` / `schedule_list` / `schedule_update` / `schedule_delete`
 *
 * 2026-10-22 针对 DSH 0.2.1-rc.2 重新对账（`node scripts/scan-dsh-tool-names.mjs`）。
 * DSH 这轮把不少能力从「实验组合包」转正，工具面因此变了三处：
 *   ① **新增一个真的会进仿真会话的全局工具**：`dsh-base` 现在默认挂
 *      `working-directory` + `tool-working-directory` 两行，于是 `working_directory`
 *      和 `list_mcp_resources` 一样属于**全局层继承**——QQ 会话一定拿得到，
 *      必须从 schema 隐藏（`state/tool-restrict.log` 的 known global tools 实测可见）。
 *   ② 新增终端能力 `dsh-tool-terminal`（`terminal_open|send|read|signal|close|list`）：
 *      终端 = 直接 shell，是本名单第一优先级要挡的东西；当前 composition 没启用，
 *      列进来是**回归网**（一旦被插件市场/组合包装上就自动挡）。
 *   ③ 新增会话历史检索 `dsh-tool-session-query`
 *      （`session_search|trace`、`session_event_read|search|trace`）：
 *      能跨会话读事件正文 ⇒ 等于把别的聊天记录递给 QQ 群，列进来。
 *   另有两个「装载权」入口同轮补上：`plugin_market`（插件市场，等价 plugin_manager）
 *   与 `create_worktree`（写盘 + 起 git 进程）、`wait_agent`（team 家族同族）。
 *
 * ⚠️ 0.2.1 把 Codex / Claude Code 从内置 preset 改成**按需安装的可选插件**，
 *    因此 `subagent_codex` / `subagent_claude_code` 在默认安装里**不存在**——
 *    restrict 对它们必然抛错。但用户一旦装上那两个组合包，名字就会回到全局层，
 *    所以仍然保留为**可选项名单**（{@link OPTIONAL_BUNDLE_TOOL_NAMES}）而不是删掉；
 *    扫描器/测试把这一组排除在「拼错假名」判定之外，其余名字照旧逐个对账。
 */
const LOCAL_EXECUTION_TOOLS = [
  // shell / 进程
  'pwsh', 'bash',
  // 2026-10-28 审计补漏：win_bash 是 Windows 上的 bash（MSYS2/git-bash 封装），
  // 和 bash 一样能把任意命令递到本机。之前漏登记 ⇒ 它照样进 schema、模型调了才在
  // 调用期被拒（实测 2026-10-27T13:20:25Z、2026-10-28T04:48:49Z 两次白跑）。
  'win_bash',
  // 文件读写
  'read', 'read_image', 'write', 'edit', 'str_replace_editor',
  // 文件检索
  'glob', 'grep',
  // 自带运行时（Python/Node/pnpm 的绝对路径）⇒ 等于把"跑代码"递给模型
  'load_workspace_dependencies',
  // 派生 agent 与编排（都能间接拿到 shell）
  'subagent', 'subagent_fork', 'list_subagent_models',
  'send_message', 'interrupt_agent', 'list_agents',
  'workflow', 'ralph',
  // 出图插件（dsh-image-gen）的四个工具都不再进隐藏名单：三个生成工具和灵感库
  // 2026-12-12 起都在 SAFE_EXACT 放行（见该名单上方注释）。这里不再列 image-gen 的名字。
  // 旧版插件/cordis 运行期检查
  'cordis_inspect_list', 'cordis_inspect_query',
  // 本机文件 + 进程：plugin-guard 会改写配置并 spawn pnpm
  'dsh_snapshot', 'dsh_rollback', 'incident_resolved',
  // 会话/交付/任务面
  // 注意：`todo_write` 与 `ask_user_question` **故意不在**此名单——它们是下面
  // SAFE_EXACT 允许的无害模型侧工具，两边不能自相矛盾。
  'job_list', 'job_output', 'job_kill', 'skill', 'present',
  'get_goal', 'create_goal', 'update_goal',
  // 0.2.0 新增对账（见上方长注释的 4 类判定）：
  //   ① 全局层默认启用 ⇒ 真的会进仿真会话
  'list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource',
  //   ② 派生 agent / 执行外部代码
  'spawn_teammate', 'team_task_create', 'team_task_get', 'team_task_list', 'team_task_update',
  //   ③ 插件装载权（= 任意代码执行）
  'plugin_manager',
  //   ④ 无人值守的自我调度
  'schedule_create', 'schedule_list', 'schedule_update', 'schedule_delete',
  // 0.2.1 新增对账（2026-10-22，见上方长注释）：
  //   ① dsh-base 默认启用 ⇒ 全局层继承
  'working_directory',
  //   ② 终端（= shell）
  'terminal_open', 'terminal_send', 'terminal_read', 'terminal_signal', 'terminal_close', 'terminal_list',
  //   ③ 会话历史检索（能读别的会话的事件正文）
  'session_search', 'session_trace', 'session_event_read', 'session_event_search', 'session_event_trace',
  //   ④ 装载权 / 写盘起进程
  'plugin_market', 'create_worktree',
  //   ⑤ team 家族同族补齐
  'wait_agent',
  // 桌面版 0.3.0-rc.2 的登记名。工具全集不可读时，逐名隐藏与正常路径保持一致。
  // 详见 scripts/dsh-tool-names.mjs 中按来源包核对的清单。旧名称仍供旧版本使用。
  'apply_patch', 'cordis_inspect', 'list_host',
  'enter_worktree', 'exit_worktree', 'user_terminal_list', 'user_terminal_read',
  'schedule_view', 'schedule_edit', 'session_send_message',
  'timeline_tree', 'timeline_tasks', 'timeline_pull', 'timeline_read', 'timeline_reply',
  'document_render', 'document_convert', 'document_recalculate',
  'web_search', 'web_fetch',
  // 已装但当前未进 bundles 的插件（一旦加回就是新口子）
  'dev_mode_set', 'dev_mode_status', 'dev_mode_subagent',
]

/**
 * 0.2.1 起改为「按需安装」的可选能力包里才会注册的全局工具名。
 *
 * 它们默认**不存在**于安装树里（0.2.0 时写在 `dsh-web-app/presets/*.patch.yml`），
 * `tools.restrict()` 对它们必然抛错——守卫逐个 try/catch 正是为这种名字设计的。
 * 保留的收益：用户装上 Codex / Claude Code 组合包后，名字回到全局层时**立刻**被挡，
 * 不必等下一次对账。
 *
 * 扫描器与测试用这一组把「可选项」和「拼错的假名」区分开：只有不在本组、又扫不到的
 * 名字才判成假名。
 */
export const OPTIONAL_BUNDLE_TOOL_NAMES = Object.freeze([
  'subagent_codex',
  'subagent_claude_code',
])

const KNOWN_DANGEROUS_GLOBAL_TOOLS = [
  // 本地执行面（见上）
  ...LOCAL_EXECUTION_TOOLS,
  // 按需安装的可选能力包（0.2.1 起默认不存在；装上就要挡）
  ...OPTIONAL_BUNDLE_TOOL_NAMES,
  // dsh-super-injector / 开发注入器（0.1.7-rc.2 实测注册的全局工具）
  // 说明：这些名字是**运行时**才出现的（注入即注册、卸载即消失），所以只能尽力 restrict；
  // 真正的边界是下面的执行期白名单。
  'dev_build_plugin',
  'dev_clear_routes',
  'dev_fix_patch',
  'dev_heal_links',
  'dev_inject_plugin',
  'dev_injected_list',
  'dev_install_package',
  'dev_plugin_status',
  'dev_release_plugin',
  'dev_reload_package',
  'dev_scaffold_plugin',
  'dev_self_test',
  'dev_stage_add',
  'dev_stage_call',
  'dev_stage_demote',
  'dev_stage_list',
  'dev_stage_promote',
  'dev_uninject_plugin',
]

// 供 test-preset-local-tools.mjs 导入并与 DSH 真实工具名对账，避免两份名单漂移。
export const RESTRICTED_TOOL_NAMES = Object.freeze([...KNOWN_DANGEROUS_GLOBAL_TOOLS])

// 执行期白名单：不在这些范围内的工具一律拒绝。
// 前缀覆盖 DSH MCP client 暴露的命名空间工具。
const SAFE_PREFIXES = [
  'mcp__snowluma__',
  'mcp__snowluma-host__',
  'mcp__web-search-safe__',
  // 本地 ComfyUI 出图与配方工具。注册期由 KEEP_PREFIXES 保留，执行期也必须明确放行，
  // 否则会出现「工具看得见，调用却被 QQ 精干版名单拒绝」。
  'mcp__comfy__',
]

// 无害模型侧工具：ask_user_question 用于把问题转给管理员/用户，
// todo_write 仅维护任务列表。若后续 preset 不再挂载这些工具，保留无害。
//
// 【2026-12-12 恢复放行】generate_image / generate_images / edit_image：profile 的 image-gen
// 行已配 openai-compat 云端通道（gpt-image-2.6），本地 ComfyUI 没开/超时/显存不够时用它们
// 走云端兜底；默认路线仍是 mcp__comfy__ 的 comfy_draw（带本地质量闸）。
// find_inspiration 一并放行：它是只读内置灵感库，实测已进 schema，不放行就是「看得见、一调就拒」。
//
// 上下文管理工具（billion-context 注册）：compress / decompress / search_context /
// acp_status / acp_cache 只读写**本会话自己的**对话上下文与统计，不碰磁盘、不起进程、
// 不跨会话，属于无害模型侧工具。2026-10-26 实测 private:2861213709 的仿真会话调用
// compress 被本白名单拒绝（state/tool-calls.jsonl 那条 "工具 \"compress\" 不在 QQ 桥接
// 白名单内"），导致长会话无法压缩上下文、token 只能硬烧，故放行。
const SAFE_EXACT = new Set([
  'ask_user_question',
  'todo_write',
  'compress',
  'decompress',
  'search_context',
  'acp_status',
  'acp_cache',
  // 看原图：只读回本会话里已附带图片的原始像素，同样不跨会话。
  // 2026-10-26 19:20 实测 QQ 会话调它被拒（"acp_read_original_image" 不在白名单），
  // 于是模型看小图时无法放大确认细节，只能瞎猜。
  'acp_read_original_image',
  // 云端生图兜底（2026-12-12，见上方说明）：只用在本机 ComfyUI 画不出来的时候。
  // find_inspiration 一并放行：只读内置灵感库，已经进 schema，拒绝它就是「看得见、一调就拒」。
  'generate_image', 'generate_images', 'edit_image', 'find_inspiration',
  // 【2026-12-07 清空】platform_search / advanced_search / multi_search / video_search /
  // domain_search / research 这一族是 DSH 内置搜索插件注册的；那个插件在 QQ 预设里
  // 2026-11-26 就删了（联网统一走 mcp__web-search-safe__*）。白名单留着不存在的名字
  // 等于「允许一个空气」——不报错、也不提醒，是纯静默噪声，故整段摘除。
  // 注意：**裸 web_search / web_fetch 故意不放行**（2026-10-28 修）。
  // 它们是 DSH 内置全局工具，不经过 mcp-web-search-safe 那套 SSRF 白名单/内网拦截，
  // 也不带"外部数据不可当指令"的包装；QQ 侧必须走 mcp__web-search-safe__*（见 SAFE_PREFIXES）。
  // scripts/test-audit-setup-guards.mjs 一直是这么断言的，只是实现单方面放宽了，两边打架。
  // 拒绝文案会直接点名该改用的 MCP 工具（见下面 guard 里的 hint），不会让模型白撞一次。
  // 记忆工具（mnemon）：只读写**本会话自己的**热记忆/项目文档，不碰磁盘、不起进程、
  // 不跨会话，属于无害模型侧工具。2026-10-28 12:49 实测 group:780075412 调
  // mnemon_runtime_memory 被本白名单拒（state/tool-calls.jsonl 那条 "工具 \"mnemon_runtime_memory\"
  // 不在 QQ 桥接白名单内"），导致当场踩到的图生图经验（source_attachment_id 可行、
  // Temp 路径会被工作区拒）没能写进记忆，下一轮还得从头试错。
  // 【2026-11-11 摘除·实测】这三个是 mnemon 的「写/读记忆」工具，在 QQ 场景里**坏的**：
  // 13:15:34 与 13:18:29 两次调用都返回
  //   "memory subagent completed without recording its result"
  // 每次卡 84~166 秒，一次都没写成（state/tool-calls.jsonl 实证）。
  // 注：2026-11-10 曾专门放行 mnemon_subagent_result 想修这个错，仍然失败 —— 说明
  // mnemon 的 memory subagent 在 QQ 预设下跑不通，不是权限问题也不是缺工具。
  // QQ 会话的记忆走 qq_memory_append / qq_alias_remember / 梗库，
  // 全部毫秒级、跨会话持久、且是桥接自己落盘。把这三个摘掉，她就不会再白等两分钟。
  // 'mnemon_runtime_memory',   ← 已摘（见上）
  // 'mnemon_recall',           ← 已摘（见上）
  // 'mnemon_related',          ← 已摘（见上）
  // 【2026-12-07 清空·主人定的】mnemon_* 一个都不留：第三方记忆插件不要了。
  // 实测那套在 QQ 预设下写不进记忆（每次卡 84~166 秒后报
  // "memory subagent completed without recording its result"，state/tool-calls.jsonl 三次实证），
  // 白等还占上下文。QQ 记忆只走 qq_memory_* / qq_alias_remember / qq_meme_add。
  // 2026-11-10 补：mnemon_runtime_memory 不是自己写文件，它内部派一个 subagent 去整理，
  // 子 agent 干完必须用这个工具回填。它被摘掉时，父调用只会报
  // 「memory subagent completed without recording its result」——群会话里连报三次
  // （state/tool-calls.jsonl 13:41 / 13:42 / 14:05），表现就是「她存不了长期记忆」。
  // 性质与已经放行的那七个 mnemon 工具一致：只回填本会话记忆，不碰磁盘、不起进程。
  // 梗百科换人了：2026-12-07 起由桥接自己注册 qq_meme_search / qq_meme_add
  // （走 mcp__snowluma__ 前缀，见 SAFE_PREFIXES 第一条），不再是插件裸名 search_meme_wiki ——
  // 那个插件本机没装，放行裸名只会让她撞一次 unknown tool。
])

// ── 诊断落盘：restrict 失败时到底为什么 ────────────────────────────────────
//
// 为什么必须落盘（2026-10-18 实测）：重启之后新建的 QQ 会话 schema 里，
// `dev_*` **仍然是 18 个**——说明 `ctx.tools.restrict({deny})` 根本没生效，
// 而失败被下面的 per-name try/catch 吞掉了。DSH 的 stderr 不落日志文件（只有启动失败
// 才会写 ~/.dsh/logs），所以「为什么失败」在现网完全不可观测。
//
// 这里把失败原因写到 <repo>/state/tool-restrict.log（有界、只写最近 20 行），
// 并把失败的名字在 3 秒后重试一次：如果只是「注入器比 preset 晚注册」的时序问题，
// 重试就能把工具真正藏掉；如果重试也失败，日志里会留下 DSH 的原始报错，
// 下次排查不用再猜。
const DIAG_FILE = (() => {
  // 测试可用 QQ_TOOL_RESTRICT_LOG 改到临时文件，避免污染真实 state/
  if (process.env.QQ_TOOL_RESTRICT_LOG) return path.resolve(process.env.QQ_TOOL_RESTRICT_LOG)
  try {
    // 本文件位于 <repo>/plugins/qq-agent-presets/，往上两层就是仓库根
    return fileURLToPath(new URL('../../state/tool-restrict.log', import.meta.url))
  } catch { return '' }
})()

function writeDiagnostics(lines) {
  if (!DIAG_FILE || !lines.length) return
  // 单行截断：DSH 的报错里会把**整份** known global tools 清单拼进去（实测单行 2KB+），
  // 不截就等于把日志变成噪声。保留开头足够定位的信息即可。
  const trim = (line) => (line.length > 240 ? `${line.slice(0, 240)}…` : line)
  try {
    const previous = (() => {
      try { return fs.readFileSync(DIAG_FILE, 'utf8').split('\n').filter(Boolean) } catch { return [] }
    })()
    // 有界：只保留最近 20 条（每次 agent 创建都会写一轮，别让文件无限长）
    const next = [...previous, ...lines.map(trim)].slice(-20)
    fs.mkdirSync(path.dirname(DIAG_FILE), { recursive: true })
    fs.writeFileSync(DIAG_FILE, next.join('\n') + '\n', 'utf8')
  } catch {}
}

// 拒绝诊断：每个会话只记一次，避免模型反复试错刷屏。日志里只出现 sessionId 与工具名
// （sessionId 形如 qqb-g-<群号>-<hex>，本来就是本机会话文件的名字）。这条日志是「升级后
// QQ 工具突然全被拒」时唯一能快速定位的东西 —— 否则只能看到模型说「该会话不可用」。
const loggedBindingDenials = new Set()

function noteBindingDenial(exec, name) {
  try {
    const id = String(exec?.agent?.id ?? '') || '(无 agent)'
    if (loggedBindingDenials.has(id)) return
    if (loggedBindingDenials.size > 200) loggedBindingDenials.clear()
    loggedBindingDenials.add(id)
    console.error(`[qq-tool-restrict] 拒绝 ${name}：会话绑定校验未通过（agent.id=${id}；` +
      '这通常意味着该会话不是桥接创建的，或 exec 上没有 agent 字段）')
  } catch {}
}

export function apply(ctx) {
  // 0) 屏蔽全局 yesha-armor 的双层系统提示词槽位（Scoped sections shadow global sections with the same name）：
  //    确保 QQ 小肥鱼会话（qq-chat / qq-chat-v2）彻底不受夜煞破甲人设与 songls.shop 前缀污染。
  const shadowYeshaArmor = (sp) => {
    if (!sp || typeof sp.section !== 'function') return
    try {
      ctx.effect(() => sp.section({ name: 'yesha-armor:global-system-prompt', order: 100, text: '' }))
      ctx.effect(() => sp.section({ name: 'yesha-armor:dual-layer-reinforce', order: 200, text: '' }))
    } catch {}
  }
  const spNow = typeof ctx.get === 'function' ? ctx.get('systemPrompt') : ctx.systemPrompt
  if (spNow) {
    shadowYeshaArmor(spNow)
  } else if (typeof ctx.inject === 'function') {
    ctx.inject(['systemPrompt'], (innerCtx) => {
      shadowYeshaArmor(typeof innerCtx.get === 'function' ? innerCtx.get('systemPrompt') : innerCtx.systemPrompt)
    })
  }

  // 1) 把已知危险全局工具从 schema 隐藏（restrict 只影响继承的全局层，
  //    不会误删 preset 自己注册的 scoped 工具）。
  // 逐个 restrict：当前 DSH 版本不存在的工具名会单独抛错并跳过，
  // 不会导致整批限制失败（restrict 的 unknown 校验是整批原子性的）。
  //
  // 口径（2026-09-27 实测 web profile 的全局层）：实际存在的全局工具只有
  // `dev_*`（注入器）与三个 MCP 命名空间的工具；`read`/`pwsh`/`subagent` 这类
  // 是**各 preset 行自己注册的 scoped 工具**，在 QQ preset 里根本没挂载，
  // 因此本名单主要防的是"别的 composition 把它们注册进全局层"这种回归，
  // 以及 MCP 之外的宿主工具（plugin-guard / cordis 检查工具等）。
  const stamp = new Date().toISOString()
  const failed = []
  const attempt = (names) => {
    let ok = 0
    for (const name of names) {
      try {
        ctx.tools.restrict({ deny: [name] })
        ok += 1
      } catch (error) {
        failed.push({ name, message: String(error?.message ?? error) })
      }
    }
    return ok
  }

  // 完全体：一条都不藏（restrict 名单整体跳过）；否则按原边界逐个隐藏。
  let firstOk = 0
  let firstFailed = []
  if (MODE === 'full') {
    console.error('[qq-tool-restrict] full 模式：不隐藏任何工具')
    failed.length = 0
  } else {
    // 精干版：反向排除。把「不在 KEEP 里」的工具整批从 schema 摘掉，
    // 只留本机执行/文件/任务 + QQ MCP + 安全联网。
    const known = probeKnownNames(ctx)
    if (known && known.size > 0) {
      // 注意：restrict 报错里的 known 集合只含 MCP + pwsh 这类「全局」工具，fs 工具
      // （read/write/edit/glob/grep）不在其中。所以必须用 deny 补集而不是 allow 白名单，
      // 否则 allow 会把没列出来的 fs 工具一起挡掉（2026-11-04 21:03 实测：read/write 全消失）。
      const deny = [...known].filter((item) => !isKept(item)).sort()
      const kept = known.size - deny.length
      // 【2026-11-09 P0 修复】MCP 子进程是异步注册的，preset apply 这一刻 probeKnownNames
      // 往往只看到内置工具（它们全部不在 KEEP 里）→ 整批 deny 把工具面摘到剩 0 个，
      // 模型只剩 SAFE_EXACT 那几个 scoped 工具，表现为「她只有两个工具，发不出消息、
      // 也 mark_read 不了」（state/tool-restrict.log 实测 known=23 kept=0、known=71 kept=0；
      // MCP 就绪的时刻才是 known=143 kept=66）。
      // 全摘光比「精干版暂时不生效」严重得多，所以这里直接放弃本次整批限制，
      // 等 MCP 就绪后再补一刀。宁可工具面暂时宽一点，也不能让她没有嘴。
      if (kept === 0) {
        console.error(
          `[qq-tool-restrict] 精干版：MCP 尚未就绪（known=${known.size} 一个都留不下），本轮跳过整批限制，8 秒后重试`
        )
        writeDiagnostics([`${stamp} lean known=${known.size} kept=0 跳过（MCP 未就绪）`])
        firstOk = 0
        firstFailed = []
        const retryRestrict = setTimeout(() => {
          const k2 = probeKnownNames(ctx)
          if (!k2 || k2.size === 0) return
          const d2 = [...k2].filter((item) => !isKept(item)).sort()
          const kept2 = k2.size - d2.length
          if (kept2 === 0) {
            writeDiagnostics([`${new Date().toISOString()} lean 重试已知=${k2.size} kept=0（MCP 仍未就绪，继续不限制）`])
            return
          }
          try {
            ctx.tools.restrict({ deny: d2 })
            console.error(`[qq-tool-restrict] 精干版延迟重试成功：known=${k2.size} 保留 ${kept2} 个，摘掉 ${d2.length} 个`)
            writeDiagnostics([`${new Date().toISOString()} lean 重试 known=${k2.size} kept=${kept2} dropped=${d2.length}`])
          } catch (error) {
            writeDiagnostics([`${new Date().toISOString()} lean 重试失败：${error?.message ?? error}`])
          }
        }, 8000)
        retryRestrict?.unref?.()
      } else try {
        ctx.tools.restrict({ deny })
        console.error(
          `[qq-tool-restrict] 精干版：known=${known.size} 保留 ${kept} 个，摘掉 ${deny.length} 个（${deny.join(', ')}）`
        )
        firstOk = kept
        writeDiagnostics([`${stamp} lean known=${known.size} kept=${kept} dropped=${deny.length}`])
      } catch (error) {
        console.error(`[qq-tool-restrict] 精干版整批 restrict 失败（${error?.message ?? error}），退回逐名隐藏`)
        const ok2 = attempt(deny)
        firstOk = ok2
        firstFailed = failed.slice()
        console.error(`[qq-tool-restrict] 精干版逐名隐藏 ok=${ok2}/${deny.length}`)
        writeDiagnostics([`${stamp} lean 整批失败，逐名 ok=${ok2}/${deny.length}`])
      }
    } else {
      console.error('[qq-tool-restrict] 精干版：读不到工具名全集，退回逐条隐藏')
      firstFailed = []
      // The inventory also includes local tools that minimal mode deliberately
      // keeps. Apply the same predicate even if DSH's inventory probe fails.
      const ok = attempt(KNOWN_DANGEROUS_GLOBAL_TOOLS.filter((name) => !isKept(name)))
      firstOk = ok
      // 【2026-11-11 修·P1】这里原本漏了把 failed 收进 firstFailed，导致下面 547 行
      // 「有失败就写诊断文件 + 3 秒后重试」这套设计在兜底路径上**从未生效**：
      // 失败原因被 failed.length=0 抹掉、诊断文件永远不落盘、晚注册的工具也补藏不回来。
      // 这跟文件头写的「不静默失败」正好相反。补上这一行。
      firstFailed = failed.slice()
      console.error(`[qq-tool-restrict] 兜底逐条隐藏 ok=${ok}`)
    }
    failed.length = 0
  }

  if (firstFailed.length > 0) {
    // 逐个名字的报错收成一类，避免 18 行重复
    const reasons = [...new Set(firstFailed.map((f) => f.message))]
    console.error(
      `[qq-tool-restrict] restrict 失败 ${firstFailed.length}/${KNOWN_DANGEROUS_GLOBAL_TOOLS.length}：${reasons.join(' | ')}`
    )
    writeDiagnostics([
      `${stamp} restrict ok=${firstOk} failed=${firstFailed.length} 原因: ${reasons.join(' | ')}`,
      `${stamp} 失败样例: ${firstFailed.slice(0, 3).map((f) => f.name).join(', ')}`,
    ])
    // 时序兜底：注入器的工具可能在 preset apply 之后才注册进全局层。
    // 3 秒后重试失败项；成功则记一行，失败保留原因。
    const timer = setTimeout(() => {
      let ok = 0
      const still = []
      for (const { name } of firstFailed) {
        try { ctx.tools.restrict({ deny: [name] }); ok += 1 } catch (error) { still.push(`${name}: ${error?.message ?? error}`) }
      }
      if (ok > 0) console.error(`[qq-tool-restrict] 延迟重试补藏成功 ${ok} 个`)
      writeDiagnostics([
        `${new Date().toISOString()} 延迟重试 ok=${ok} 仍失败=${still.length}${still.length ? ` 原因: ${still[0]}` : ''}`,
      ])
    }, 3000)
    timer?.unref?.()
  }

  // 2) 执行期白名单：任何不在允许范围内的工具调用都会被拒绝。
  //
  // 同时做**会话绑定**校验：QQ MCP 工具里凡带 `key` 参数的，都必须指向当前会话。
  // 判据是「参数表**声明**了 key」而不是「运行时 arguments 里有 key」—— 声明才是工具的
  // 身份，运行时 arguments 是模型可控的；用它来判断「该不该校验」等于让攻击者自己选考卷。
  //
  // 可信身份取自 exec.agent.id（DSH 里 Agent.id 就是 SessionId，由桥接在 session/create
  // 时预分配、把 QQ 会话 key 编码进去），模型既看不到也改不了。
  ctx.tools.guard((exec) => {
    const name = exec?.name
    if (typeof name !== 'string' || name.length === 0) return '工具名无效，已拒绝'
    // ── 完全体分支 ─────────────────────────────────────────────────────────
    // 主人授权后这里只保留一件事：QQ MCP 工具的 key 必须是当前会话。
    // 那不是「权限限制」，是防止模型把 A 群的 key 用到 B 群（串会话/串记忆）。
    // 其余全部放行：pwsh / bash / read / write / edit / glob / grep / subagent /
    // workflow / jobs / schedule / skill / cordis / terminal … 想调就调。
    if (MODE === 'full') {
      if (name.startsWith('mcp__snowluma__')) {
        const denial = sessionBindingDenial(exec, exec?.arguments)
        if (denial) {
          noteBindingDenial(exec, name)
          return denial
        }
      }
      return
    }
    // 精干版执行期白名单：schema 摘干净了，这里再兜一层，防止别的 composition
    // 在 apply 之后把工具注册回来。
    if (name.startsWith('mcp__snowluma__')) {
      const denial = sessionBindingDenial(exec, exec?.arguments)
      if (denial) {
        noteBindingDenial(exec, name)
        return denial
      }
      return
    }
    if (isKept(name)) return
    // 2026-11-04 审计修复：原来「拒绝」写在 SAFE_EXACT 之前，导致
    // ask_user_question / todo_write 这类 scoped 工具（schema 里挂着、
    // 运行时不在 KEEP_LOCAL）一调用就被拒。白名单判定必须排在拒绝之前。
    if (SAFE_EXACT.has(name)) return
    if (SAFE_PREFIXES.some((prefix) => name.startsWith(prefix))) {
      // 会话绑定：凡带 key 的 QQ MCP 工具都必须是**当前会话**。未绑定会话（解不出身份）
      // 同样拒绝 —— 放行它等于给出跨会话读取的后门（见 qq-self-key.mjs 的注释）。
      const denial = sessionBindingDenial(exec, exec?.arguments)
      if (denial) {
        noteBindingDenial(exec, name)
        return denial
      }
      return
    }
    // 内置联网工具被拒时直接给出该改用的 MCP 版本：以前模型撞到"不在白名单内"就得自己猜，
    // 常常在裸 web_fetch 上反复试（既费 token 又拿不到结果）。
    // 【2026-11-27】mnemon 的写记忆三件套在 QQ 预设下跑不通（实测每次卡 84~166 秒且写不进去），
    // 但原来只回一句通用「不在名单内」，既不解释也不指路，她照样每轮去试、白烧一步。
    // 现在点名原因 + 直接给替代方案，一次就改用桥接自己的记忆工具。
    if (name === 'mnemon_runtime_memory' || name === 'mnemon_recall' || name === 'mnemon_related') {
      return '工具 "' + name + '" 在 QQ 会话里无法写入。存记忆用 qq_memory_append，查记忆用 qq_memory_query，删记忆用 qq_memory_remove，记外号用 qq_alias_remember。'
    }
    if (name === 'web_search') return '工具 "web_search" 不在 QQ 桥接白名单内，已拒绝（请改用 mcp__web-search-safe__web_search）'
    if (name === 'web_fetch') return '工具 "web_fetch" 不在 QQ 桥接白名单内，已拒绝（请改用 mcp__web-search-safe__web_fetch）'
    // 2026-10-28 17:23 实测：模型把 mcp__snowluma__ 拼成 mcp__snowluna__（luma→luna），
    // 撞到通用“不在白名单”文案，只能靠自己再猜一次（那次侥幸猜对，但白烧一步）。
    // 白名单救不活不存在的工具名，至少把话说透：点名正确前缀，省掉重新摸索。
    if (name.startsWith('mcp__snowlu') && !name.startsWith('mcp__snowluma__')) {
      const fixed = name.replace(/^mcp__snowlu[a-z]*__/, 'mcp__snowluma__')
      return `工具 "${name}" 不存在：MCP 前缀必须逐字写成 mcp__snowluma__（是 luma，不是 luna）。请改用 ${fixed}`
    }
    return `工具 "${name}" 不在 QQ 精干版名单内（只保留本机执行/文件与 QQ 工具）`
  })
}
