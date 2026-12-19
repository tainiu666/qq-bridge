# AGENTS 历史归档（截至 2026-12-19）

> 由 2026-12-19 的精简整理产生：以下保留整理前的 AGENTS.md 全文，仅作故障排查与历史追溯。
> 其中行号、文件大小、函数数量、测试数量等数字会随代码变化而过期，现行约束以仓库根目录 AGENTS.md 为准。
> 归档来源：AGENTS.md（101439 字节，474 行，revision 7d8f449d6cfd）。

---

# E:\qq-bridge 工作区约定（大肥鱼 QQ 侧 + 画图链路）

## 代码索引（codeidx，可选辅助）

索引活在 `codeidx-mcp.exe` **进程内存**里，DSH 完全退出就丢；嵌入模型在 `C:\Users\28612\.cache\codeidx-mcp`（92MB，别删）。2026-12-14 实测口径：

- **挂载**：`mount_project({path:"E:/qq-bridge"})` 秒级、只有 keyword；要中文语义检索必须再挂 `mount_project({path:"E:/qq-bridge/src", enable_vector:true})`，约 4~10 分钟。挂载期报 `SdkError: Request timed out` 属正常，用 `list_mounted_projects` 看进度；卡在 `phase=finishing` 就**同路径再调一次 `mount_project`** 接续，不会重建。
- **用法**：中文/概念查询 → `search_code` `mode:"vector"`（约 94ms，分数 0.5~0.6 才是真相似度）；已知英文标识符 → `mode:"keyword"`（约 2ms）；知道符号名要完整实现 → `read_symbol`，同名多义会列出全部候选并要你补 `file_path`。
- **`src/bridge.js` 永远进不来**：1.45MB 超过 512KiB 单文件硬上限（实测 524,288 字节可索引、524,289 就被 skip），且 `mount_project` 无任何 size 参数。它的 114 个函数用 `ops_grep` 的 `outputMode:"definitions"`，2 秒出全表。
- **别调**：`get_repo_map`（7740 符号里展示的全是 `const scope`/`const tries` 这种局部变量）、`trace_calls`（把 `String`/`Number`/`basename` 当符号节点）、`lsp_*`（本机 PATH 没有 language server，恒报 not found）。
- **静默给错答案**：答案若落在 `src/bridge.js`（1088KB，超 512KiB 上限被 skip），`search_code` 三种模式都不报错、也不提示缺文件，只会返回 0.6+ 分的**错误**结果；实测反例是 `allowAliasWrite`（真身在 `bridge.js:4514`，keyword/hybrid/vector 四路全答错）。凡涉及 bridge.js 的问题一律用 `ops_grep` 复核，别信 codeidx。
- **全局共享**：整个 DSH 只有一个引擎进程（父进程是 DeepSeek Harness.exe），挂载状态跨会话共享——一个会话 `unmount_project` 会让所有会话的向量检索失效；代码改过跑一次 `sync_project` 即可，不用每个会话各跑。

## DSH 派工

- 使用 `scripts/dsh-dispatch.mjs` 在专用工作区开 **OPS (PTC)**（`ops-ptc`）会话。补充要求用 `followup` 排队，在本轮结束后执行。派工、监看和离线验收都在专用会话完成。需要线上重载时先确认相关任务已完成，留给 Codex 核验和部署。
- 同一轮有多条补充时，在一次 `followup` 中重复写 `--task`。陆续发现的补充先用 `followup --defer --task` 暂存，收齐后用 `followup` 合并发送。只读验收依赖用 `start --support` 列明。需要并行时用 `start --subagents`，按独立文件范围或只读检查分工，同一文件由一个执行者修改，主会话负责验收。
- 要求 DSH 的探针、日志、缓存和临时产物集中在每单的 `.dispatch-tmp/`，每轮结束前清理自己生成的临时文件。审阅和合入后派工脚本也会清理本单这个目录。保留交付文件、测试结果和审核记录。完整命令见 `docs/guides/DSH_DISPATCH.md`。

## 画图分册（按分支取用，别一次全读）

主干在本文件；下面五个分册只在对上分支时去读，读完照做。本文没写的参数都在分册里，不要凭印象编。

- **画大肥鱼本人 / 二次元角色 / 挂 SDXL LoRA / 调画质与锯齿** → `docs/DRAW-SDXL.md`：二次元提示词骨架、角色 LoRA、**画质正解（别用超分模型）**、denoise 甜点、Canny 锁姿势、还活着的坑
- **成人向插画** → `docs/DRAW-SDXL.md` 的「成年角色插画」。`docs/DRAW-EXPLICIT.md` 仅存早期试验记录，不作为执行规则。
- **用千问 qwen21 画人像或做参考编辑** → `docs/DRAW-QWEN21.md`。中文提示词、模型与画幅、换装和编辑范围见分册。
- **只查参考图库（refs.py）、服装/姿势/人像素材、五机位命名** → `docs/DRAW-REFS.md`：refs.py 全部用法、素材库结构与命名约定

## 参考图库 → 见 `docs/DRAW-REFS.md`

素材库在 `refs/wardrobe/`（软链到 `F:\ai\originals`，3146 张：服装 1407 / 姿势 1439 / 人像 300），
> **2026-12-01 瘦身**：删掉 1199 张多余写实脸（原 1499 → 留 300），并清掉 2628 条指向错误路径的索引（depth / anime_* 的索引写的是 `F:\ai\originals\<名>__depth.png`，文件根本不在那）；6.93G→3.04G。姿势→tag 对照表见 `docs/DRAW-REFS.md`。
> **深度图别删（2026-12-01 纠正）**：1320 张真深度图在 `E:\qq-bridge\refs\depth\`（127MB，900×1200 灰度人体深度），**文件名与姿势图同 stem**（如 `full_sexy_P001_diag.png`），710 张能直接配对。它在工作区内，**可以直接当 `--cn-image` 用，不必 `refs.py stage`**：`comfy_flow.py draw --controlnet depth --cn-image refs/depth/full_sexy_P001_diag.png`。
检索器 `tools/refs.py`（`list` / `sheet` / `stage` / `compose`），完整用法和五机位命名在分册里。
QQ 侧用 `refs_search(kind="depth")` 找深度图，用 `kind="anime_line"` 找二次元线稿。`refs_pick` 直接用回执 `PATH`。深度图和线稿暂存时保留 `__depth` / `__line`，可与同名普通姿势同时取用。
**取图铁律**：`refs/wardrobe/` 在工作区外，必须先 `refs.py stage <ID>` 复制进 `refs/pick/` 才能当 `--image`。

## 通用出图（不给 DSH 也能画）

`edit_image` 工具只有 `desktop` profile 装了 dsh-image-gen 才有。**任何 agent / 任何 shell** 想画图，直接用命令行工具——它们自己打本地 ComfyUI（127.0.0.1:8188），不依赖 DSH 插件，也**不吃任何预设工作流**（2026-11-15 全部清空）：

> **出图前必修（2026-12-02 主人要求强制）**：先读 `docs/DRAW-SDXL.md` 的「参数速查表」，照表抄 `size / steps / hires / face / upscale`；表里没有的组合停下来问，不许凭印象写参数。

```bash
# A. 定稿链路（最推荐）：底模 + LoRA + 两段式 hires，不吃超分也不吃 FaceDetailer（详见 docs/DRAW-SDXL.md）
$PY tools/draw_hq2.py --prompt "..." --loras "DeepseekChan_illust.safetensors:0.8" \
  --size 896x1216 --no-upscale --hires 1.68:0.55:26 --steps 20 --no-face --check --tag mytags

# B. 积木裸调：要 img2img / ControlNet / 换底座 / 手写节点图时
# 图生图默认千问（自动 qwen21 + restyle）；要光辉 img2img 就加 --denoise 0.55 或 --base illustrious
$PY tools/comfy_flow.py draw --image refs/pick/xxx.png --prompt "..." --check
$PY tools/comfy_flow.py draw --controlnet canny --cn-image refs/pick/xxx.png --prompt "..."
$PY tools/comfy_flow.py draw --base qwen21 --prompt "写实人像摄影，二十多岁的中国年轻女性，……" --check
$PY tools/comfy_flow.py catalog --kind lora     # 查模型 / 底座标签 / LoRA 别名
```

出图落在 `refs/out/`，末行打印绝对路径；`--json` 给机器读，`--check` 出完图自动打分（及格线与重画规则见「出图自检」，不在这里重复）。
QQ 的视频分享由桥接自动回传。大肥鱼要看画面时用 `qq_watch_video`，收到明确交接或要交付自制视频时再调用发送工具。

> **无声视频真因（2026-12-10 查清并修）**：桥接发的 B 站视频一直没声音，**不是**下载少了音频，是**没合并**。
> `state/bili/` 里每条 B 站视频都躺着两个分片：`xxx.f100026.mp4`（纯视频）＋ `xxx.f30280.m4a`（纯音频 1-12MB）。
> ffprobe 实测发出去的那个 .mp4 只有 1 条 video 流，一条 audio 流都没有。
> 根因链：ffmpeg 只装在 `tools/ffmpeg/`、**不在 PATH 上**（`which -a ffmpeg` 为空）→ `bili-video.js` / `ytdlp-video.js`
> 调 yt-dlp 时**没传 `--ffmpeg-location`** → yt-dlp 打印 "merging but ffmpeg is not installed" 警告
> （又被 `--no-warnings` 吞掉）→ 原样留下两个分片、**退出码仍是 0** → 末尾"找落盘文件"只认
> `.mp4/.mkv/...`，`.m4a` 不在白名单，于是挑走了最大的**纯视频分片**。
> 修法：新增 `src/ytdlp-merge.js`（`resolveFfmpegDir` / `pickDownloadedParts` / `mergeParts` / `hasAudioStream` / `finalizeDownload`），
> 两个下载器都补 `--ffmpeg-location`，下载后统一走 `finalizeDownload`：优先用 yt-dlp 合并好的成品，
> 只剩分片就自己 `-c copy` 合并（失败再退"视频直拷+音频转 AAC"），最后 ffprobe 验音轨；
> `uploadVideoToQQ` 发之前再查一次，没有音轨就明确打 `[视频] ⚠ 这条本身没有音轨`，不再静默。
> 对照：走第三方站（`dyx-*.mp4`）和 fx 直链（`xg-*.mp4`）下来的文件**一直是有音轨的**（aac），
> 所以症状是"有时有声音"，B 站直连那条 100% 无声。
>
> **B 站「攒视频」主路（2026-12-11 修）**：`/api/media/save` 的 B 站分支原来直接甩给 yt-dlp，失败才回落 dyx（第三方站），
> 而 dyx 是抽奖——实测一次 22.5s 成功、一次 100s 超时且无产物、无日志。现在顺序改成 **官方直连 `downloadBiliVideo` → yt-dlp → dyx**，
> 成功时 `via=bili-direct`，失败打 `[攒视频] B站直连未成（原因），回落 yt-dlp`。同一个 b23 链接实测 100s+ → **6.6s / 2.1MB**。
> 同时 `scripts/test-video-clip.mjs` 的临时目录改成仓库 `.tmp`：原来写 `%TEMP%`，受限沙箱里 ffmpeg 直接 `Permission denied`，
> 两条真实 ffmpeg 用例假红（不是代码问题）。`.tmp/` 已加进 `.gitignore`。

视频、转 GIF 和图集的视频按会话共用处理状态和 10 分钟发送记录。QQ 回执未确认时先核对消息，确认发送失败后才考虑换预览形式。

图集 `send=false` 只下载并返回路径。已确认送达的 MP4 可以按新指令另转 GIF，GIF 按来源与转换参数去重。只保存视频会返回文件与已有投递状态。补发队列逐条处理后移除磁盘记录，重启后按该次任务的投递记录判断是否应补发。B 站分 P、X 媒体位次（照片也占位）和抖音作品 ID 必须跟随原链接，X 原生动图换下载来源后仍按 GIF 处理。
姿势检索仍走 `tools/refs.py list|stage`，拿到线稿后喂 `comfy_flow.py draw --image`（img2img）或 `--controlnet canny`；`draw_hq2.py` 不接源图。

- **显式「发GIF/转GIF」= 格式指令（2026-12-07）**：链接后面紧贴「发GIF」「转GIF」「发个动图」时，整条链路（自动下载 → 并发排队 → 唤醒后补发 → MCP）都按 GIF 走，默认分享仍发视频，X 原生 GIF 仍转真 GIF。转换失败（ffmpeg 起不来 / 输入坏 / 真超限）要照实说原因，**不许拿 MP4 顶替**；回执未确认时**不许换格式补发**。`qq_video_to_gif` 暴露 `fps` / `startSec` / `seconds` / `width` / `maxMB`，越界值直接报错不静默改写。
- **X 图集续发（2026-12-07）**：单条推文的图集默认最多发 4 张，发完补一条说明（「原帖 N 张，这次发了 M 张，还剩 K 张，要全部发就引用这条说『都发』」）。群员**引用这条自家说明**说「都发 / 剩下的 / 补齐」时，桥接只补「没试过 / 明确失败」的图；QQ 回执未确认的单独计数并提示先核对，**不当失败重发**。引用别人的消息、别的图集、别的群一律不串；同一条链接再次抓取也不会从第一张重发。判定只看这条消息**自己的文字**：引用她的说明 + @她 的「都发」照认，粘了链接就先把链接剥掉再验指令，@ 了别的成员（@全体除外）一律不算给她的指令。真实发送点（图已下载、马上发）会再查一次账本并当场声明这张，初发/续发/MCP 并发也不会重复同一张；已明确失败的才可重试。
- **回执未知 ≠ 失败（2026-12-07）**：发图时 QQ 超时、发送后断链、没拿到回执，一律按「未确认」记账——图片很可能已经进群，**绝不当失败重发**，只提示先核对群消息。
- **视频别交图片通道（2026-12-07）**：`/api/images/send-file` 与图集按**文件头**认视频（MP4/MOV 的 `ftyp`、WebM/MKV 的 EBML），视频直接走视频通道（≤200MB），超过就说清楚「转 GIF 或截短」；图片通道超 12MB 的报错会明确写「这是图片通道，视频请用 qq_send_local_image 传路径或 qq_video_to_gif」。
- **AVIF/HEIF 不算视频（2026-12-07）**：ftyp 容器里 major brand 是 avif/heic/heix/mif1/msf1 等一律按图片处理，不许当 MP4 塞视频通道；QQ 图片通道只收 PNG/JPEG/GIF/WebP，报错直接说「先转 PNG」。
- **图片回执未确认 ≠ 已发送（2026-12-07）**：`/api/images/send-file` 的本地图、网图直链和 GIF 原样三条路，收到 `null` / 没有合法 `message_id` 时返回 `sendStatus=unconfirmed` + 「先核对」，`ok` 不为 true；她那边看到的回执也不许当发送成功。
- **挂了 LoRA ≠ 角色对（2026-12-01 实测踩坑）**：hq2/comfy_flow 会自动把 LoRA 的触发词补到正向最前面——先查调校表 `trigger`，没有就回落 `lora-meta.json` 的 `triggers`（取第一个像角色名的短词，跳过 1girl/baseout/looking at viewer 这类）。心月狐的触发词是 **`hsinwuwa`**，漏了它就画成泛泛的蓝毛狐狸（额心红纹、金耳饰全没）。`qa.py` 的身份关会对这种情况报警，**汇总时务必把 warns 打出来，别只打 reasons**
- **角色 LoRA** 先查 `comfy_catalog(kind="lora", query=角色)` 的触发词、外观、底座和权重，再按设定写提示词。身份补全只覆盖有独立外观词的单人卡。角色词为空时不拿整串训练词替代。以本轮目录和回执为准，历史统计仅供追溯。调整后导出触发词表并与 QA 对账。
- **LoRA 目录变了就跑一次同步**：`$PY tools/lora_sync.py`。它同时管三张表（`lora-meta.json` / `lora-aliases.json` / **`lora-cn.json`——桥接给大肥鱼看中文名的那张**），清残留、补 base/触发词、补别名。
  - `--civitai` 联网按文件哈希查 Civitai 认角色（作者把文件改成乱码名时唯一可靠的办法；**文件名不可信，`ss_output_name` 和 Civitai 才可信**）。
  - `--find 赞妮` 查本地到底有没有这个角色的 LoRA，三张表一起搜。
  - 中文名自动来源优先级：文件头 `ss_output_name` 里自带的中文 → Civitai 官方名 → 都没有就留空并报出来等手工补。作品名中文简称在脚本 `SERIES_ZH` 里维护。
  - `--dry-run` 先看会改什么，`--no-alias` 只清不加。
- **LoRA 目录结构（2026-11-30 分类）**：两级子目录，ComfyUI 原生支持递归，下拉列表里自带分组。
  ```
  角色/本人 鸣潮 星穹铁道 原神 终末地 崩坏3 其他 绝区零   （62 条，全是光辉/ SDXL；全目录共 82 个 safetensors）
  非角色/风格画质 姿势表情 服装 解剖特写 视频           （光辉能用的）
  非角色/千问-风格画质 千问-解剖特写                   （4 条，qwen21 图像专用，别和光辉混挂）
  非角色/视频                                          （目录已不存在；H3 turbo 于 2026-12-07 删除）
  ```
  - 归类靠 `state/lora-cn.json` 的中文名前缀（`角色·X（作品）` / `风格·X` / `姿势·X` …）自动判断，改完前缀重跑 `$PY tools/lora_organize.py --apply` 就会重新归位。
  - 新文件进来先跑 `lora_sync.py --civitai` 补中文名，再跑 `lora_organize.py` 归位；顺序反了会落进「非角色/其他」。
  - **2026-12-03 起自动建表（常驻）**：`tools/lora_watch.py` 以常驻守护运行（每 20 秒看一次目录指纹，变了才动手），**由「启动全部」拉起、`stop-all` 一起停**（`scripts/start-all.mjs` 的 3.7 段 + `scripts/stop-all.ps1` 的 python 分支），原计划任务 `QQBridge-LoraWatch` 已删除。检测到变化就执行 `lora_sync.py --civitai` + `lora_organize.py --apply`，没变化直接跳过（指纹存 `state/lora-watch.fp`，锁 `state/lora-watch.lock`）。ComfyUI 队列有任务时会推迟，断网时自动退成离线同步。日志 `state/lora-watch.log`；手动补跑用 `$PY tools/lora_watch.py --once --force`，要实时盯盘用常驻模式 `$PY tools/lora_watch.py`。
  - 文件名是乱码（如 `norma v0.9 illustrious-000022.safetensors`）时自动建表只能补到 Civitai 官方名；中文名仍可能缺，看日志「仍未标注中文名」那几行手工补 `state/lora-cn.json`。
  - **中文名二次匹配（2026-12-03 加）**：Civitai 官方名是英文时，`lora_sync.py` 会自动做第二跳——先用 AniList 角色库（`name.full` 与英文名做词序无关比对，命中后取 `name.native` 的中文原名和作品的官方中文名），AniList 没收录的再走萌娘百科站内搜索，且**必须打开条目在开头 40KB 里找到这个英文名**才采信，防止「搜到个角色就当成它」。命中规则：候选从 Civitai 名 → trainedWords → 文件名切词（先剔除训练器噪声词和 `SERIES_ZH` 里的作品名）逐级尝试。结果缓存 `state/lora-zh-cache.json`（正结果永久、负结果 7 天后重试），查不到的写 `state/lora-cn-pending.json` 等人工，日志打「仍待人工 N 条」。**坑**：萌娘百科对完整 Chrome UA 返回 403，必须用短 `Mozilla/5.0`；它的 MediaWiki API 对匿名调用是 `action-notallowed`，只能解析 HTML 搜索页。
  - **控制台「创作 → LoRA 角色表」**（2026-12-03 加）：按角色列出全部 LoRA，含触发词、底座、大小、评分，点触发词即复制。支持分类（角色/风格画质/姿势表情/服装/解剖/视频）与作品胶囊筛选、卡片/表格双视图、25 秒自动轮询；接口按「目录指纹」缓存（文件列表+大小+mtime+三张表 mtime），没变化就回缓存，变化才重读文件头。触发词三级优先：`state/lora-trigger-overrides.json`（控制台卡片上「补」按钮手填，POST `/api/loras/trigger`）＞ `state/lora-triggers.json`（由 `lora_watch.py` 调 `comfy_flow.py --dump-triggers` 从 `LORA_TUNING` 导出）＞ `lora-meta.json` 的训练词。**角色卡改触发词改 `LORA_TUNING`，非角色临时固定用控制台手填**，手填值不会被 `lora_sync` 覆盖，且 `comfy_flow.lora_trigger_override()` 会让出图侧同步生效。风格/画质/解剖/视频类 LoRA 本来就没有触发词，控制台单独统计为「无需触发词」，不算缺。
  - **画质增强 LoRA** 默认关闭。平涂与常规档的适用范围和实测值见 `docs/DRAW-SDXL.md` 的「画质增强 LoRA 实测」。先核对目录的 baseKind 与本轮画法。对比时固定种子和提示词，核对加载回执、背景层次和人物身份。
  - **底座分区（2026-12-03 加）**：`lora_organize.py` 现在读 `lora-meta.json` 的 `base`，凡是底座含 `qwen` 的自动落到 `非角色/千问-<用途>`（风格画质 / 解剖特写 / 视频），其余照旧。理由很硬：千问 LoRA 挂到光辉上直接废图，混在一个目录里迟早挂错。控制台的底座筛选也是同一套判据。**唯一例外是视频**：MiniMax H3 的 turbo LoRA 文件头写的是 `qwen_image_2`（H3 底层基于 Qwen-Image 架构），但它只能配 H3 视频模型，所以 `视频·` 前缀的 LoRA 一律留在 `非角色/视频`、不参与千问分流；控制台单独给它一个「H3 视频」底座分组（2026-12-03 定）。
  - **控制台底座筛选（2026-12-03 加）**：LoRA 页在分类下面多一排「全部底座 / 光辉 SDXL / 千问 qwen21 / 其他底座」，卡片和表格的底座徽标按底座上色（光辉蓝、千问紫），统计条单列光辉与千问条数。底座判定三级：文件头 `ss_base_model_version` → `lora-meta.json` 的 `base` → 文件名兜底（`_il` / `illustrious` 算光辉，含 `qwen` 算千问）；绝区零那 8 张作者只写了 `_IL` 后缀，就靠最后一层兜出光辉。
  - **混挂守卫（2026-12-04 加）**：底座不匹配一律在提交前拦下，不再靠人记。判定函数 `lora_base_kind()` 三级（文件头 `ss_base_model_version` → `lora-meta.json` 的 `base` → 文件名 `_il`/`illustrious`/`qwen`/`minimax`），**一份判定、一份文案、四条路**（2026-12-04 统一）：`guard_lora_base()` 接在 `comfy_flow.py` 的文生图、图生图、`draw_hq2.py`（只认光辉）三处；`guard_graph_loras()` 接在 `comfy_flow.py graph`（手写节点图按 `lora_name` 扫，混底座直接拦）。**MCP 不再自己写校验**（原来那三套「只适用于千问 / 需要光辉底模 / 请使用 comfy_video」已删），非零退出时 stderr 原样回传，所以命令行和 QQ 侧看到的字一模一样。报错格式固定为「LoRA 底座不匹配，已拦下（挂上去只会出废图）：当前底模 → 逐条要哪个底模 → 怎么换」，`--allow-mismatch`（MCP 是 `allow_mismatch: true`）才放行。**上线前实测**：千问 LoRA + `--base illustrious` 拦、绝区零角色卡 + `--base qwen21` 拦、H3 + 光辉 拦、画质滑块（底座未知→文件名兜底为光辉）放行。控制台 LoRA 页也加了「当前底模」下拉，选千问时所有光辉卡立刻标红「底模不匹配 · 需要 光辉」，点「复制调用」还会弹警告。
  - **名字打错不再静默换人（2026-12-04 加）**：`comfy_flow.resolve()` 的子串/反向子串命中不再闷声返回，会把 `[lora] 名字不完全匹配：写的 → 实际用的` 打到 stderr；ASCII 名与命中名相似度 <0.45 直接报错（宁可让你写全名，也不替你猜），多义照样列候选。MCP `comfy_draw` 出图成功时会把这条提醒附在回执的「警告：」行里。
  - **触发词表去重（2026-12-04）**：`LORA_TUNING` 原有 24 个文件名写了两次（Python 字典后写静默覆盖前写），其中 9 条的有效值是 `EBSoukaku` / `burnicezzz` / `ellen` 这种文件词表里根本没有的词。已去重成 46 条，并逐条按**文件自带训练词表**复核：安比 `anby demara`、苍角 `soukaku`、柏妮思 `burnice white`、丽娜 `alexandrina sebastiane`、凯撒 `caesar king`、派派 `piper wheel`、仪玄 `y1yu4n`、千夏 `sunna`、琉音 `dialyn`、星见雅 `hsmyb`、丝柯克 `skirk (genshin impact)`、诺姆 `norma (zenless zone zero)`、守岸人 `shouanren`、爱莉希雅 `elys`、流萤（春信）`firefly (spring missive) (honkai star rail)`、风堇 `hyacine (honkai: star rail)`（后两条原先取到的是 `pink eyes` / `red beret` 这种外观词）。**露西/艾莲/卡芙卡/Claude娘/Front Innocent/梨诺 这 6 条文件词表里没有任何角色词**（只有 3d / solo / jacket / long hair 这类通用标签），已显式置空 `"trigger": ""`——`lora_tuning()` 遇到空串直接返回，不再回落到通用标签（`3d` 会把画风推成 3D）。控制台会把这 5 条算作「缺触发词」等人工补，这是诚实状态不是故障。**中文名对照已联网核过（2026-12-04，ego-browser 查百科/官方资料）**：Dialyn=琉音（2.4 物理击破）、Sunna=千夏（2.6 物理支援）、Vivian=《绝区零》1.7 以太异常「*·班希」（与表里写法一致）——三条都对得上。**唯一存疑：`ZMD-IDOR.safetensors` 标的是「梨诺（终末地）」，但梨诺官方英文是 Liino，文件头只有 `sdxl_a1111_compat` 没有任何角色名，训练词也全是服装描述，无法印证**，等主人确认后再改，不擅自更名。
    **2026-12-06 又查出两个静默坑 + 补挽昼两条**：①`lora_tuning()` 原来是 `LORA_TUNING.get(basename.casefold())`，**键里只要带大写字母就永远查不到**，而且失败方式是**静默回落训练词**——实测 `Eldreda_unbringer_il_12138.safetensors` 的触发词被换成了 `heterochromia`。现改为大小写无关索引（`_tuning_index()`，撞键时小写键优先、冲突记进 `TUNING_KEY_COLLISIONS`）。历史上受影响的键共 **6 个**：`Eldreda_unbringer_il_12138`、`Dracaene Sunbringer v0.9 illustrious-000058`、`Robertlu1021_kafka_honkai_star_rail_v1.0-000010`、`Front Innocent_v2_illustriousXL`、`ZMD-IDOR`、`fenjin-ill-Tanger-000014`（风堇）——修之前这 6 条的调校触发词**一个都没生效**，改完逐个复查已生效。②补挽昼两条：`Eldreda_unbringer_il_12138.safetensors`→`eldreda sunbringer`（大挽昼，**文件名被作者拼成 `unbringer`，表键照抄文件名，别为了好看去改**）、`Dracaene Sunbringer v0.9 illustrious-000058.safetensors`→`dracaene sunbringer`（小挽昼）。表现 **50 键 / 导出 44 条**（其中 8 条显式空串）。实测 `resolve('lora','大挽昼')`、`resolve('lora','小挽昼')` 都能落到文件，真画一张正向开头就是 `eldreda sunbringer, 1girl, ...`。
    **作品名当角色名（2026-12-06 修）**：`derive_cn` 原来按**第一个 `|`** 切 Civitai 名——「绝区零 | 大挽昼·艾尔妲·挽昼 | Zenless Zone Zero | Eldreda Sunbringer」切完只剩「绝区零」，于是写进 `lora-cn.json` 的是 `角色·绝区零（绝区零）`，控制台那张卡看着就是「识别不出来」。现在 `pick_civ_name()` 逐段过筛：跳过作品名段 → 优先带中文的段 → 都不行才退回第一段。坏条目已手工改成 `角色·大挽昼·艾尔妲·挽昼（绝区零）`，全表复查 `角色·X（X）` 形坏条目 0 条。
  - **群友外号对照表（控制台可视化，2026-12-04 加）**：`state/member-aliases.json` 一直是外号的事实源（`{aliases:[{name,alias,note,at}]}`，`name` = 群里显示的名字），写入接口 `POST /api/socialV2/alias`（`{action:'list'}` / `{action:'remove',name}` / `{name,alias,note}` upsert），每轮唤醒由 `memberAliasHintV2` 注入。现在控制台多了「聊天行为 → 群友外号」一页：表格逐行可改名字/外号/备注并保存（改名走一次原子写入，保留作用域和锁定标记，同作用域重名时拒绝）、删除、新增、搜索、复制 JSON；填群号点「拉群成员」会用 `/api/socialV2/group-members?key=group:<号>` 拉成员，按群名片/昵称/QQ 三路对上后显示头像（`q1.qlogo.cn`）和 QQ 号，没对上显示 `?`。**这条表只改数据不改逻辑**，保存即生效、不需要重启桥接。
    2026-12-04 二次完善：名字输入框挂 `maMemberList` datalist（拉过群成员后一点就能选，避免手打对不上）；每行带「已匹配 / 未匹配 / 重名 ×N」徽标；群成员缓存在 localStorage（`maMembers`），刷新页面不用重拉；支持按更新时间/按名字排序、下载 JSON、导入 JSON（同名覆盖，逐条上报成功/失败）。
    2026-12-04 三次完善·按群作用域：条目新增可选字段 `group`（纯数字群号），缺省＝全局。`upsertMemberAlias(name, alias, note, group)` 按 **name + group** 判重（同一个人在不同群可以有不同叫法，不再互相覆盖）；`POST /api/socialV2/alias` 支持 `group`，`remove` 带 `group` 只删那一条、不带则按名字全删（旧调用方语义不变）；**`memberAliasHintV2(key)` 只能靠 key 判群**：`group:<号>` 的会话只注入「本群 + 全局」，主人的私聊与控制台可看全表，其他私聊只看全局，行长尾标 `［只在群里这么叫］`。控制台群号框改名为「作用域」：留空＝写全局，填群号＝只写本群；每行标出「全局 / 群 xxxxx」，多叫法按 `/ 、 , ;` 拆成可点即复制的标签，统计条分列「全局 N / 本群 N」。**同时修了一个可观测性缺口**：删除原来不打日志，导致「条目怎么没了」无从追查（本轮真丢过一条「爸爸（主人）→牛哥」，靠 14:45 的写入日志才查出是 QQ 侧在改表），现在 remove 也打 `[外号] 删除 X（剩 N 条）`。
        **四次完善·锁定与自动刷新（2026-12-04）**：①**条目锁定** `locked: true`——只允许控制台（无 `x-agent-token`）设置/解除，锁住的条目**智能体改写、删除都会被 403 挡掉**并打 `[外号] 拒绝智能体删除锁定条目 X`；控制台改写和改名时都会保留锁定标记。起因：`爸爸（主人）→牛哥` 这条被删过两次（`14:51:02 写入 → 14:59:45 删除`）。**注意别把归因搞错**：`/api/socialV2/alias` 当时在 `src/` 里**没有任何调用方**（她也没有外号工具），所以那几次改动来自控制台页面本身（主人自己在页面上点的/改的），不是智能体。锁定照做是因为她**从现在起**真的能写这张表（见下一条），锁是给未来兜底的。②**页面 20 秒自动刷新**：她在 QQ 侧改表控制台能跟上（实测外部写入 20 秒内自己出现），但**有未保存编辑 / 光标在输入框 / 正开着新增行时跳过**，不会把正在打的字冲掉；另有「刷新」按钮手动拉。③**200 条上限不再静默**：`saveMemberAliases` 超限时打 `[外号] 超出 200 条上限，丢弃最旧的未锁定条目 N 条（名字…）`；控制台统计条在 >60 条时提示「提示词只带最近 60 条」、>180 条标红提示就要丢最旧。④控制台输入框加 `maxlength`（名字/外号 40、备注 80），不再让服务端偷偷截断。
    **五次完善·她可以自己记外号（2026-12-04）**：新增 MCP 工具 **`qq_alias_remember`**（`src/mcp-snowluma-safe.js`，映射 `aliasRemember`，默认开、控制台可关）。这不是给她一个后门，是给她一条**带四道闸**的路：①必须带会话 `key`，缺了 400；②令牌必须与 key 匹配（`agentTokenOk`），否则 403；③**作用域由 key 反推**（`group:<号>` 只能写那个群），它自报的 `group` 一律忽略，跨群写不了。只有主人的私聊可以写全局。写入回执只带本次条目；④限频 `allowAliasWrite`（每分钟 2 条、每小时 8 条，超了 429），因为外号会原样进提示词，不设限就是一个刷自己上下文的入口。另加：工具未启用时 403；锁定条目智能体删不掉（同群实测 403 `这条外号被主人锁定`，控制台删 200）；智能体改写锁定条目也返回 403。超出容量时，智能体只可淘汰本作用域内未锁定的旧条目。提示词侧在 `memberAliasHintV2` 的输出尾部加了使用规矩：「有人明确说『以后叫你X』或当面确认了某人的外号就记一条，只记被明确说过的，别凭猜」。控制台「二代仿真」页的工具开关里能看到 `自己记群友外号（qq_alias_remember）`。
    **头像必须走同源代理（2026-12-04 查出的真 bug）**：控制台 CSP 是 `default-src 'self'` 且没有 `img-src`，所以页面里 `<img src="https://q1.qlogo.cn/g?b=qq&nk=...">` **一张都不会显示**——实测 `naturalWidth` 恒为 0、`complete=true` 但 broken 3/3，而 curl 打同一个地址是 200 4KB JPEG。之前截图里那圈灰看着像头像，其实一直是破图。修法是在桥接加 `GET /api/avatar?qq=<纯数字>&s=100`：服务端代取 qlogo 再同源转出，内存缓存 500 条 / 7 天，取不到返回 404 让页面走 `onerror` 占位。两条硬约束：①`<img>` 发不了自定义头，所以这条路由**必须从控制台令牌鉴权里放行**（`isAvatarProxy`），否则恒 401；②安全边界只到「5-12 位纯数字 QQ + 只打 qlogo 一个域」，不接受任意 URL，别拿它当通用代理用。改完实测 3/3 loaded 100x100。
  - **三张表的键始终用 basename**，文件搬进子目录不用改任何表。
  - 踩过的坑：`src/bridge.js` 的 `/api/loras/list` 和 `tools/lora_sync.py` 原来只 `readdir` 一层，分子目录后会一条都看不见，现已改成递归；桥接输出子目录路径必须用系统分隔符（`角色\鸣潮\x.safetensors`），用正斜杠传给 ComfyUI 会报 `Value not in list`。

**底模分工（2026-11-30 更新）**：
- **文生图默认光辉 `waiIllustriousSDXL_v170`**——大肥鱼本人、二次元角色。
- **图生图（传 `--image` / MCP 传 image）默认千问 qwen21**（主人 2026-11-30 明确「图生图默认用千问，不要用光辉」）。不给 `--base` 时自动 `base=qwen21 + edit_mode=restyle`；千问改图必须带 edit_mode（outfit/pose/restyle）。
- **例外仍走光辉**：显式 `--base illustrious`、带 `--denoise`（SDXL img2img）、`--controlnet`/`--cn-image`（千问不支持 ControlNet）、`--ckpt`。
**qwen21 不要删**——云端 dashscope 遇露骨词必 400 被绿网拦，写实又要尺度只剩本地这条。

**千问一律不用 hires（2026-12-03 主人定，写实也一样）**：`comfy_flow.py` 现在收到 `--hires` 会直接忽略并打印 `[hires] 千问不用二次采样`——它的画风靠**直出大尺寸**，二次采样只会把发丝和皮肤糊成块。要更大就改 `--size`，定稿档 `1024x1536`（尺寸已不参与自检判分，选竖版只为构图）。**upscale 同理（2026-12-09 对齐）**：MCP 在千问下直接不传 `--upscale`，回执写「upscale 对千问无效」；以前注入文案说它「真生效」，是文案错了，已改。
**别把 2048 当目标（2026-12-09 实测）**：同 prompt，1360x2048（约 2.8MP）技术分只有 **75.2**，低于 85 线要重画；1024x1536 / 832x1216 都是 100。超过约 2MP 工具会打 `[尺寸]` 警告。`MAX_SIDE=2048` 是「能画到」不是「该画到」。

**千问默认画幅 1024×1536（2026-12-03 改）**：原来是 `PROFILES["qwen21"]["size"]=(1024,1024)` 的方图，人像压扁、脸占比过大；现在兜底改竖版 `1024x1536`，显式 `--size` 仍优先。**光辉默认 `896x1216` + hires ×1.68 → 输出 1504×2040**（`draw_hq2.py` 的 `--size/--hires-scale/--hires-denoise/--hires-steps` 默认值）。
**千问的尺寸天花板是 2048 长边**（`comfy_flow` 的 `MAX_SIDE`）：请求 1440x2160 实测被压成 1360x2048。桥接发图上限 2560，所以 2048 的图发群不会被缩。4K 画不出也发不出，别折腾。

**没有角色 LoRA 的角色用哪条线（2026-12-02 实测）**：千问。同 prompt 同 seed 画芙宁娜，千问自己就补出了她的**礼帽、蓝宝石项圈、蓝白荷叶边裙**，解剖也更自然；光辉那张服饰跑成女仆装、右手五指粘连。代价是千问出的是**半写实厚涂**，要纯日系赛璐璐线条还是光辉。所以：**角色认得准 → 千问；要二次元画风 → 光辉 + 写全特征 + 多跑几张挑**。

## 群聊上下文

群聊先分清发送人和收件人。问句和概率只触发看群，定向给别人的消息保留在上下文中；同一人的紧邻短补句可继承「对别人说」的上下文，但不能当成点名大肥鱼。明确拒绝回复（例如「我没问你」「别回了」）不唤醒。补看快照区分全队列最新时间和当前批次时间范围。群聊文字发送若返回 `qq_context_changed`，整批尚未发送，按回执补读再决定是否重写。回归用 `node scripts/test-group-context.mjs` 与 `node scripts/test-catchup-wake.mjs`。

## 梗百科与工具名对账（2026-12-07 主人定：补一个梗百科，其余清掉）

**梗百科不再靠第三方插件。** 原来提示词教她调 `search_meme_wiki` / `advanced_search`，两个都是幽灵：
前者是 `dsh-memewiki` 插件注册的裸名，那插件换机后从没装过；后者属 DSH 内置搜索插件，2026-11-26 就随
`tool-web` 一并删了。白名单（`SAFE_EXACT`）里还躺着 `platform_search` / `multi_search` /
`video_search` / `domain_search` / `research` / `mnemon_*` / `win_bash` —— **允许一个不存在的名字不会报错、
也不会提醒**，这就是"说明书和器械对不上"却没人发现的根因。

现在：

- 词库 = `state/memewiki/memes.db`（`src/meme-wiki.js`，SQLite，`node:sqlite`，**首次调用自动建表**）。
  `QQB_MEMEWIKI_DB` 可改路径；老机器上若还有 `~/.dsh/plugins/dsh-memewiki/data/memes.db`，建库时会整份复制过来。
  旧账号（`C:\Users\TaiNiu`）那份拿不到了，但词条有公开源：2026-12-07 从 GitHub `thawline/dsh-memewiki` 的 `data/memes.db`
  导入 **6792 条**（`node scripts/meme-import-seed.mjs <外部 memes.db> [--apply]`，按 title 去重、不覆盖本地），
  再补 32 条常用缩写（`scripts/meme-seed-common.mjs --apply`）、回填 822 条别名（`scripts/meme-alias-backfill.mjs --apply`），
  现库 **6824 条 / 877 条带别名**（17MB）。旧库的 `~/.dsh/plugins/dsh-memewiki/data/memes.db` 建库时仍会整份复制过来（如果哪天有了）。
- **控制台「梗词库」页**（2026-12-07 加）：`GET/POST /api/memewiki`、`GET /api/memewiki/miss`，支持搜索分页、写入、删除、看缺口；数据仍只有 `state/memewiki/memes.db` 一个文件。
- **梗词预查**（2026-12-07 加，替代插件的 pre-fetch）：`src/meme-wiki.js` 的 `memePrefetchText()` 在投递唤醒前看最新一条未读——仅把完整标题或唯一别名匹配作为候选释义。模糊搜索留给主动查词。调试开 `QQB_MEME_PREFETCH_DEBUG=1` 看日志。
- **上游同步**：`node scripts/meme-sync-upstream.mjs [--apply]` 拉 `thawline/dsh-memewiki` 的 `data/memes.db` 增量并库（按 title 去重，只增不改），记录写 `state/memewiki/upstream.json`。
- 工具 = `qq_meme_search` / `qq_meme_add`（`src/mcp-snowluma-safe.js` 注册，走 `mcp__snowluma__` 前缀，
  白名单天然放行）。它们只碰本地 SQLite：不联网、不起进程、不跨会话。
- 提示词三处已改真名：`bridge.js` 的 ① qq_meme_search → ② qq_slang_query → ③ mcp__web-search-safe__web_search
  阶梯（条数由 `countMemeWiki()` 动态渲染，库空就说"本地词库"，不再硬吹 6668 条）、`qq-chat-v2` 预设第 78 行、
  `scripts/check-meme-order.mjs` 的守卫断言。
- 白名单清空：`lean7`（群聊，2026-12-12 由 lean6 换名而来）与 `fullpower`（主人私聊）两份的 **SAFE_EXACT** 都摘掉了上面那批死名；
  `win_bash` 只从 `lean7` 的 **KEEP_LOCAL** 摘除（宿主只有 pwsh/bash），两份守卫的**危险名单**里仍保留它
  （那属于"该隐藏的"，不是白名单）；`test-preset-local-tools.mjs` 的 `KEPT_BY_LEAN` 同步去掉。
  `lean5` 是历史副本、运行时没人引用，未动。
- 测例同步：`SIMULATION_PRESETS` / `test-audit-setup-guards` 里的一代 `qq-chat` 已删，名单收成 `qq-chat-v2`
  （否则整组断言因"preset 目录不存在"直接红，与守卫无关）；`tally-tools` 的查梗计数改看 `qq_meme_search`。
- **生效条件**：`bridge.js` 与 MCP 改动要重启桥接；预设改动要新开会话（旧会话在装配时就定了工具面）。

### 工具瘦身第一刀（2026-12-07，主人定「语音默认全关，等调用的时候再起」）

- **语音/唱歌/ASMR 整组默认关闭**：`socialV2.tools.sendVoice=false`，11 个工具（send/list/voice_*/sing/asmr_*/listen）
  在 `server.tool` 统一注册点直接**不注册**（收回 ~6.8K 字 schema）。要开：控制台开关或改 `sendVoice: true` + 重启桥接；
  TTS clone 服务（15080）本来就**按需懒启动**（`voice-ensure.js`），探测到 DOWN 是正常状态，不是故障。
  预设第 50 行文案随之改口（"这一组默认关闭…开启后才出现 qq_send_voice/qq_list_voices"），
  `test-qq-preset-contract` 的断言同步改。
- **`comfy_draw` 描述减肥**：1,882 → 1,041 字（参数速查照旧要求先去读 `docs/DRAW-SDXL.md`，禁忌保留），
  参数细节留在各 `.describe()`，不再在 description 里抄第二份。
- **`state/tool-calls.jsonl` 补 `ts`**（ISO 时间）：以后才能按时间窗口统计"哪个工具N天没用过"。
- **口径纠正（别引用旧数）**：schema 开销只能算 description + `.describe()`，**87 个 MCP 工具 ≈ 50,285 字 ≈ 2.3 万 token/请求**。
  早期把 handler 代码一起算进去得出的"142K 字 / 6.5 万 token"是错的。
### 工具瘦身第二刀（2026-12-07，同日继续）

- **删掉 3 个死工具**（`src/mcp-snowluma-safe.js`，65 → 62）：`qq_send_group_message` /
  `qq_send_private_message`（prompt 早叫别用的旧接口）、`qq_browse`（0 次调用，`qq_read_page` 够用）。
  预设里那句「……是旧接口，二代统一用上面的工具」一并删掉（工具都不在了，还教她别用就是纯噪声）。
  桥接 HTTP 端点保留，老脚本调用不受影响。
- **卸载 `mcp-snowluma-host` 整个 MCP**：它只为 `snowluma_status` 一个工具单开一个 node 进程（722 字 + 1 进程）。
  探活已由 `qq_status` / `qq_selfcheck` 覆盖。两份预设的行已删，`build-agent-preset-patches.mjs` 的
  必选行清单同步去掉（否则构建直接报「行列表缺少 mcp-snowluma-host」）；`src/mcp-host-server.js` 文件保留，
  冒烟/脚本仍可单独起它。`src/mcp-snowluma-host` 的 guard 前缀留着（无害）。
- **出图工具 2026-12-12 恢复（主人要求「群聊加上云端生图」）**：`generate_image` / `generate_images` / `edit_image`
  已回到 `lean7` 的 SAFE_EXACT（`isKept` 连带保留，注册期不会被 deny 补集摘掉）；`find_inspiration` 也一并放行（只读内置灵感库；实测它已进 schema，不放行就是「看得见、一调就拒」的坑）。
  通道由 profile 的 `image-gen` 行决定（当前 `openai-compat`，`https://api.thatgfsj.xyz/v1`，`gpt-image-2.6`），
  **只在本地 ComfyUI 画不出来时兜底**；默认路线仍是 `mcp__comfy__` 的 `comfy_draw`（带本地质量闸）。
  **换名真因（2026-12-12 实测）**：只改 `lean6` 文件不生效——DSH 进程按 URL 缓存 ESM 模块，`agentPresets/read` 也返回启动时读到的旧 preset 行（仍指向 lean6），新会话实际仍跑旧守卫、实调直接报「不在名单内」。所以按仓库规矩换名为 `lean7`，**并且 preset registry 是 DSH 启动时载入的，要重启 DSH 才认新行**；桥接重启只换运行期提示词，换不了守卫代码。
- **当前口径**：源码里 81 个工具、schema 46,497 字；语音 11 个默认不注册，**实际到手 ≈ 39.6K 字 ≈ 1.8 万 token/请求**
  （第一刀之前是 87 个 / 50,285 字 / 实到约 43.4K）。
- **没动但知道死着的**：`compress` / `decompress` / `search_context` / `acp_*`（billion-context 注册，
  QQ 预设没挂那个插件，白名单里是空转）——它们不在 schema 里，也吃不到 token，留着只是名单噪声。

### 语音链路重构（2026-12-08，主人要求「全部开工优化好」）

一句话：**说话走 [voice:] 标记 + 后台队列；唱歌走 [sing:] 标记；工具组继续默认关**。开关语义没变（sendVoice=false = 11 个工具不注册），变的是「她开口不再依赖工具」。

- **异步出站队列**（`src/bridge.js` 的 `voiceOutbox`）：正文发完立即返回，语音条在后台串行补发（并发 1，防 8G 卡互踩）。原来合成 + 三道自检（ASR/声纹/MOS 各起一个 python）串在 `onebotSend` 里，冷启动 35 秒也堵在响应路径上。语音-only（没有正文）那条仍同步，因为它要回执。
- **唱歌队列**（`singOutbox`）：`[sing:歌名或链接]` 独立串行，一首歌几分钟不堵说话；开唱先发一句「在录了」，每段 ≤60 秒依次发，整首共用一次额度。
- **预热**：`thisRoundWantsVoiceV2` 命中「想听她说/唱」就 `ensureCloneService` 不 await 地踢一脚，35 秒冷启动藏进打字时间窗（60 秒节流）。
- **自检分级**（`socialV2.voice.tts.review.reviewMode`）：默认嗓子 + 语速 2~6.2 字/秒 → 跳过声纹与 MOS（各起一个 python 是延迟大头）；非默认嗓子 / 语速可疑 / `reviewMode: "full"` → 全跑。缓存命中不再重跑完整 `reviewOne`，只做 ffmpeg 时长 ≥0.4s 抽查。
- **降级可见**：克隆失败回退 edge 时打 `[voice] ⚠ 降级为 edge 通用音色（原因）`，并在回执与 `voice-stats.jsonl` 留痕，不再静默换嗓。
- **短句不随情绪重算**：`COMMON_VOICE_PHRASES` 里的短句在缓存指纹里忽略 moodBias，避免每换情绪档就把「嗯」「好呀」重合成一遍；队列跑空且 TTS 仍热（10 分钟内合成过）时顺手补热 12 句常用语（30 分钟节流，**绝不为此唤醒服务**）。
- **标记参数**：`[voice:sweet:文本]` 指定音色档（daily/sweet/spicy/explain）、`[voice:ja:文本]` 指定语种（zh/ja/en），可叠加写成 `[voice:sweet:ja:文本]`；只有白名单词才当参数，其余整段照旧念。
- **优雅停 + GPU 租约**（`src/voice-ensure.js`）：唱歌前走 `stopCloneServiceGraceful`（先 `POST /control {"command":"exit"}`，6 秒不退才硬杀）；`state/gpu-lease.json` 记 holder（tts/sing），唱歌期间 `ensureCloneService` 等它让位（最多 90 秒），`singing.js` 的 finally 释放。
- **TTS 不常驻（2026-12-08 主人要求）**：空闲回收从 `scripts/gsv-idle.mjs`（常驻 node 守护、每 60 秒 tick、默认 5 分钟）**搬进桥接进程**——`armVoiceIdleStop()` 每次 `touchVoiceService` 重排计时，默认 **2 分钟**没人用就 `stopCloneServiceGraceful` 优雅停 api_v2；阈值读 `socialV2.voice.tts.idleStopMinutes`（0.5~60，config 已显式写 2）。`scripts/start-all.mjs` 不再拉起 gsv-idle（脚本保留给手动/兜底，常驻进程少一个）。判据抽成纯函数 `shouldReapVoiceService()`，`scripts/test-voice-idle.mjs` 11 条用例覆盖阈值边界/心跳缺失不误杀/到点真调用回收（注入依赖）。`touchVoiceService` 里自动 arm，所以 ensure 刚起服务就开始计时，不会出现「拉起来就没人管」。
  **三处兜底（2026-12-08 主人问「回收都生效吗」后补，全部实测）**：①**桥接启动自检** `reconcileVoiceState()`（`main()` 开头调用）——端口不在听却还挂着 `state/gpu-lease.json` → 当场清掉（否则唱歌要白等租约 90 秒）；在听 → 重新排计时。②**心跳缺失兜底**——原来 `at=0` 直接 return，心跳文件被清就等于服务永久占 2.5GB；现在给 15 分钟宽限（`NO_HEARTBEAT_GRACE_MS`），过了按「端口在听但长期无记录」回收，心跳一回来立刻清零。③**guard 看门狗** `ttsWatchdog()`（每 15 秒 tick 里跑）——当时的回收定时器活在桥接进程里，桥接/guard 一挂就丢（11:27 那次就是这么丢的，留下 stale 租约）；现在守护侧接管：15080 在听 + 心跳超 5 分钟 → `taskkill /T /F` 并删租约；端口不在听但租约还在 → 直接清。实测记录：`13:14:23 [tts] 启动自检：15080 没在听，清掉残留租约（holder=tts）`、`13:21:29 [guard] [tts] 看门狗停掉 api_v2 pid=4656（空闲 6 分钟）`（端口归零、租约删除）。`scripts/test-voice-idle.mjs` 扩到 **14 条**（新增启动自检两种分支 + 无心跳宽限期过后才回收）。**测试方法注意**：用 `run_code`/后台 job 起 TTS 会被宿主的进程树清理解掉（`child.unref()` 也挡不住），想验证长命服务必须走桥接自己的 spawn。
  **审计后修订**：桥接、守护和精简控制台统一采用配置的语音端口与空闲阈值。有效的唱歌租约阻止语音服务抢占显存，也不会被 TTS 停止或启动对账清掉。
  **2026-12-08 真实场景实测**（主人在 QQ 私聊说了句想听语音）：`[voice] 预热完成（intent）` → 冷启动后合成 31 字 → `自检通过 合格 98 分｜人声 7.3 秒 / 总长 9.5 秒` → `深度复核 跳过(默认嗓子且语速正常)`（分级生效）→ `已发送标记语音 c1e2fe38ce22943d.wav`，`voice-stats.jsonl` 记 `degraded:null, cached:false, ok:true`；**1 分 47 秒后 `gsv-lazy.log` 打出 `空闲 2 分钟回收，强制结束`，15080 归零**。注意那条是「只有 `[voice:]` 没正文」，走的是同步 inline 分支（要回执），所以 `outbox.done` 仍是 0 —— 队列路径要靠「正文+语音」同时出现才算走过。另外实测 `POST /control` 被回 405，已改成 **GET `/control?command=exit` 优先**；旧写法会一律落到硬杀。
- **空语音条 bug（2026-12-08 主人当场发现「语音什么内容都没有」）**：新加的直发路径 `sendVoiceDirectV2` 把 `audio/tts/x.wav` 这种**相对路径**塞进 record 段的 `file`，OneBot 进程按**它自己的 CWD** 解析 → 找不到文件 → 发出一条**空语音气泡**；而桥接本地的 `inspectAudio` 因为自己的 CWD 正确，一路显示「已发送」。老路径 `sendVoiceV2` 过了 `processAudioVolume` 才拿到绝对路径，所以只有这条新路径漏了。修法：新增 `absoluteVoicePath()`（raw → ROOT/raw → ROOT/audio/raw 三档探测），record 段一律用绝对路径，日志也打绝对路径便于排查。**教训：跨进程传文件路径必须绝对化，本地校验通过不等于对端能拿到。**
- **观测**：`state/voice-stats.jsonl` 记 send/sing/prewarm 事件（字数、缓存、降级、耗时、成败）；`GET /api/voice/stats` 返回队列积压 + 最近 50 条。
- **文案已改口**：两份预设的语音行改为「标记法常开 + 工具组看不见是正常状态」；`bridge.js` 的 `VOICE_HOOK_LINE_V2` 与 `voiceLine` 新增 `sendVoice=false` 分支（不再教她调不存在的 `qq_voice_*` / `qq_sing_song`）。`test-qq-preset-contract.mjs` 的断言同步换成新关键词。
- **没做的（诚实记账）**：原计划「三个自检合并成一个常驻 python 进程」没落地——每个检查依赖不同的模型加载方式，合并要重写 `scripts/*.py`，风险大于收益；用「分级 + 缓存轻量检查」拿到了主要延迟收益。
- **可测性（2026-12-08 补）**：标记解析抽到 `src/voice-marks.js`、出站队列抽到 `src/voice-outbox.js`（依赖注入），`node scripts/test-voice-chain.mjs` 有 12 条用例（标记语法/白名单参数/空标记/200 字上限/入队上限/串行并发=1/失败不中断/空入队/meta 透传）。这轮它当场抓出三个真 bug：只写空格的标记会入队并触发一次无意义冷启动；`[voice:]` 空标记原来不被剥掉、会原样发进群；`enqueue` 返回「队列剩余长度」导致回执数字被已出队的第一条吃掉。
### 控制台（小肥鱼）2026-12-08 体检与加固

- **两个控制台，别混**：`7799` 是 `scripts/console-ui.mjs` 的精简版（只有 4 条路由：整页 / `/api/state` / `/api/logs` / `/api/action` 重启-启动-停止，由计划任务 `QQBridge-Console` 拉起）；`3100` 是桥接内置的**完整控制台**（`public/console.html` 455KB，145 条精确路由 + 10 个前缀）。只双击 `start-console.vbs` 会进精简版，看着像"功能丢了"。
- **vbs 已改优先开完整版**：先探 `3100`，**200 或 401 都算活着**（401 只是要令牌，页面自己 prompt 并存 localStorage），通了直接开；桥接没起来才回落 7799 并尝试拉起计划任务。
- **前端 `api()` 加固**：原来 `return res.json()`，桥接抛错返回非 JSON 时界面只剩一行 `Unexpected token '<'`；现在先 text→JSON，非 2xx 统一返回 `{ok:false, error:'HTTP xxx：服务端原话'}`，**调用方原有的 `data.ok` 判断继续有效**（不改控制流，只换可读性）。`apiRead()` 本来就做得完整（超时/401 重试/!res.ok 抛错），没动。
- **两处裸 `fetch` 收拢到 `api()`**：`loadLoraRoles` 的 `typeof api === 'function'` 兼容分支（永远为真，纯噪声）、`/api/loras/trigger` 的 `fetch().then(r=>r.json())`（401 时会解析失败，只提示"Unexpected token"）。
- **实测结论（当天）**：3100 的 29 个读接口 **24×200**，其余 5 个是缺参数或 POST-only（`tokens/turns`、`social/state` 只收 POST；`socialV2/state`、`socialV2/memory` 缺 `?key=`；`avatar` 缺 `?qq=`）——**无 5xx、无超时**。前端 79 个路径 vs 后端 145 路由，**幽灵端点 0 个**（`/api/slang/` 只是模板前缀，展开的 clear/extract/research/batch-* 全在）。`POST /api/voice/send` 空 body 回 400"target 格式应为…"、7799 `/api/action` 空 body 回 400"未知动作"，兜底正常。
- **注意**：`sendVoice:false` 只关 MCP 工具注册，**控制台的 `/api/voice/send` 没被关**（实测 400 而非 403），手动发语音照旧可用。
- **没测的**：所有有副作用的 POST（`/api/mode`、`/api/roles/create`、`/api/workspace/reset`、`/api/services/restart-all`、`/api/slang/batch-*`）——留给 `node scripts/test-console-operations.mjs`。
- **「空闲管家没在跑」是假警报（2026-12-08 主人问出来后修）**：`console-ui.mjs` 原来按 `proc.idle`（`gsv-idle.mjs` 进程数）判卡片，0 个就写 **"没在跑！语音服务将永不被回收，显存会一直被占"** 并标红；面板还照抄 `state/gsv-idle.log`。可回收早就搬进桥接了，那个常驻守护退役、日志不再更新 → 面板永远是「—」，看着就像整条链没生效。现在：**卡片看真正干活的两个**（`proc.bridge` → 「桥接内置」ok；桥接没起但 `proc.guard` 在 → 守护按同一空闲阈值接管；两个都没有才判 bad），**面板现场合成**：生效阈值（读 config 的 `idleStopMinutes`）+ 兜底策略 + 最近心跳（`state/gsv-lastuse.json` 距今多久）+ GPU 租约（`state/gpu-lease.json` 被谁占）+ 旧管家日志**仅作对照并标注「退役」**。改完重启了 7799（`schtasks /run /tn QQBridge-Console`），实测 `/api/logs` 返回上面那几行。**教训：机制搬家后，老面板的判据必须一起搬，否则它会把「正常退役」报成「故障+显存泄漏」。**
- **7799 页面性能（2026-12-08 主人要求专项优化后）**：体检发现 `/api/state` 实测 **1.42~1.51 秒/次**，而前端 **每 3 秒**就拉一次——等于半个 CPU 核常年耗在状态面板上。根因四个，全部已修：
  ① **每次刷新 spawn 三个进程**：两次 `Get-CimInstance Win32_Process` 全表扫（一次算进程数、一次算最早 PID）+ 一次 `nvidia-smi`。现在 `psJson` 带 **8 秒缓存 + 单飞**（并发共享同一 pending），`getVram` 同样缓存；桥接的 `/api/status`（4 秒）/`/api/selfcheck`（30 秒，它要跑完整套探测）/`get_login_info`（5 秒）也走 `fetchJsonCached`。`/api/action` 一进来就清全部缓存（动作会让进程和端口大变）。
  ② **`tailFile` 整文件读**：原来每次 `readFileSync` 整个日志再 split，而 `bridge-stdout.log` 已 2.4MB、`gsv-task.log` 2.8MB，日志只会更大。现在只读**尾部 128KB**（`statSync` + `readSync` 定位），并丢掉跨行截断的半个字。
  ③ **前端每 3 秒全量重建 13 张卡片**：选中文本被清、hover 闪、整块重排。现在 `setHtml()` 用元素上的 `_h` 记住上次 HTML，**一模一样就跳过**；日志同理走 `setLog()`。
  ④ **轮询不看可见性 + `Promise.all` 一起 reject**：现在前台 5 秒 / 后台 15 秒（`visibilitychange` 切回立刻补一次），日志读失败只留旧内容、不再拖垮整页状态。
  **实测对比**：`/api/state` 冷 **1.46s** → 热 **3~6ms**（命中缓存）；每 3 秒 3 个进程 → 8 秒最多 3 个；估算单核占用 50% → 约 17%。
  **第二轮（同日晚些时候，主人说「继续做优化」）**：加了**缓存预热**——服务自己每 15 秒强制真采一次（清缓存再采，不是"命中就跳过"，否则 TTL 边界会出现 8 秒空窗，实测就是这么漏出 1.34 秒的），启动后 2 秒再补一次；一分钟没人看就停。`PS_TTL` 从 8 秒拉到 **20 秒**（预热 15 秒 < TTL，缓存永不空窗）。`tailFile` 再加 **size+mtime 缓存**（日志不动就不读）。还加了 `/api/state?timing=1`（回传 `total/ps/fetch/vram` 分项耗时）和 `?fresh=1`（强制清缓存）两个诊断开关——**没这两个开关就会一直被浏览器轮询的缓存骗**，我第一轮就差点误判成"预热没生效"。
  **最终实测**：连续 42 秒采样 14 次（3 秒间隔），除服务刚起那一下 1.4 秒外**全部 3~7 毫秒**；`/api/logs` 3~9ms。单核占用从 50% 降到 **约 9%**（15 秒一次 1.4 秒真探测）。
  **还没做（诚实记账）**：①两次 `Get-CimInstance` 可以合并成一条 PowerShell 一次扫表同时出 count + firstPid（能把那 1.4 秒再砍一半，但要重写那段四层反斜杠转义的长脚本，风险大于收益，先留着）；②`setHtml` 对 cards 的命中率其实不高——「语音心跳」卡片里有 `N 秒前` 这种实时值，5 秒就变一次，所以整块 HTML 照样重建（成本约 1ms，不影响性能，但"选中文本被清"只在内容真不变时才不丢）；③移动端**其实已经适配**（`viewport` + 1200/900/1600 三个断点），上一轮我说"没做"是没查就写的，这里更正。
- **卡片排布重做（2026-12-08 主人说「界面布局有点丑」后）**：用 ego-browser 截 7799 实图才看清丑在哪——**12 张卡等权平铺，宽屏 4 列时最后一行孤零零一张；状态点被 `justify-between` 甩到卡片右上角，孤零零一个绿点像脏东西；卡片高度 213/185 参差不齐；名称和值挤在同一水平带，扫一眼分不清哪个是标题**。改法：
  ① **12 张拆成 3 组 × 4 张**（账号与链路 / 能力 / 守护与资源），每组一个小标题（前面一条粉橙渐变竖条），正好排满每一行、不留孤卡；
  ② **卡内改成纵向 flex**：`[状态点+名称 小灰] → [值 20px 黑] → [说明 小灰 2 行截断] → [拉起时间·启动耗时 11.5px 贴底]`，`margin-top:auto` 让底部那行贴底 → **同组卡片等高（实测统一 132px）、底部对齐**；
  ③ 状态点从右上角挪到**名称左边**（8px）；`.name` 必须显式 `justify-content:flex-start`，因为基础样里是 `space-between`（不覆盖就会把名称推到最右边，我第一版就踩了，截图里看着像标题跑丢）；
  ④ 组标题加 `padding-left:17px` 与卡片内文字左对齐（卡片 padding 18px），否则标题比正文左出一截；
  ⑤ 删掉外层那个多余的 `<h2>服务</h2>`（下面已有三个组标题，多一层纯占位）；
  ⑥ 顺手修「安全重启进度」表：停止/启动两列原来被挤到 20px，`was-down` 竖着断成两行把整行撑到 60px+，现在这三列 `white-space:nowrap`。
  **坑**：`<div class="grid" id="cards">` 自己带 `.grid` 类，往里面塞 `.cgroup` 会被当成网格项压成 112px 宽（实测 `grid-template-columns` 变成 `112.35px × 4`）；必须 `#cards{display:block}` 还原成普通块，分组靠内层 `.grid`。
  **数据**：卡片高度集合 `[213,185]` → `[132]`；重启表超高行 9 → 0；整页 3231 → 2726px。截图在 `.dispatch-tmp/console-now.png`（改前）与 `.dispatch-tmp/console-v5.png`（改后）。
- **控制台交互升级（2026-12-08 主人「再看看还有没有可以优化升级的地方」后）**：卡排完还剩三个真问题——**长表格全展开把页面撑到 3231px**、**只能干等轮询没法手动刷**、**异常只能靠左侧 3px 色条辨认**。这轮补的：
  ① **分区折叠**：`section.fold > h2` 点击折叠（标题前 ▾/▸，收起时标题后自动跟「（点击展开）」）。「安全重启进度」由 `renderRestart` 管——**进行中自动展开、结束后只在「进行中→结束」这一次切换时折叠**（用 `dataset.running` 记上一帧状态，用户手动展开后不会被下一轮刷新再收起来）。「接口指向」「健康检查」折叠状态写 **localStorage `qqb-console-folds`**，刷新页面不会弹回。`restartSec` 刻意不记忆（它是事件区不是常驻区）。
  ② **工具栏右侧加「立即刷新」「暂停」**（`button.ghost` 透明描边，视觉上是次要操作）：暂停后 `refresh()` 直接 `return`，`setInterval` 也清掉，按钮变「继续」并加 `.on` 橙色高亮。
  ③ **键盘快捷键**：`R` 立即刷新、`P` 暂停/继续（`input/textarea/select` 里打字不拦）。
  ④ **异常染色**：`.card.bad .val{color:var(--bad)}`、`.card.warn .val{color:var(--warn)}` —— 原来只有左侧色条，扫一眼抓不到。
  ⑤ 分区标题加 `border-bottom` 细线；`pre` 高度 210→150；健康检查行高 44→**32px**；`.bar` 里三个实心键 + 两个幽灵键高度统一 **37px**；`title` 旁加 🐟 favicon（data URI，不额外请求）。
  ⑥ 超宽屏（≥2200px）`body{max-width:2040px;margin:0 auto}` 居中，免得 2K/4K 全屏时内容贴左边长一条。
  **数据**：整页 **3231 → 1997px**（默认；再把「健康检查」收起是 1602px，-50%）。
  **量宽度别被截图骗**：ego-browser 的 `fullPage` 截图会把图幅拉到比视口宽（这次 2048 视口出 3095px 的图），看着像"右侧一大片空白"，实测 `innerWidth=2048 / bodyW=2038 / gridW=1978` 其实是铺满的。**判断布局是否铺满只能看 `getBoundingClientRect`，不能看截图空白。**
- **沙箱注意**：`node scripts/restart-all.mjs` 在受限沙箱里会 `spawn EPERM`（写 `state/restart-all.json.tmp` 被拒），改用 `Stop-Process -Id <bridgePid> -Force` 让 guard 5 秒后自动重拉即可。

### 控制台 7799 UI 升级（2026-12-14，苹果 HIG 口径）

- **只动皮，不动骨**：`scripts/console-ui.mjs` 里内联的模板全换了（style 块 + 顶栏 + 工具栏 + 折叠脚本 + 几处配色内联）。路由、`/api/state`、动作、轮询、重启进度那套逻辑一行没改。
- **视觉方向**：原来那套「粉橙毛玻璃 + 深色底被覆盖」换成语义色板（label/label-2/separator/accent/ok/warn/bad），**浅色 + 深色两套外观**（`@media (prefers-color-scheme: dark)` 自动跟随系统，没有应用内主题开关）。
- **毛玻璃回到该在的层**：只有吸顶工具栏（`.bar`，`sticky top:0` + `backdrop-filter`）用玻璃；卡片、表格、日志面板一律实心。按 HIG，Liquid Glass 属于「功能层」，内容层用标准材质——之前 12 张内容卡全叠 blur，层次糊成一片。另有 `prefers-reduced-transparency` / 不支持 backdrop-filter 的兜底。
- **对比度**（WCAG，逐值实测）：旧版 `--dim2 #8a7480` 4.29:1、内联蓝 `#4aa8ff` **2.52:1**、白字压粉 `#ec4899` 3.53:1、白字压绿 `#0f9d75` 3.44:1，四项都不到 4.5；新版次级文字 `#6a6a70` 5.37:1（表头底 `#f2f2f7` 上 4.82）、ok 4.52 起、accent 文字 4.70、主按钮白字 4.70。深色下 `#0a84ff` 配白字只有 3.65，所以主按钮单独用 `--accent-fill #0a6fd8`（4.91）。
- **键盘与读屏**：`:focus-visible` 补 2px 蓝环（旧版 `outline:none`，键盘根本找不到焦点）；折叠标题加 `role="button"` + `tabindex="0"` + Enter/空格 + `aria-expanded`，`renderRestart` 改完状态后调 `syncFoldAria()` 同步。
- **折叠键换库 `qqb-console-folds-v2`**：旧键是 `h2.textContent`，而健康检查标题后面跟着会变的结论（「· 关键项全部正常」），一变就等于换键，存的展开状态永远对不上。现在键取「标题纯文字」，并换新库——旧库里实测躺着 `{"健康检查":true}`，打开就是收起的，看不出哪一项不对。
- **密度与信号**：内容宽 1600 居中（原 2038 满屏拉伸，卡片 446px 宽一半是空的）；卡片 min-height 104、四列等高 121；整页 2262 → 2169。组标题「全部正常」chip 删掉（三组都挂等于没挂），只在有异常/注意时出现；自检表 10 行里 8 行是「非关键」→ 改成只标「关键」；工具栏右侧常显「更新于 hh:mm:ss」。
- **同日二次修订（v2，主人问「你确定苹果风格是这样吗」后）**：第一版拍得太「现代仪表盘」，三处不是苹果，已改——
  ① **emoji 当图标**：🐋 换成内联矢量 mark（`.mark` 22px，`fill:var(--accent)`，带一只 `fill:var(--bg)` 的眼睛）。HIG 的图标是 SF Symbols 那一路的矢量，emoji 是明显的"不像苹果"。
  ② **一屏十几圈描边**：页头/卡片/表格/离线横幅的 `border` 全删，改成「白卡落 `#f5f5f7` 灰底 + 负空间」，靠分组和留白分隔（`layout.md › Visual hierarchy`：group related items 用 negative space / container shapes / separator lines，不是给每块加框）。表格内部仍是发丝分隔线。
  ③ **字号没对齐系统文字样式**：原来 12/12.5/13/20 混排。现在直接用 `typography.md › Specifications › macOS built-in text styles` 的表：Caption 11 / Callout 12 / Body 13 / Title 3 15 / Title 2 17 / Title 1 22 / Large Title 26。整页结论（全部正常）从 13px 药丸升成 **Title 1 22px**（`layout.md`：按重要性排序，结论是主角），卡片数值 20→**26px/Large Title** + 负字距 -0.022em，正文 13。
  补三处收尾：分组标题去掉蓝色装饰竖条（强调只留卡片左侧 3px 状态轨这一处）；工具栏下边框换成 **scroll edge fade**（`layout.md › Visual hierarchy` 的 scroll edge effect，内容在工具栏下方淡出，不用硬线切）；`.tag.key` 去掉描边只留底色，静态卡片去掉 hover 高亮（不可点就不该有 hover）。
  **诚实边界**：HIG 是原生平台指南，这是网页，属于「原则翻译」；浏览器也给不出真正的 Liquid Glass（折射/透镜），`backdrop-filter` 只能近似。

- **色彩定稿（v3，主人「再优化一下色彩」后）**：从「苹果中性灰 + 单蓝」换成**暖中性 + 玫红强调 + 青绿 ok**，结构一行没动，只换 token——
  `--bg #f8f1f3`（暖白，白卡才浮得起来；先试过 `#fbf7f8`，卡和底只差 3 个色阶，糊成一片）、`--surface #fff`、`--surface-3 #f4edef`、`--sep rgba(72,42,55,.13)`（分隔线也带暖色）、`--label #1f1a1d` / `--label-2 #6b5f66`、
  强调 `--accent/fill #c2185b`（玫红，白字 **5.87:1**）、`--accent-press #a1134d`；状态 `--ok #127a63`（青绿 5.26，比草绿更贴玫红）、`--warn #9a5b00`（5.43）、`--bad #b3261e`（6.54，和玫红差 30° 色相 + 位置不同，不会混）。
  深色跟着换成暖黑：`--bg #0d0a0b`、`--surface #1c1819`、`--surface-3 #2a2426`，强调 `--accent #ff6b9d`、ok `#3ddc97`、bad `#ff6f61`，填充按钮两套都用 `#c2185b`（白字 5.87，深色底上也不发灰）。
  实测（WCAG）：次级文字 `#6b5f66` 对白 **6.08**、对页面底 5.2、对表头底 5.1；深色次级 `#a89aa1` 对 `#1c1819` **6.61**；深色 accent 6.9、ok 8.4、bad 5.6。
  **为什么不是纯灰**：旧版粉橙毛玻璃的暖意其实值得留，只是不该靠十层渐变去给——现在暖意来自底色 + 一种强调色，白卡落在暖白上会自己「亮」，既保住了她的辨识度，又没牺牲可读性。

- **动效（第三轮，主人「没有什么动效了吗」）**：原则是「只动有信息量的地方」，不做装饰性入场。
  ① **折叠真动画**：每个 `section.fold` 的非标题子节点在初始化时被 `wrapFolds` 包进 `.fbody > .finner`，靠 `grid-template-rows 1fr ↔ 0fr` 过渡 0.3s（原来 `collapsed > :not(h2){display:none}` 是瞬切，没有可插值的量）。实测收起中途 `gridTemplateRows 30.7px`、落定 `0px`、高度 0。**注意**：包裹必须在「恢复折叠状态」那段之前跑；`@media (max-width:900px)` 里 `.fold > .card` 已改成 `.fold .card`，否则包一层就失效。
  ② **首屏卡片错峰浮现** 0.44s `cubic-bezier(.32,.72,0,1)`，40ms 一档，用 `body:not(.booted)` 门控；数据落地 0.7 秒后挂 `.booted` 永久关掉——**不加这个门控，每 5 秒重建 DOM 会把入场动画一直重播**。实测：加载瞬间 `animationName=cardIn`、`.booted` 之后变 `none`。
  ③ **数值变了闪一下** 0.95s：`setHtml` 重建前先记 `.name → .val` 映射，重建后只给真变了的卡片加 `.flash`（卡片每 5 秒原地重建，不加这个根本看不出哪个数字动过）。
  ④ **整页结论变化轻弹** 0.46s，统一走 `setOverall()`，文字没变不播（原来三处直接写 `textContent`）。
  ⑤ 按钮 `:active` `scale(.97)` 120ms（base 的 transition 已补 transform）；「立即刷新」图标转一圈 0.62s；状态点换色 0.3s。
  ⑥ 全部动效被既有的 `@media (prefers-reduced-motion:reduce)` 里那条 `*{animation-duration:.001ms!important}` 清零，不用单独再写一遍。

- **真·液态玻璃（2026-12-14 第四轮，主人「我需要用真正的液态玻璃效果」）**：不是 `backdrop-filter: blur()`，是**几何折射**。
  ① 生成 64×64 位移贴图 PNG（Node 手写编码：IHDR + zlib deflate + CRC32，8.3KB，内联 data URI）：每像素 R 存 X 位移、G 存 Y 位移，128 是「不动」，位移量按 `d³` 从中心到边缘递增（中心静止、边缘最强）。
  ② SVG 滤镜 `#lgDist`：`feImage(位移图)` → `feGaussianBlur 7` → `feColorMatrix saturate 1.55` → `feDisplacementMap scale 26`（R→X、G→Y）。
  ③ 挂载写法**两条声明并排**：先 `backdrop-filter: saturate(180%) blur(20px)` 兜底，再 `backdrop-filter: url(#lgDist)`；不支持的浏览器把第二条整条丢弃，自动退回普通毛玻璃。**不要用 @supports 判断**——它只验证语法，Firefox 会「语法通过但渲染不出来」，兜底就失效了。
  ④ 用在两处功能层：吸顶工具栏 `.bar`（`--glass` .52）和 toast（`--glass-strong` .68，字要读得清所以更实）。镜面高光靠 `inset box-shadow` 上下亮线 + `.bar:before` 渐变。
  ⑤ 实测：计算值 `backdrop-filter: url("#lgDist")` 生效，工具栏 50px、toast 124×44 都能看到背景被折射。**边界**：只有 Chromium 系真折射（Chrome/Edge/ego-browser），Firefox 退回模糊；边缘轻微拉伸是位移贴图采样到元素外的物理结果，不是 bug（嫌夸张把 scale 26 调小）；`prefers-reduced-transparency` 仍会关掉玻璃。
- **ego-browser 空间收尾规矩（2026-12-14 定，主人当场发现）**：每轮浏览器活儿结束**必须** `await task.finish({ keep: [] })`，默认关干净；只有主人明确说「留着给我看」才 `keep`。**本轮踩的坑**：前面几轮截图一直写 `keep: ["p1"]`，等于每轮给主人留一个空间，攒了 11 个窗口。清理办法：`listTaskSpaces()` → 过滤 `createdBy === 'agent'` → `claimTaskSpace(id)` → `finish({ keep: [] })`；**user-owned 且带用户标签页的空间（id 0，7 个标签）关不掉也不该关**，那是主人自己的。注意：脚本不先 `taskSpace()` 就调 API 会报「task space is no longer assigned to the agent」硬停。

- **骨架重排（2026-12-14 第六轮，主人「不需要稳了」后）**：这轮终于不是换皮。
  - **12 张等权卡片 → 三行状态带**：每行一个组标签 + 若干「点 + 名称 + 数值」胶囊（实测 11 枚，3 行 112px）。完整卡片整体挪进「服务明细」折叠区（点开 12 张、512px），信息一条没删。
    **实现取巧但可靠**：`buildStrip()` 从已渲染的 `#cardsFull` DOM 反读卡片名/数值/状态生成胶囊，不另写一份数据，永远不会两套口径。
  - **默认折叠**：健康检查、服务明细、接口指向、启动日志、启动入口、桥接日志、语音唤醒记录、TTS 空闲回收全部 `class="fold collapsed"`；安全重启进度仍由 renderRestart 管。
  - **首屏放大**：h1 22→**32px**（clamp 26~32）、整页结论 22→**26px**、图标 22→30px、hero padding 22/26。
  - **整页高度 2192 → 1018px**（一屏装完，视口 1018）；展开服务明细后 1472px。
  - **坑（务必记住）**：卡片布局规则全挂在 id 上（`#cards .card`、`#cards .cgroup > .grid`、`#cards > .cgroup`、入场动画 `#cards .card:nth-child`），容器改名为 `#cardsFull` 后这些**一条都不再生效**——症状是卡片文字顶到左边（padding 没了）、网格塌掉。必须把 15 条规则一起改名；`setHtml` 里的 `id === '#cardsFull'` 判定（数值闪烁）同理。
  - **FOLD_KEY 换新库**（旧偏好会把新默认顶掉）：折叠默认值改了就得换 key，否则浏览器里存的 true/false 一直生效。
  - 状态带与资源条去重：显存在资源条已是一条带趋势线的进度条，胶囊里过滤掉，不重复。

- **⚠ 2026-12-14 纠正（主人「没感觉出液态玻璃」后实测）**：上面那条「真·液态玻璃／SVG 位移贴图」**不成立**，别照抄。
  - **实测方法**：把 `#lgDist` 里 `feDisplacementMap` 的 `scale` 从 **0 拉到 400**，同一位置截图**像素零变化** → Chromium 的 `backdrop-filter` **不执行 SVG 位移滤镜**（只有 blur/saturate 这类滤镜函数生效）。那 11KB 内联位移贴图从头到尾没起作用。
  - **所以旧说法里的"折射/透镜"是错的**：浏览器纯 CSS 做不出液态玻璃的几何折射。能做的只有毛玻璃 + 色偏 + 镜面边。
  - **为什么主人感觉不到（三个叠加原因）**：①实际只剩 `blur 7px`，比旧版 `blur 20px` 更轻；②玻璃面积从「12 张卡满屏」缩成「一个 52px 胶囊」，缩小约 10 倍；③拆骨架后整页一屏装完，吸顶条背后几乎没有内容经过。
  - **改法**：删掉 `backdrop-filter:url(#lgDist)`（无效声明），改 `saturate(200%) blur(16px)`；玻璃用**带色偏的渐变** + **conic-gradient + mask 抠出 1px 镜面边**（静止画面也能看出是玻璃）；工具条从吸顶改为 **fixed 底部悬浮胶囊**（永远压在内容上）；页面铺**三团极淡色雾**（radial-gradient，玻璃才有东西可透，页面也不再是纯白纸）；底部铺斜细纹当纹理。A/B 实测：关掉 backdrop-filter 能清楚读出背后的「启动日志 10:40:38」，开着就糊成一片。
  - **要真折射只有两条路**（都超出改 CSS 的量级）：①离屏把背景复制进玻璃再 `filter:url()`（JS，元素一多就卡）；②WebGL shader 采样背景（真做法，约 200 行 + 一层 canvas）。

- **操作**：改完必须重启 7799（模板是模块加载时定的）：`taskkill /PID <pid> /F` → `schtasks /run /tn QQBridge-Console`。拿 pid：`curl -s http://127.0.0.1:7799/api/state` 的 `console.pid`。
- **备份**：`scripts/console-ui.mjs.bak-20261214-1225`（整体重排样式前留的唯一一份）。截图对照在 `.dispatch-tmp/apple-ui/`（before.png / final-top.png / final-dark.png / final-scrolled.png）。

## 硬约束

- `refs/wardrobe/` 是软链（实际指向 `F:\ai\originals`，**在工作区外**），**不能直接当 `--image` / `--cn-image` 的路径**，否则报 `resolves outside the session workspace`。任何服装/姿势参考图都必须先 `tools/refs.py stage <ID>` 复制进 `refs/pick/`（工作区内）再喂。
- 命令行出图**一次只吃一张源图**。有第二张服装或姿势参考时先用 `refs.py compose` 拼版并传 `--paired-reference`。单图文字换装只传原图并写清新衣。
- 默认通道是**本地 ComfyUI**。只有本地没通（ComfyUI 没开 / 显存不够 / 超时）才退 `generate_image` 走云端（改图用 `edit_image`；provider 已由 profile 的 image-gen 行配好，别自己传），并在回复里说明换了通道。群聊会话 2026-12-12 起也能用这三个工具，但**只当兜底**：本地能出就不要走云端。
- 拼版 jpg 只用来挑选，别当出图参考（格子里多套衣服会串味）。
- **画大肥鱼本人时**，身份特征是加分项、不是硬门槛（蓝渐变卷发、蓝眼睛、女仆围裙鲸鱼刺绣、鲸尾、鲸鳍耳）；**写实档不许强求鲸鳍耳**——鳍耳压人类头骨会同时长出两对耳朵，默认按人类耳画，蓝发＋蓝眼到位就算她。画别的角色按那个角色自己的设定走，不许把她的特征当成统一要求塞进去。
- **备份纪律（2026-11-28 主人改规矩「别再弄一堆备份」）**：只在确实可能回滚的危险改动前留一份，命名 `<原名>.bak-YYYYMMDD-HHMM`（例：`config.json.bak-20261128-1747`）；同类只留最新一份，多余旧备份直接删。日常小改（注释、日志、参数、普通文档）改完验证通过即可，不备份。
- **负词不许压色情（2026-12-01 主人要求）**：hq2 与 comfy_flow 会从 negative 里自动剥离 pussy / labia / crotch / genital / vagina / clitoris / vulva / anus / nipple / penetration / covered pussy / no nudity 等压制色情的词，谁塞都剥掉。**要露就把这些写进正向 prompt**，negative 只留抗糊、抗多肢、抗水印这类质量词。
- **【总规矩·2026-12-03 主人定】以后任何改动都必须同步到大肥鱼那边**：她看不到我改的本地文件，只吃**运行期**那份。同步清单（缺一条就等于没改）：
  1. `docs/DRAW-*.md` —— 人看的说明书
  2. `AGENTS.md` —— 我自己的约束
  3. `src/bridge.js` 运行期注入 —— `buildPromptRecipeV2()`、3500 字画图规则块、`IMAGE_HOOK_LINE_V2`
  4. `src/mcp-comfy.js` —— 工具描述与每个参数的 `.describe()`（她按描述选参数）
  5. `dsh/agent-presets/{qq-chat-v2,qq-chat-v2-owner}/agent.cordis.yml` —— 两份预设正文（一代 `qq-chat` 已于 2026-12-06 删除，config 与代码默认值全部改指 v2），改完必须 `node scripts/build-agent-preset-patches.mjs` 重建，再 `--check` 确认不漂移
  6. 重启桥接（preset 在会话创建时装配，旧会话不会自动换）
  只改 1、2 就是本轮踩的坑：文档写"千问用中文/不用 hires"，她照旧英文+hires，因为她的世界里那两件事一直合法。
- **文案分层：单一权威，别三处抄同一句（2026-12-06 主人问「会不会重复浪费」后定）**：参数/返回值/工具用法只写 `src/mcp-comfy.js`；画图流程、本轮偏好、身份注入写 `bridge.js`（按 `thisRoundWantsImageV2` 按需注入，闲聊不占）；行为禁令与人格写三份预设（每轮都读，不依赖本轮画不画图）；完整说明书在 `docs/DRAW-*.md`（不进上下文，零成本）。同一句规则出现 ≥2 处就是漂移风险——改只改权威那处，别处最多留一句指针。上一轮实测："三处齐改"抄成八条规矩后，预设里还留着 12-05 已推翻的「必须挂解剖 LoRA」和 `11 块拼版`，正是重复导致的。实测去重后：bridge 注入 5,820→4,070 字（−30%）、qq-chat-v2 预设 2,960→2,144 字（−28%）、owner 2,907→2,158 字；（一代 qq-chat 预设已于 2026-12-06 按主人要求删除，只剩 qq-chat-v2 与 qq-chat-v2-owner 两份。）mcp 修掉两处错（`11 块`、OpenPose）并压掉 370 字。另有四条行为禁令（露点细节/年龄/真人参考/下模型）原本在 bridge 和预设各写一份，现已只留预设那份。
- **画图规则三处齐改（2026-12-03 主人问出问题后加）**：`docs/DRAW-*.md`、`AGENTS.md`、**`src/bridge.js` 的运行期注入**（`buildPromptRecipeV2()` 与 3500 字画图规则块）必须同时改。她每轮真正读的是 bridge.js 那份，文档要她主动去翻——**只改文档等于没改**，本轮就踩过：文档写"中文优先"，注入还写着"用英文 danbooru tag 打底"，她就一直写英文。
- **规划稿不进仓库**：要做多步改动的方案走 `exit_plan_mode`（正文只进会话记录，不落 md）。不要往 `docs/` 写「实施计划.md」这类文件——`docs/` 只放能长期查阅的文档，`docs/FOLDER_MAP.md` 除外它由脚本维护。

## 画图构思

全身角色定稿按 [参数速查表](docs/DRAW-SDXL.md#参数速查表2026-12-02-实测重写)，单次采样标试稿。等图超时按分册的任务编号核对原任务。按卡排除原服装的条件和全身复核见下文链接。

成人向只处理明确成年角色的非写实插画。角色卡按 [角色身份与服装分开](docs/DRAW-SDXL.md#角色身份与服装分开) 对照实际注入和角色外观，先查身份再加画质层。混龄、年龄不明和幼态形象不用于成人向。构图、背景串色和头饰上缘按 [成年角色插画](docs/DRAW-SDXL.md#成年角色插画) 复核，技术分不能证明身份或替代逐张核对。

光辉双人的姿势参考、身份复用、共用画风和分区时长见 [双人站位与共享道具](docs/DRAW-SDXL.md#双人站位与共享道具)。只用当前工具表支持的能力。已有姿势图不叠加递盒模板。[手部局部修复](docs/DRAW-SDXL.md#手部局部修复) 占一次出图和一次纠偏，保留原图，新图重新复核。

多人交接按画面站位绑定双方，分别核对递接方向和同一件道具的两个接触点。明确交接的待复核图看整图、CENTER 和 HAND 后再决定是否确认。换装区分单图文字与双参考，按目标对照衣物、袖口遮挡和未改区域。具体示例见两份绘图分册。

按本轮目标选构图，称呼大肥鱼不代表要画她。只要求写提示词时直接交付文字。运行期由 `src/draw-prompt.js` 选择指导，自检参数见 `comfy_draw`。人物持有、捧、递或接道具时，按人物自身左右写动作，并写清手与花茎、杯柄、伞柄等接触点。人物和复杂背景同框时，把主体轮廓与关键道具放在最高对比层，背景细节移到两侧并降低对比。多人构图见 `docs/DRAW-SDXL.md`，局部编辑见 `docs/DRAW-QWEN21.md`。目录里的触发词为空时靠外观描述，不挪用训练标签。

通过质量闸的画法可以用 `comfy_draw(save_recipe="名称")` 保存，再用 `comfy_recipes(action="list")` 查看并以 `recipe_id` 复用。只复用身份时重写本轮场景与动作，按需另传 LoRA 和采样参数。FAIL、NEED_EYES、未检查的图不保存。

## 出图自检（画完必须过关，别把废图发出去）

曝光评分按超出可接受范围的距离逐步扣分，偏离达到 10 级时该项为零。技术分仍以 85 为线，曝光临界但技术分达标的图须走 `NEED_EYES`，先查暗部和高光细节。硬缺陷优先。

先看整图焦点、动作和实际需求，再按九宫格定位查局部。亮度和边缘密度仅供定位，不参与评分。QQ 同一张图含工具内尝试最多三张，按用户更小限制执行，主动纠偏最多一次。具体方法见 `docs/DRAW-SDXL.md`「自动自检与重画」。复核拼版保留原比例，脸手放大块数随检测结果变化。

`comfy_draw` 和两条绘图 CLI 的自动风格、固定种子和重画约定见 [SDXL 参数速查表](docs/DRAW-SDXL.md#自动自检与重画)。云端临时不可用和超时按运行期 DRAW_ROUTE_RULE 处理，不要循环换通道。

自检分两条线，作用对象不同，别串味：**技术关对任何图都走；身份关只对照「这张图真正画的是谁」**。画原创角色、别的角色（胡桃、群友点名的角色）或写实人像时，不许套用大肥鱼的身份五项，更不许为了过自检给她加鲸鳍耳 / 女仆围裙 / 鲸尾。没过就重画，含首张最多尝试 3 次，还不行就老实说这张不行。

1. **技术关（所有图必过）**：跑 `$PY tools/fish_check.py <图片路径>`，或直接用 `draw_hq2.py --check` / `comfy_flow.py draw --check`（出完图自动打分，规则见下一条）
   - 输出 0–100 技术分，**及格线 85**（2026-11-30 主人从 70 提到 85）；低于 85 换 seed 重画，3 次仍不过关就**删除成图、不许发**（`--keep-failed` 才保留）
   - **总检一条命令（2026-12-01 加）**：`$PY tools/qa.py <图> [--sheet]` 串起技术关 + 参数关 + YOLO 结构预筛；`--faces 2` 用于双人图。它内部就是下面 1/3 两关的合并版，日常优先用它
   - **三态判定（2026-12-03 改，露骨图专用）**：`PASS`（可发）`NEED_EYES`（技术过关，必须人眼过分区拼版）`FAIL`（不许发）。**露骨图永远不给自动 PASS**——脚本从正向提示词认出 nude/pussy/nipple/spread legs 之类就强制转 NEED_EYES 并自动出 `refs/pick/audit_*.jpg`，技术分 100 也拦。退出码 0/2/1 分别对应三态，自动化流程必须把 2 当「未完成」处理
   - **参数关（2026-12-01 加，专治锯齿）**：hq2 出图会把 `dsh_hires/dsh_steps/dsh_engine` 写进 PNG 文本块，自检读到 `scale<1.68` 或 `steps<26` 直接判硬缺陷（只扣 15 分 → 100 变 85，刚好卡线；仅 engine=hq2 且真跑了 hires 时生效）——锯齿像素测不出来，只能靠生成参数兜。只卡 hq2，flow 是积木链路不套这条
   - **双标已取消**：`fish_check.py` 的 `PASS_SCORE` 已从 70 改成 **85**，脚本自己说的 PASS 就等于放行线，不用再记两套数
   - 它查的是（v2，2026-11-23 重写）：全黑/过曝、发灰、发糊、大块纯黑，外加五项定向缺陷——死白面积（主体三通道>=250）、高光无细节（L>=240 且梯度极小）、色度噪声（网点/彩噪/色带，Cb/Cr 高频残差）、外圈霓虹光晕（边缘带平均饱和度>90）、颜色塌陷（平均饱和度<25）
   - **2026-12-01 加固（v3）**：新增五道硬指标——拉普拉斯锐度、细节能量、平坦区颗粒、色阶断层（中间调空档比）、色偏（仅极端单色才扣）；soft/monochrome 风格自动豁免锐度/细节，不误伤软焦和黑白。
   - **分辨率不再参与判分（2026-12-03 主人定「没必要卡分辨率，主要追求质感和细节」）**：尺寸既不加分也不扣分、更不判不合格，只在大幅低于以往门槛时留一句 review 提示（不拦图）。实测同一张成品降到 1536/1216/896/700 长边全部 100 分；同图高斯糊化立刻掉到 49.2（拉普拉斯清晰度 3、细节能量 0.28），说明拦糊靠的是质感指标而不是尺寸。`896x1216` 不跑 hires 直出现在也是 100 分——**以前那张"69 分"是尺寸硬线罚的，不是画质差**。
   - **锯齿（像素级阶梯）用像素统计测不稳**，别指望分数兜底；靠硬规矩防：hires 一律 scale≥1.68、steps≥26，不许为省时间缩水（见「画质 / denoise 甜点」）。
   - 它**不是审美判断**：构图崩、多手多脚、表情怪、身份不像一律抓不到，那部分仍靠人眼
   - **写实 / 二次元分开评分（2026-12-02 加）**：读 PNG 里的 ComfyUI 提示词判底座，**再看向正提示词的语义**：底座含 `qwen` 但正向里出现 anime / 2d / cel shading / illustration / danbooru / manga / pixiv / chibi / lineart 等词 → 仍按**二次元标准**（千问画二次元不再被当写实放行）；否则含 `qwen` 按**写实标准**（饱和度下限 12、锐度 20、细节 0.26、颗粒 14、断层 0.55、色度噪声 5.5、高光平坦 22%），含 `illustrious/wai` 按**二次元标准**（原阈值不变）。结果里会打印「按写实（千问）标准评分」。手动覆盖：`--profile real|anime`（`qa.py` 同参）。实测同一批写实图 85.8→92.9，二次元图分数不变。**另有三条只对写实生效**：①锐度/细节取 8×8 分块的 90 分位（人像大光圈背景全虚，全图平均必然低，看对焦点才准）；②尺寸不参与判分（见上一条）；③饱和度下限 12
   - **逆光护栏（2026-12-02 加，两种底模都生效）**：贴着画面四边、面积 ≥2% 的极亮区（≥232）判为背景并剔除，不计入「死白面积」和「高光无细节」。逆光窗边、白墙棚拍不再被当成主体过曝（实测 25.8% 误判 → 92.5 分 PASS）
   - **暗调自动识别（2026-12-02 加）**：平均亮度 <60 且暗区 ≥20%、但主体还有亮度或边线可辨时，自动按暗调评分（曝光下限 12、暗区上限 70%、层次下限 15、清晰度 12、细节 0.16、边缘 1.5），并打印「按暗调画面评分」。**刻意压暗的氛围图不再被判欠曝**（实测 8.1 → 89.7）；整张糊黑的失败图主体也黑、边线也没了，仍然判死（实测 0.2 分）。不用手动传 `--style low_key`
   - **白底不算分（2026-11-30 修）**：有明显白底（≥15%）时曝光和层次只按主体像素算，背景不参与。以前整图会被白底拉到「过亮、没层次」，白底全裸图实测才 63 分被 85 线误删，修后 90 分正常过
2. **身份关（只对「画大肥鱼本人」生效）**：用 `modlens_read_image` 看一遍，**不靠凑数**，分三层
   - **一票否决（任何风格，出现就重画）**：双耳——一对人耳和一对鲸鳍耳同时长出来；多手多脚、糊脸、画面文字和边框同样否决
   - **加分项（≥2 项就算是她）**：蓝渐变卷发、蓝眼睛、女仆围裙或鲸鱼元素（刺绣 / 鳍纹）、鲸尾、鲸鳍耳
   - **写实 / 半写实档（qwen21、转真人 LoRA）不强制鳍耳**：prompt 不写 `whale-fin ears`，默认人类耳；要保留就只写鳍耳、绝不写 `human ears`，并且带 `--no-extra-ears`（挂她的 LoRA 走 qwen21 时工具会自动加）。写实档只要蓝渐变发＋蓝眼到位就算她，围裙和鲸尾都是可选。
   - 二次元档（Illustrious）可以照旧保全套，但**耳朵同样二选一**；长出四只耳朵就是废图。
   - **画别的角色时这一关换成「对照那个角色自己的特征」**：有 LoRA 就看触发词特征到没到位（例：胡桃的双马尾＋梅花瞳＋帽子），有参考图就用 `comfy_compare` 或 `tools/img_compare.py` 并排比对；纯原创或没给参考的图只查画崩。**她的加分项不是通用审美标准，画别人时不得使用、不得作为重画理由。**
   - 同一张图里她也出镜（双人、合照）时，才按她的标准核对她本人那一半。
   - **机检兜底（2026-12-01 加）**：`qa.py` 会从 PNG 里 ComfyUI 写的 `prompt` 块挖出真实正向提示词，核对角色 LoRA 在 `state/lora-meta.json` 里的 `triggers` 在不在；不在就打「角色特征可能出不来」。**它只查触发词，顶不了人眼看像不像**

3. **结构检查（所有图都要过，2026-11-29 加的硬关卡）**：`fish_check` 只量亮度、饱和、噪点，**测不出多手、断肢、糊成一块**——它给的 90 分完全可能是张奇行种。所以每张图定稿前必须自己裁局部放大看一遍，逐条过：

| 检查点 | 一票否决 |
|---|---|
| 四肢数量 | 多出一只手/一只手接了三条腿、脚从别处长出来（**手只出现一只或被挡住不算缺陷**，只查多出来的） |
| 手指 | 每只 5 指；融合、粘连、断指、指节乱长 |
| 躯干与髋 | 大腿和躯干糊成一坨、腰胯分界消失、三条腿 |
| 头身比例 | 头忽大忽小、脖子过长、肩宽随姿势崩 |
| 面部 | 双眼不对称、嘴歪、鼻子消失、多耳 |
| 生殖器区域 | 位置偏移、和腿粘连、多出一道开口、形状迎合负面词而不像人体 |
| 参考图重绘 | 源图的怪结构被放大（手更粗、指头更多、皮肤更怪） |

**审法（固定流程，别靠眼扫）**：

```bash
$PY tools/audit_sheet.py refs/out/xxx_00001_.png --out=refs/pick/audit_xxx.jpg
```

拼版保留原比例。FACE 和 HAND 代表检测到的脸和手。TOP、LOWER 和 SIDE 仅为固定裁切。逐块核对五官、四肢连接、手指与遮挡，不能凭固定分区推断检测数量。

**自动预筛（2026-11-30 加，2026-12-02 改为默认开）**：切块之前先跑 `tools/detail_prescreen.py`（MCP 里是 `comfy_prescreen`），用 YOLO 自动抓**多脸/缺脸/多手/缺手**并出标注图（绿框=脸、红框=手）。**`comfy_draw` 出图后已默认带这一步**：单人图手**多于 2** 才会打红警告（多手是真缺陷），只手/手被挡住只提示放大看指头，不用另传 `prescreen`；传 `prescreen: false` 才关。
```bash
"C:/.../ComfyUI/ComfyUI/.venv/Scripts/python.exe" tools/detail_prescreen.py <成图> --out=refs/pick/prescreen_x.jpg
```
- 它必须跑在 ComfyUI 的 venv 里（要 torch+ultralytics）；dsh 自带 python 没装这些
- **能抓数量，抓不到指头**——指头几根仍要人眼过 audit_sheet 的块
- **构图关（2026-12-01 加）**：用 YOLO 的脸框判「脸贴边/被裁切」（框离画面边 ≤1.5% 即判 FAIL）和「脸占比过小」（<1.2% 只 WARN）。实测能把「头顶被切掉」的图抓成 FAIL；但**抓不到肢体结构崩**（06 那张头长在胯下的图它照样放行）
- **判级规则（2026-12-05 放宽手部）**：脸**多于**期望 → 硬判 FAIL；手**只按置信度 ≥0.5 且 IoU 去重后**计数，单人图**多于 2** 才硬判 FAIL。明确多人时默认每人最多两只，合计超过两只但未超上限要先核对归属，未知人数不能按检测到的脸数放宽。手模型在手臂/膝盖/双手交叠处会冒 0.3–0.5 的假框，以前全量计数把正常单手图冤枉成多手（实测 `fish_nude_00001_.png` 第三只手 conf=0.44 是误检），现在低置信度框只写一句「已忽略」，绝不判 FAIL。**手不要求一定有两只**（2026-12-03 主人定）：被躯干挡住、出画、只露一只手都是正常构图，`qa.py` 的 `--hands` 默认 0 不卡数量；只要抓到手就提示放大看指头数量和指缝。脸/手**一个都没抓到** → 只算 WARN（YOLO 对二次元本来就会漏检，硬判会让总检全废）
- 检测偏真实人脸/手，二次元偶尔漏检，漏了就调 `--conf` 或直接人眼看

4. **保真关（img2img / 参考图编辑必过，2026-11-30 加）**：光辉底模做 img2img 会悄悄改细节（脸被重画、饰品消失、衣服配色变），`fish_check` 一分不扣也测不出来。必须在成图后跑：
   ```bash
   $PY tools/fidelity_check.py --src <源图> --gen <成图> [--denoise 0.55]
   ```
   - 输出 **SSIM / 边缘重合 / 色偏 / 改动最大块**，判定 **KEEP ≥0.88 ｜ WARN 0.72–0.88 ｜ FAIL <0.72**
   - WARN 就逐块核对脸、饰品、衣服配色是否还在预期内；FAIL 等于重画，别声称“只改了表情”
   - 自动挂在出图链路上：`comfy_flow.py draw --image ...` 会自动算并打印 `FIDELITY=`；要硬拦就加 `--min-fidelity 0.85`（低于即判不合格并删图），关掉用 `--no-fidelity`
   - **2026-12-05 改**：`restyle` 不再整个跳过（照常算、只报告），显式 `--min-fidelity` 才当硬门槛；`--no-fidelity` 与 `--min-fidelity` 同传直接报错；**算不出分也算不合格**；**双参考拼版只比左栏角色本体**（MCP 直接传 `--fidelity-src` 原角色图），整图 SSIM 单独报 `whole_ssim` 仅供参考——**全图 SSIM ≠ 锁脸**，换衣换姿势会自然掉分，脸换人却可能高分；普通照片的竖灰线不会被当拼版（只有 compose 布局元数据算，旧拼版要显式 `--paired-reference`）
   - 注意：源图与成图比例不一致时 SSIM 会被构图差拉低，**同比例对比才有意义**

对应的关都过才发；一票否决项一出现就重画，不跟它讨价还价。

**技术分不等于能发（2026-12-03 主人踩过）**：`fish_check` 的 100 分只量曝光/锐度/噪声/色偏（尺寸不参与），**完全测不了解剖**。实测两张裆部崩成肉柱的图照样拿 100 分。所以露骨图必须走 `qa.py` 拿到 NEED_EYES 后，用 `audit_sheet.py` 的分区拼版逐块看：裆部形状、四肢连接、手指数量——这三项任一崩就是废图，换构图重画，不许拿分数当理由发出去。

**质量闸已串到发送口（2026-12-05 加，这次审计的主问题）**：以前 `comfy_draw` 明明收到结构预筛的异常，仍然回「技术自检通过」并给出可发 PATH；桥接 `/api/images/send-file` 也不看质量，废图和待复核图都能照发。现在：

- **一份判定**：`tools/qa.py` 出 `PASS / WARN / NEED_EYES / FAIL`，出图入口（`comfy_draw` / `comfy_graph` / `comfy_upscale`）和桥接发图口读的是**同一条按 sha256 记账的记录**（`state/image-qa/<sha>.json`）。JS 侧只做同一套口径映射（`src/draw-gate.js`），不再各写一套。
- **NEED_EYES 分两步复核**。先用 `comfy_audit(path)` 看实际拼版并记下已查看，逐块核对后再用 `comfy_audit(path, confirm=true)` 确认。仅生成拼版不算确认。文件内容一换，旧确认失效。FAIL 或状态未知时不发送。
- **FAIL 不给可发路径**：失败回执写 `REJECTED=<路径>（诊断用）` + 预览，不再有标准 `PATH=`。
- **检测器不可用**（没 torch/ultralytics、预筛跑挂、`COMFY_PY` 指坏）→ 自动降成 `NEED_EYES`，不拿技术分冒充结构过关。
- **双人/裁切不被机械误杀**：脸数期望按正向提示词推断（`2girls`、`1girl and 1boy`），显式 `--faces N` 优先；**脸多于期望**才硬判 FAIL，**脸少于期望**只提示（YOLO 对二次元/侧脸/裁切本来就会漏）。
- **失败候选只清自己**：`--check` 下每张没达标的候选当场删掉（只删本次生成的这批），保留最终通过那张；`--keep-failed` 才全留。`--check`/`--min-fidelity` 与 `--batch>1` 同用时强制 batch=1（多张只有第一张会被评分，其余会绕过质量关）。
- **兼容策略**：网图直链、QQ 上传原图、`refs/pick` 素材、视频**不过闸**；改造前的老生成图没有记录，发图时当场复审一次、真合格才放。
- 自验：`node scripts/test-draw-chain-audit.mjs`（合成数据，覆盖参数转译/路由/机器资格/双人保护/保真/技术自检/候选清理）。

### 提示词骨架 → 分册

- **二次元档**（Illustrious / draw_hq2）→ `docs/DRAW-SDXL.md`
- **写实档**（qwen21，中文骨架 + 九条硬规矩 + 六个坑）→ `docs/DRAW-QWEN21.md`
- **成人向插画复核** → `docs/DRAW-SDXL.md` 的「成年角色插画」。
- **人物设定**。年龄与外观按原要求保留。千问插画和参考换装、换姿势不附加写实人像的年龄、体型负面词，画风识别见 `tools/draw_policy.py`。
**只有千问画写实风女性才补妆（2026-12-06 主人定，同日收窄）**：补妆只发生在**千问写实女性**这一种情况（提示词里有明确女性词、不是动漫/插画风）——眼影、上挑细眼线、根根分明的睫毛、眉毛填色、腮红、哑光唇色。**二次元一律不补**：光辉 SDXL 线（`draw_hq2.py` 已彻底不挂妆容）、千问画动漫风（提示词含 anime/插画/cel shading 等）、Q 版 chibi 都**素颜**，因为二次元加妆反而难看。**男性不补**（人像/人物/模特这类中性词也不算，必须明确写女性）。写了「素颜 / 裸妆 / 无妆 / no makeup」或加 `--no-makeup` 跳过；自己写了妆词就不重复补；非人像（风景/建筑/静物）不加。

千问参考编辑按 [编辑与复核](docs/DRAW-QWEN21.md#6-编辑与复核) 执行。特写不自动添加模型或改写画面内容。

### 画质 / denoise 甜点 → 见 `docs/DRAW-SDXL.md`

> 现行默认（**2026-12-02 主人锁死**）：`896x1216 + hires 1.68/0.55/26 + 20 步 + 超分关 + --no-face`（1504×2040，实测 100 分）；赶时间 `1024x1536 + 20 步 --no-hires --no-face`。
> **底模 + LoRA 本身画质就够**：同参同 seed 开不开 FaceDetailer 都 95.3 分，脸没差别，所以默认关掉它。
> **剔除分辨率只比画质**（`qa.py --ignore-size`）实测：20/26/36 步 = 92.0/90.6/91.0（**20 步就饱和**）；hires denoise 0.35/0.45/0.55 = 69.0（判糊）/92.4/93.3（**0.45 是可退的底线，0.55 才是定稿**）。
> 注意：这组数是旧「尺寸硬线」时期测的，2026-12-03 尺寸不再参与判分后**绝对值会上浮**（个别原本被尺寸罚的条目会从 69 跳到 100），但排序结论不变（denoise 0.35 仍然糊、20 步仍然饱和）。引用时以排序为准，别把旧绝对值当新基线。
> 为什么不用超分、denoise 甜点、参数对照表全在 `docs/DRAW-SDXL.md`，这里不重复。


## 不要在预设里塞工作流（2026-11-15 定）

画图只走 `draw_hq2.py`（主力）和 `comfy_flow.py draw`（积木）。预设的 `comfyuiWorkflows` 已清空，别再往回塞。
