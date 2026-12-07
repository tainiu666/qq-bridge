# E:\qq-bridge 工作区约定（大肥鱼 QQ 侧 + 画图链路）

## DSH 派工

- 使用 `scripts/dsh-dispatch.mjs` 在专用工作区开 **OPS (PTC)**（`ops-ptc`）会话。补充要求用 `followup` 排队，在本轮结束后执行。派工、监看和离线验收都在专用会话完成。需要线上重载时先确认相关任务已完成，留给 Codex 核验和部署。
- 同一轮有多条补充时，在一次 `followup` 中重复写 `--task`。陆续发现的补充先用 `followup --defer --task` 暂存，收齐后用 `followup` 合并发送。只读验收依赖用 `start --support` 列明。需要并行时用 `start --subagents`，按独立文件范围或只读检查分工，同一文件由一个执行者修改，主会话负责验收。
- 要求 DSH 的探针、日志、缓存和临时产物集中在每单的 `.dispatch-tmp/`，每轮结束前清理自己生成的临时文件。审阅和合入后派工脚本也会清理本单这个目录。保留交付文件、测试结果和审核记录。完整命令见 `docs/guides/DSH_DISPATCH.md`。

## 画图分册（按分支取用，别一次全读）

主干在本文件；下面五个分册只在对上分支时去读，读完照做。本文没写的参数都在分册里，不要凭印象编。

- **画大肥鱼本人 / 二次元角色 / 挂 SDXL LoRA / 调画质与锯齿** → `docs/DRAW-SDXL.md`：二次元提示词骨架、角色 LoRA、**画质正解（别用超分模型）**、denoise 甜点、Canny 锁姿势、还活着的坑
- **画特写、私处、裆部，或用真实素材重绘** → `docs/DRAW-EXPLICIT.md`：阴部画法三条硬要求、真实素材重绘流程、素材审核十道关、「细节」的真相、素材源黑名单
- **用千问 qwen21 写实、选写实 LoRA、写中文提示词** → `docs/DRAW-QWEN21.md`：中文为主+三类英文细节、LoRA 选品（含 2 条解剖 LoRA）、定稿参数（默认 1024x1536、裸体/全身 832x1216 / 26 步 / 无 hires / 上限 2048）、中文提示词骨架与六个坑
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
QQ 的视频分享由桥接自动回传。大肥鱼要看画面时用 `qq_watch_video`，收到明确交接或要交付自制视频时再调用发送工具。视频、转 GIF 和图集的视频按会话共用处理状态和 10 分钟发送记录。QQ 回执未确认时先核对消息，确认发送失败后才考虑换预览形式。
姿势检索仍走 `tools/refs.py list|stage`，拿到线稿后喂 `comfy_flow.py draw --image`（img2img）或 `--controlnet canny`；`draw_hq2.py` 不接源图。

- **挂了 LoRA ≠ 角色对（2026-12-01 实测踩坑）**：hq2/comfy_flow 会自动把 LoRA 的触发词补到正向最前面——先查调校表 `trigger`，没有就回落 `lora-meta.json` 的 `triggers`（取第一个像角色名的短词，跳过 1girl/baseout/looking at viewer 这类）。心月狐的触发词是 **`hsinwuwa`**，漏了它就画成泛泛的蓝毛狐狸（额心红纹、金耳饰全没）。`qa.py` 的身份关会对这种情况报警，**汇总时务必把 warns 打出来，别只打 reasons**
- **画 LoRA 角色先查触发词再写提示词（2026-12-06 主人要求）**：顺序固定为 ①`comfy_catalog(kind="lora", query=角色)` 看触发词/推荐权重/底座 → ②按角色设定写发色瞳色服饰标志物 → ③出图。工具只自动补触发词，**补不了你写错的外观**（白毛角色写成蓝发，LoRA 会被提示词压过去）。回执里 `[lora] 已挂 …（触发词 X，权重 Y）` 是要核对的那一行：触发词空 = 该 LoRA 无角色词（如露西/艾莲/卡芙卡那 6 条），只能靠文字描述；权重 0.7~1.0 最稳。**自检身份关用的触发词已改成「实际注入的那个」**（覆盖表 → `state/lora-triggers.json` → `lora-meta.json` 兜底），不再拿整串训练词误判。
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
  - **画质增强 LoRA 实测结论（2026-12-03）**：只推荐 `非角色\风格画质\add_detail_slider_illustrious_v1.2.safetensors` 挂 **0.9 权**（高频细节 +9%、锐度 +7%，画风不变）；`detail_tweaker_illustrious_v3` 会把画风推成半写实、线条变软（权重 ≤0.5 才用）；`aqm_masterpiece_illustrious_v1` / `aqm_best_quality_illustrious_v1` / `eye_focus_illustrious` / `dark_eye_detail_illustrious` 实测与基线持平，默认不挂。详细数据见 `docs/DRAW-SDXL.md` 的同名小节。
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

**千问一律不用 hires（2026-12-03 主人定，写实也一样）**：`comfy_flow.py` 现在收到 `--hires` 会直接忽略并打印 `[hires] 千问不用二次采样`——它的画风靠**直出大尺寸**，二次采样只会把发丝和皮肤糊成块。要更大就改 `--size`，定稿档 `1024x1536`（尺寸已不参与自检判分，选竖版只为构图）。

**千问默认画幅 1024×1536（2026-12-03 改）**：原来是 `PROFILES["qwen21"]["size"]=(1024,1024)` 的方图，人像压扁、脸占比过大；现在兜底改竖版 `1024x1536`，显式 `--size` 仍优先。**光辉默认 `896x1216` + hires ×1.68 → 输出 1504×2040**（`draw_hq2.py` 的 `--size/--hires-scale/--hires-denoise/--hires-steps` 默认值）。
**千问的尺寸天花板是 2048 长边**（`comfy_flow` 的 `MAX_SIDE`）：请求 1440x2160 实测被压成 1360x2048。桥接发图上限 2560，所以 2048 的图发群不会被缩。4K 画不出也发不出，别折腾。

**没有角色 LoRA 的角色用哪条线（2026-12-02 实测）**：千问。同 prompt 同 seed 画芙宁娜，千问自己就补出了她的**礼帽、蓝宝石项圈、蓝白荷叶边裙**，解剖也更自然；光辉那张服饰跑成女仆装、右手五指粘连。代价是千问出的是**半写实厚涂**，要纯日系赛璐璐线条还是光辉。所以：**角色认得准 → 千问；要二次元画风 → 光辉 + 写全特征 + 多跑几张挑**。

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
- **梗词预查**（2026-12-07 加，替代插件的 pre-fetch）：`src/meme-wiki.js` 的 `memePrefetchText()` 在投递唤醒前看最新一条未读——像在问梗/短词命中词库，就把该词条塞进提示词（长段闲聊跳过）。调试开 `QQB_MEME_PREFETCH_DEBUG=1` 看日志。
- **上游同步**：`node scripts/meme-sync-upstream.mjs [--apply]` 拉 `thawline/dsh-memewiki` 的 `data/memes.db` 增量并库（按 title 去重，只增不改），记录写 `state/memewiki/upstream.json`。
- 工具 = `qq_meme_search` / `qq_meme_add`（`src/mcp-snowluma-safe.js` 注册，走 `mcp__snowluma__` 前缀，
  白名单天然放行）。它们只碰本地 SQLite：不联网、不起进程、不跨会话。
- 提示词三处已改真名：`bridge.js` 的 ① qq_meme_search → ② qq_slang_query → ③ mcp__web-search-safe__web_search
  阶梯（条数由 `countMemeWiki()` 动态渲染，库空就说"本地词库"，不再硬吹 6668 条）、`qq-chat-v2` 预设第 78 行、
  `scripts/check-meme-order.mjs` 的守卫断言。
- 白名单清空：`lean6`（群聊）与 `fullpower`（主人私聊）两份的 **SAFE_EXACT** 都摘掉了上面那批死名；
  `win_bash` 只从 `lean6` 的 **KEEP_LOCAL** 摘除（宿主只有 pwsh/bash），两份守卫的**危险名单**里仍保留它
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
- **隐藏 image-gen 四件套**：`generate_image` / `generate_images` / `edit_image` / `find_inspiration`
  从 `lean6` 的 KEEP_LOCAL 与 SAFE_EXACT 摘除、挪进 `LOCAL_EXECUTION_TOOLS`（restrict 隐藏 schema）。
  理由：provider 没密钥、工作流为空，调了必挂；且它会绕开 comfy 链路和质量闸。
- **当前口径**：源码里 81 个工具、schema 46,497 字；语音 11 个默认不注册，**实际到手 ≈ 39.6K 字 ≈ 1.8 万 token/请求**
  （第一刀之前是 87 个 / 50,285 字 / 实到约 43.4K）。
- **没动但知道死着的**：`compress` / `decompress` / `search_context` / `acp_*`（billion-context 注册，
  QQ 预设没挂那个插件，白名单里是空转）——它们不在 schema 里，也吃不到 token，留着只是名单噪声。

## 硬约束

- `refs/wardrobe/` 是软链（实际指向 `F:\ai\originals`，**在工作区外**），**不能直接当 `--image` / `--cn-image` 的路径**，否则报 `resolves outside the session workspace`。任何服装/姿势参考图都必须先 `tools/refs.py stage <ID>` 复制进 `refs/pick/`（工作区内）再喂。
- 命令行出图**一次只吃一张源图**。换装、换姿势一律先 `refs.py compose` 拼成一张左右并排图，prompt 里写明「左半边是角色、右半边是服装/线稿，只输出一个角色，不要分屏」。
- 默认通道是**本地 ComfyUI**。只有本地没通（ComfyUI 没开 / 显存不够 / 超时）才退 `generate_image(provider="dashscope")` 走云端，并在回复里说明换了通道。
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

## 出图自检（画完必须过关，别把废图发出去）

自检分两条线，作用对象不同，别串味：**技术关对任何图都走；身份关只对照「这张图真正画的是谁」**。画原创角色、别的角色（胡桃、群友点名的角色）或写实人像时，不许套用大肥鱼的身份五项，更不许为了过自检给她加鲸鳍耳 / 女仆围裙 / 鲸尾。没过就重画，最多重画 3 次，还不行就老实说这张不行。

1. **技术关（所有图必过）**：跑 `$PY tools/fish_check.py <图片路径>`，或直接用 `draw_hq2.py --check` / `comfy_flow.py draw --check`（出完图自动打分，规则见下一条）
   - 输出 0–100 技术分，**及格线 85**（2026-11-30 主人从 70 提到 85）；低于 85 换 seed 重画，3 次仍不过关就**删除成图、不许发**（`--keep-failed` 才保留）
   - **总检一条命令（2026-12-01 加）**：`$PY tools/qa.py <图> [--sheet]` 串起技术关 + 参数关 + YOLO 结构预筛；`--faces 2` 用于双人图。它内部就是下面 1/3 两关的合并版，日常优先用它
   - **三态判定（2026-12-03 改，露骨图专用）**：`PASS`（可发）`NEED_EYES`（技术过关，必须人眼过 13 块拼版）`FAIL`（不许发）。**露骨图永远不给自动 PASS**——脚本从正向提示词认出 nude/pussy/nipple/spread legs 之类就强制转 NEED_EYES 并自动出 `refs/pick/audit_*.jpg`，技术分 100 也拦。退出码 0/2/1 分别对应三态，自动化流程必须把 2 当「未完成」处理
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

自动出 **九宫格 + FACE + CROTCH + HAND 共 13 块**（HAND 块是 2026-12-05 加的，专门放大手部好数指头——以前没有这块，六根手指根本看不见），然后逐块过：脸看眼鼻嘴和耳朵数；双手数指头、看指缝粘不粘；双脚看脚趾有没有分开；裆部看形状位置；胸部看乳头数量和间距。有问题就重画或改构图，别指望 `--check` 分数兜底——**分数只说明画质干净，不说明画的是个人**。

**自动预筛（2026-11-30 加，2026-12-02 改为默认开）**：切块之前先跑 `tools/detail_prescreen.py`（MCP 里是 `comfy_prescreen`），用 YOLO 自动抓**多脸/缺脸/多手/缺手**并出标注图（绿框=脸、红框=手）。**`comfy_draw` 出图后已默认带这一步**：手**多于 2** 才会打红警告（多手是真缺陷），只手/手被挡住只提示放大看指头，不用另传 `prescreen`；传 `prescreen: false` 才关。
```bash
"C:/.../ComfyUI/ComfyUI/.venv/Scripts/python.exe" tools/detail_prescreen.py <成图> --out=refs/pick/prescreen_x.jpg
```
- 它必须跑在 ComfyUI 的 venv 里（要 torch+ultralytics）；dsh 自带 python 没装这些
- **能抓数量，抓不到指头**——指头几根仍要人眼过 audit_sheet 的块
- **构图关（2026-12-01 加）**：用 YOLO 的脸框判「脸贴边/被裁切」（框离画面边 ≤1.5% 即判 FAIL）和「脸占比过小」（<1.2% 只 WARN）。实测能把「头顶被切掉」的图抓成 FAIL；但**抓不到肢体结构崩**（06 那张头长在胯下的图它照样放行）
- **判级规则（2026-12-05 放宽手部）**：脸**多于**期望 → 硬判 FAIL；手**只按置信度 ≥0.5 且 IoU 去重后**计数，**多于 2** 才硬判 FAIL。手模型在手臂/膝盖/双手交叠处会冒 0.3–0.5 的假框，以前全量计数把正常单手图冤枉成多手（实测 `fish_nude_00001_.png` 第三只手 conf=0.44 是误检），现在低置信度框只写一句「已忽略」，绝不判 FAIL。**手不要求一定有两只**（2026-12-03 主人定）：被躯干挡住、出画、只露一只手都是正常构图，`qa.py` 的 `--hands` 默认 0 不卡数量；只要抓到手就提示放大看指头数量和指缝。脸/手**一个都没抓到** → 只算 WARN（YOLO 对二次元本来就会漏检，硬判会让总检全废）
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

**技术分不等于能发（2026-12-03 主人踩过）**：`fish_check` 的 100 分只量曝光/锐度/噪声/色偏（尺寸不参与），**完全测不了解剖**。实测两张裆部崩成肉柱的图照样拿 100 分。所以露骨图必须走 `qa.py` 拿到 NEED_EYES 后，用 `audit_sheet.py` 的 13 块拼版逐块看：裆部形状、四肢连接、手指数量——这三项任一崩就是废图，换构图重画，不许拿分数当理由发出去。

**质量闸已串到发送口（2026-12-05 加，这次审计的主问题）**：以前 `comfy_draw` 明明收到结构预筛的异常，仍然回「技术自检通过」并给出可发 PATH；桥接 `/api/images/send-file` 也不看质量，废图和待复核图都能照发。现在：

- **一份判定**：`tools/qa.py` 出 `PASS / WARN / NEED_EYES / FAIL`，出图入口（`comfy_draw` / `comfy_graph` / `comfy_upscale`）和桥接发图口读的是**同一条按 sha256 记账的记录**（`state/image-qa/<sha>.json`）。JS 侧只做同一套口径映射（`src/draw-gate.js`），不再各写一套。
- **NEED_EYES 是两步**：`comfy_audit(path)` 先把 13 块拼版（含 HAND 手部放大）真的返回来看，并记「看过」；逐块确认后再 `comfy_audit(path, confirm=true)` 记账。**只生成拼版不算确认**；文件内容一换（sha 变）旧确认立即失效；FAIL 的图确认也救不回来；状态未知/自检超时一律不发。
- **FAIL 不给可发路径**：失败回执写 `REJECTED=<路径>（诊断用）` + 预览，不再有标准 `PATH=`。
- **检测器不可用**（没 torch/ultralytics、预筛跑挂、`COMFY_PY` 指坏）→ 自动降成 `NEED_EYES`，不拿技术分冒充结构过关。
- **双人/裁切不被机械误杀**：脸数期望按正向提示词推断（`2girls`、`1girl and 1boy`），显式 `--faces N` 优先；**脸多于期望**才硬判 FAIL，**脸少于期望**只提示（YOLO 对二次元/侧脸/裁切本来就会漏）。
- **失败候选只清自己**：`--check` 下每张没达标的候选当场删掉（只删本次生成的这批），保留最终通过那张；`--keep-failed` 才全留。`--check`/`--min-fidelity` 与 `--batch>1` 同用时强制 batch=1（多张只有第一张会被评分，其余会绕过质量关）。
- **兼容策略**：网图直链、QQ 上传原图、`refs/pick` 素材、视频**不过闸**；改造前的老生成图没有记录，发图时当场复审一次、真合格才放。
- 自验：`node scripts/test-draw-chain-audit.mjs`（合成数据，覆盖参数转译/路由/机器资格/双人保护/保真/技术自检/候选清理）。

### 提示词骨架 → 分册

- **二次元档**（Illustrious / draw_hq2）→ `docs/DRAW-SDXL.md`
- **写实档**（qwen21，中文骨架 + 九条硬规矩 + 六个坑）→ `docs/DRAW-QWEN21.md`
- **M 字腿定稿配方 + 千问老毛病** → `docs/DRAW-EXPLICIT.md`
- **千问写实人像禁写「成熟/丰满/大乳房/乳头挺立」（2026-12-04 加，丑图事故）**：这几个词叠加会让千问画出 40+ 微胖、双下巴、胸下垂的人物；同 seed 只换成「年轻清秀 / 身材匀称 / 胸部自然」立刻回正（实测对照见 `docs/DRAW-QWEN21.md` 第 6 节）。`comfy_flow` 现在会给 qwen21 自动补抗丑负向（`middle-aged, chubby, saggy breasts, double chin, wrinkles` 等），并在正向命中这些词时打 `[写实]` 警告——警告照做，别当噪音。
**只有千问画写实风女性才补妆（2026-12-06 主人定，同日收窄）**：补妆只发生在**千问写实女性**这一种情况（提示词里有明确女性词、不是动漫/插画风）——眼影、上挑细眼线、根根分明的睫毛、眉毛填色、腮红、哑光唇色。**二次元一律不补**：光辉 SDXL 线（`draw_hq2.py` 已彻底不挂妆容）、千问画动漫风（提示词含 anime/插画/cel shading 等）、Q 版 chibi 都**素颜**，因为二次元加妆反而难看。**男性不补**（人像/人物/模特这类中性词也不算，必须明确写女性）。写了「素颜 / 裸妆 / 无妆 / no makeup」或加 `--no-makeup` 跳过；自己写了妆词就不重复补；非人像（风景/建筑/静物）不加。

**千问画裸体/露骨图：先分特写还是全身（2026-12-05 修正，原「必须挂解剖 LoRA」是错的）**：**特写**（裆部占画面大半）才挂解剖 LoRA；**全身/半身绝对不挂**——挂了会把裆部推成凸出肉柱（2026-12-05 实测 `ref1nude_00001_.png` 事故，详见 `docs/DRAW-EXPLICIT.md` 第 1 节「别挂解剖 LoRA」）。全身改成正向写「干净整洁的外阴自然闭合、形状秀气含蓄、与周围肤色一致无明显色差」，负面加 dark patch / black patch / dark blob / fused blob / smeared anatomy / protruding / swollen。两套共同点：`1024x1536`(1.57MP) 超千问原生约 1MP 会把比例拉坏，要用 `832x1216`；20 步画不住复杂解剖，要 26。**描述要客观**，别写「乳房自然饱满、浅粉色乳晕、乳头挺立清晰可见」这类词，会推向夸张球状。`comfy_draw` 已按构图自动分流（**特写才挂解剖 LoRA，全身只补安全句**）并在回执说明改了什么，看到回执别改回去。
**千问裆部特写才挂解剖 LoRA（首选/备选如下；全身/半身见上一条）**：`--lora "非角色\\千问-解剖特写\\qwen2_1-femaledVaginus-nsfw-v1_3-fine_L22-31.safetensors:0.75"` 首选（层次最全、颜色自然），`Vagina_Qwen21:0.9` 备选（最收敛最干净）。**不挂就是肉柱**，堆中文长句和负向词都救不回来。构图要敞开：仰躺双膝抬起朝镜头、裆在中部、别留阴影


### 画质 / denoise 甜点 → 见 `docs/DRAW-SDXL.md`

> 现行默认（**2026-12-02 主人锁死**）：`896x1216 + hires 1.68/0.55/26 + 20 步 + 超分关 + --no-face`（1504×2040，实测 100 分）；赶时间 `1024x1536 + 20 步 --no-hires --no-face`。
> **底模 + LoRA 本身画质就够**：同参同 seed 开不开 FaceDetailer 都 95.3 分，脸没差别，所以默认关掉它。
> **剔除分辨率只比画质**（`qa.py --ignore-size`）实测：20/26/36 步 = 92.0/90.6/91.0（**20 步就饱和**）；hires denoise 0.35/0.45/0.55 = 69.0（判糊）/92.4/93.3（**0.45 是可退的底线，0.55 才是定稿**）。
> 注意：这组数是旧「尺寸硬线」时期测的，2026-12-03 尺寸不再参与判分后**绝对值会上浮**（个别原本被尺寸罚的条目会从 69 跳到 100），但排序结论不变（denoise 0.35 仍然糊、20 步仍然饱和）。引用时以排序为准，别把旧绝对值当新基线。
> 为什么不用超分、denoise 甜点、参数对照表全在 `docs/DRAW-SDXL.md`，这里不重复。


## 不要在预设里塞工作流（2026-11-15 定）

画图只走 `draw_hq2.py`（主力）和 `comfy_flow.py draw`（积木）。预设的 `comfyuiWorkflows` 已清空，别再往回塞。
