# SDXL 光辉出图分册（AGENTS.md 分册）

> **2026-11-30：本册只管文生图**。图生图（`--image`）已默认切千问，见 `docs/DRAW-QWEN21.md`。要光辉做 img2img 必须显式加 `--denoise`（或 `--base illustrious`）；ControlNet 仍走本册。

> 本文命令里的 `$PY` 指本机 Python：先执行
> `PY="C:/Users/TaiNiu/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/python/python.exe"` 再跑，
> 别直接把 `$PY` 当命令复制。

> **怎么读这本**：要出图直接抄「快速开始」；挑参数只看「参数速查表」；出事查「还活着的坑」；
> 想知道某个结论怎么来的，翻最后「附录·实测记录」。正文只放规矩，实验过程一律进附录。

## 怎么读这本

**只用它画二次元**：光辉底模 + LoRA 角色 / 立绘 / 二次元换装换姿势。写实去 `DRAW-QWEN21.md`，私处特写去 `DRAW-EXPLICIT.md`。

目录：

1. 这条线管什么（含最常用命令）
2. 提示词骨架
3. 角色 LoRA（含触发词）
4. 鲸尾画法
5. 画质：锯齿与糊
6. MCP 参数映射（QQ 侧）
7. 保真自检（img2img）
8. denoise 甜点
9. 锁姿势与构图（canny / depth / 双挂 / 全身三法）
10. 还活着的坑
11. 参数速查表
12. 附录·实测记录

---

## 这条线管什么

默认底模 `waiIllustriousSDXL_v170`（光辉），主力脚本 `tools/draw_hq2.py`。
管：大肥鱼本人、二次元角色立绘、二次元换装/换姿势、所有挂 SDXL LoRA 的图。

**不**管：写实真人（走 `docs/DRAW-QWEN21.md`）、私处特写（走 `docs/DRAW-EXPLICIT.md`）。

```bash
# 最常用（已按下面「画质」一节定稿）
$PY tools/draw_hq2.py --prompt "deepseekchan, 1girl, ..." \
  --loras "DeepseekChan_illust.safetensors:0.8" \
  --size 896x1216 --no-upscale --hires 1.68:0.55:26 --steps 20 --no-face --check
```

---

## 二次元提示词骨架（照这个填，别每次现编）

`角色锚点或 LoRA 触发词, 人数与左右, 表情视线, 服装 3 个细节, 动作, 景别与机位, 光线 1–2 个, 画质词`

- 例：`deepseekchan, 1girl, small smile, looking at viewer, white lace maid apron, deep blue pleated skirt, standing, upper body, soft rim light, golden hour, best quality`
- 渐变发写 `blue gradient hair`，别写 `blue and light blue hair`（后者容易画成分块染）
- 画质/画风词每次现挑两三个，堆多了反而糊（见下面「角色 LoRA」的用法一节）
- **二次元不补妆（2026-12-06 主人定）**：`draw_hq2.py` 这条光辉线**不再自动加任何妆容 tag**——二次元女性（含 Q 版）素颜画风更好看，加妆反而脏。补妆只发生在千问写实女性那条线（见 `docs/DRAW-QWEN21.md` 第 9 条）。要妆就自己正常写进 prompt。

---

## 角色 LoRA（2026-11-15 起直接挂，不再有角色工作流）

**没有 `角色-XXX` 工作流了**。角色就是一条 LoRA 文件：

```bash
$PY tools/comfy_flow.py catalog --kind lora          # 先看有什么、底座对不对、可读别名
$PY tools/comfy_flow.py draw --lora "文件名.safetensors:0.8" --prompt "触发词, 场景"
```

- 底座必须对：`sdxl_base_v1-0` / `sdxl_a1111_compat` 配 `--base illustrious`；`qwen_image_2` 配 `--base qwen21`。混配直接报错并列候选。
- 底座是读 safetensors 元数据判的，比文件名准（有些写实 LoRA 名字里不带 qwen，真实底座却是 qwen_image_2）。
- **触发词仍要写**：以前工作流内置触发词，现在没了，prompt 开头必须带该角色的触发词（`robin_(honkai_star_rail)` 这类）。可读别名见 `state/lora-aliases.json`。
- 同一张图只挂一个角色 LoRA，别叠两个（互相污染、脸糊）。
- **先查触发词再想提示词（2026-12-06 主人要求）**：画任何 LoRA 角色，第一步是 `catalog --kind lora`（QQ 侧是 `comfy_catalog(kind="lora", query=角色)`）把**触发词 / 推荐权重 / 底座**看清楚，再按角色设定写发色瞳色服饰。**别凭印象写特征**——写错发色（角色是白毛你写蓝发）LoRA 会被提示词压过去，画出来就不像。工具仍会把触发词补到正向最前面，但补的只是触发词，补不了你写错的外观。
- **回执里核对三样**：出图回执会出现 `[lora] 已挂 …（触发词 X，权重 Y）` 这一行。不像的时候先看这行——触发词是空的说明这条 LoRA 没角色词、只能靠文字描述；权重 <0.7 特征弱、>1.0 会糊。
- negative 已内置 `logo, watermark, text, signature, game logo, artist name, copyright name`——否则 LoRA 会把训练图里的游戏商标烧进画面。
- 画风要**每次现想**，别套同一串。可用方向：体积光 `volumetric lighting`、轮廓光 `soft rim light`、次表面 `subsurface scattering`、景深 `depth of field`、冷/暖色调、`film grain`、`backlit`、`low key`、`golden hour`……按题材挑两三个就够，堆多了反而糊。
- negative 里的 `flat color, cel shading, flat lighting, sticker, plain shading, 2d cutout` **保留**——它压的是「贴纸感」这种缺陷，不是禁用某种风格。

---

## 鲸尾（whale tail）画法（2026-12-01 加）

**正向**（画自己必带，写进 prompt）：
`single whale tail, two-lobed whale fluke, tail emerging from lower back, tail root hidden under skirt, slender tapered tail, tail hanging down behind legs, tail length about leg length, compact, dark navy blue, matte smooth skin, natural downward curve, proportionate size`

**负向**（negative 里补，防巨型/碎光/鱼尾）：
`(giant tail:1.4), (oversized tail:1.3), (tail bigger than body:1.3), (tail above waist:1.3), two tails, forked tail split into two, fish tail, mermaid tail, scales, spiky tail, dragon tail, tail attached to skirt, visible tail connector`

**四条硬要求**：
1. **只一条**：从后腰/尾骨长出，绝不分叉成两条。
2. **根藏裙下**：尾根由裙摆遮住，不加金属环/绑带之类连接件。
3. **两叶尾鳍**：末端是鲸类水平的双叶 fluke，不是鱼尾的竖鳍。
4. **比例收敛**：尾长跟腿差不多、粗细自然；深蓝哑光，星星纹样只属于裙子，不上尾巴。

常见翻车：尾巴比人还大、翘到腰以上、画成人鱼尾/鱼尾、裙子上长两根、尾根外露带接口——出现任一条就重画。**星点/碎光是 LoRA 自带纹理，可以保留，不用压。**

## 画质：锯齿和糊的正解（2026-11-30 实测，权威版本）

**采样器实测（2026-12-02，同参两个 seed）**：`euler_ancestral + normal` = **93.4 / 93.8**，旧的 `dpmpp_2m_sde + karras` = 86.1 / 89.2，`dpmpp_2m + karras` = 87.9。肉眼差别在对焦点：旧默认那张脸发平、刘海常吃掉一只眼，新默认发丝分明、双眼都在、构图更完整。**已改成默认，不用传参**。

**结论：别用超分模型，让二次采样自己放大到 2048。**

> **2026-12-02 补测（同角色、同 prompt、同 seed 7001）**：底模 + LoRA 本身画质就够，额外模块大多可以砍。
> `hires 1.68/0.45/26 + 36 步` **开不开 FaceDetailer 都是 95.3 分**，放大看脸也没区别 → 默认关，省一截时间。
> 不 hires 直接 `1024x1536 + 30 步` 实测 **92.8 分**（长边 1536 过自检线），赶时间就用这档。
> `896x1216` 直出**不再被判不合格**（旧版 69 分是尺寸硬线罚的，2026-12-03 起尺寸不参与判分；实测同样参数直出 100 分、糊化后 49.2）。hires 现在只是「要不要更多细节」的选择，不是过关条件。
>
> **2026-12-02 二次实测（`qa.py --ignore-size`，剔除分辨率只比画质）**：同 seed 5555、同 prompt，
> 896×1216 直出 20/26/36 步 = **92.0 / 90.6 / 91.0**，**步数 20 就饱和了**，再加步数是白等；
> hires denoise 0.35/0.45/0.55 = **69.0（判糊）/ 92.4 / 93.3**。**0.45 是可用下限、0.55 才是定稿值**：0.45 能过线但细节和笔触明显不如 0.55，赶时间可以退，别当常规。
> 另：同一 seed 下 hires 组构图明显更「推近」（裁到胸腰），直出组还能看到全身——hires 会吃掉边距，构图要预留。

```bash
$PY tools/draw_hq2.py --prompt "..." --loras "DeepseekChan_illust.safetensors:0.8" \
  --size 896x1216 --no-upscale --hires 1.68:0.55:26 --steps 20 --no-face --check
```

原理（记住这条就不会再走弯路）：

- 超分链实际是 `hires 1344x1824 → 4x 超分 5376 → bicubic 缩回 2048`，等于只放大 1.12 倍，**超分模型的锐化 halo 和硬边几乎原样留下**，这就是「锯齿」的来源
- `--no-upscale` 输出就是二次采样尺寸，1.68 × 896 = 1504、长边 2040，几乎正好 2048，全程零超分伪影
- 缩放算法保持默认 `bicubic`；`lanczos` 会在超分锐边后再锐一次，锯齿更严重
- **`--freeu` 会抹细节**：同组加 FreeU 只有 95.6，蝴蝶结蕾丝直接花掉，v170 上别开
- **超分模型（只在显式开 `--upscale` 时用）默认是 `4x_fatal_Anime_500000_G.pth`**（不是早年文档写的 4x-AnimeSharp）；但**2026-12-01 起超分默认关**，定稿别开。`MAX_SIDE=2048` 是硬上限，`--long-side` 改不大
- 这一档输出 1504x2040 约 2.6 MB，离 QQ 12 MB 上限很远

对比图在 `refs/pick/q_cmp3.jpg`（1:1 像素四列）。

---


## MCP 参数映射（QQ 侧 `comfy_draw` 用，2026-11-30 加）

桌面走命令行，QQ 两个会话走 MCP 的 `comfy_draw`（engine 默认 `hq2`，内部就是 `tools/draw_hq2.py`）。
同一条配置两种写法，别写成四不像：

| 目的 | 命令行（桌面） | MCP 参数（QQ） |
|---|---|---|
| 不吃超分模型 | `--no-upscale` | `upscale: false`（**2026-11-30 起已是默认**，不传也对） |
| 二次采样定稿 | `--hires 1.68:0.55:26` | `hires: "1.68:0.55:26"` |
| 步数 | `--steps 20`（20 步就饱和，36 步无增益） | `steps: 20` |
| 画幅 | `--size 896x1216`（或 `--framing`） | `framing: "portrait"`（默认 896×1216）/ full_body 832×1216 / square 1024² / landscape 1216×832 / wide 1344×768 |
| 采样器 / 调度器 | `--sampler euler_ancestral --scheduler normal`（**2026-12-02 改默认**） | `sampler: "euler_ancestral", scheduler: "normal"` |
| 修脸 | 加 `--no-face` | `face: false`。**2026-12-02 实测开关都是 95.3 分、脸无差别**，默认别再开 |
| 手部重绘 | `--hand` | `hand: true` / `hand_denoise: 0.5` |
| 构图结构审查 | `audit_sheet.py <图> --out=...` | `comfy_audit(path: "<图>")` |
| 技术分自检 | `--check` | `check: true`（默认开） |

一条可直接抄的定稿调用：

```json
{
  "prompt": "deepseekchan, 1girl, blue gradient wavy hair, blue eyes, whale fin ears, white lace maid apron, ...",
  "loras": ["DeepseekChan_illust.safetensors:0.8"],
  "size": "896x1216",
  "steps": 36,
  "hires": "1.68:0.55:26",
  "upscale": false,
  "face": false,
  "seed": 12345,
  "tag": "qq_final"
}
```

**历史坑**：`comfy_draw` 的 `upscale` 曾经默认 `true`（4x 超分再缩回 2048 = 只放大 1.12 倍），
超分模型的锐化 halo 会原样留在成片上，表现为睫毛台阶、蕾丝白边。默认值已改，也改了工具的说明文案，
但**如果哪天又看到 `upscale_model` 相关建议，先回来核对这一节**。

---

## 保真自检（img2img / 参考图编辑必过，2026-11-30 加）

**为什么加**：光辉底模（`waiIllustriousSDXL_v170`）做 img2img 时，denoise 一上去就会偷偷改细节——脸被重画、鲸鳍耳位移、围裙刺绣消失、裙摆配色变。`fish_check` 只量亮度、饱和、噪点，**这些它一分都不扣**。所以补一关结构保真。

```bash
$PY tools/fidelity_check.py --src refs/1769.png --gen refs/out/xxx.png --denoise 0.55
# --json        机器读
# --min-ssim 0.85  低于它退出码 1，供脚本拦截
```

**输出**：`SSIM`（结构相似度，1.0=没动）、`EDGE_F1`（边缘重合，看线条结构还在不在）、`RGB 色偏 / 饱和度变化`、`改动最大块`（九宫格里哪块改最狠）。

**判定线**：

| 判定 | SSIM | 含义 |
|---|---|---|
| KEEP | ≥ 0.88 | 结构保住，适合“只改表情/光线/质感” |
| WARN | 0.72–0.88 | 改动可见，逐块核对脸、饰品、配色 |
| FAIL | < 0.72 | 基本等于重画，别指望原图细节还在 |

**实测参考**（`refs/1769.png` → 896x1216，denoise 0.55）：SSIM **0.727 WARN**，改动最大块 0.393——技术分 92.1 看着漂亮，但结构已经动了，这正是它要抓的。

**已接进出图链路**（2026-12-05 改）：

- `comfy_flow.py draw --image ...` 自动算并打印 `FIDELITY=0.727 VERDICT=WARN WORST=10(0.393) PANEL=whole`
- `--min-fidelity 0.85` 硬拦：低于即判不合格并删图；**算不出分（源图/成图读不出来）也算不合格**，不假装通过
- `--no-fidelity` 关闭；**它和 `--min-fidelity` 同时给会直接报错**（自相矛盾，不许静默放行）
- `restyle` 不再整个跳过：照常算并打印，只有显式给 `--min-fidelity` 才当硬门槛
- **双参考拼版只比左栏角色本体**：`refs.py compose` 出来的「左角色+右服装/姿势」是喂采样用的多面板输入，
  整张算 SSIM 会把另一半参考图和中缝也算进去，合法换装/换姿势必然被判「重画」。
  MCP 直接传 `--fidelity-src <原角色图>`；命令行没给时只比左栏（`PANEL=left`），整图分数单独报成
  `whole_ssim` 仅供参考。**全图 SSIM ≠ 锁脸**：换衣服换姿势会自然掉分，脸换个人只要构图相近反而可能高分——
  分数只抓「改过头」，像不像必须人眼看。
- 普通照片里的竖灰线**不会**被当成拼版：只有 compose 写进去的布局元数据才算，旧拼版要显式
  `--paired-reference` 才按灰缝认栏
- MCP `comfy_draw` 对应参数：`fidelity: false` 关，`min_fidelity: 0.85` 拦（两者同传直接报错）

**注意**：源图和成图比例不一致时，SSIM 会被构图差异拉低（不是细节问题）。**同比例对比才准**；换画幅的图只看 EDGE_F1 和改动最大块。

---

## 质量闸：85 分不是放行条（2026-12-05 定）

技术分只量曝光/锐度/噪声/色偏，**测不了解剖**（裆部崩成肉柱的图照样 100 分）。所以「能不能发」由 `qa.py` 一条判定决定，出图入口和桥接发图口读的是**同一条按 sha256 记下的记录**。

| 判定 | 含义 | 能不能普通发 |
|---|---|---|
| `PASS` | 技术 ≥85 且结构预筛没抓到硬缺陷 | 能 |
| `WARN` | 技术 ≥85，只有提示项（漏检/手少/构图） | 能，回执带提醒 |
| `NEED_EYES` | 技术过关但必须过 13 块拼版（露骨图 / 结构存疑 / 检测器不可用） | **不能**，除非复核确认 |
| `FAIL` | 技术分不够、多脸多手、参数关缩水、文件不可读 | 永远不能 |

- **NEED_EYES 的复核是两步**：`comfy_audit(path)` 先把 13 块拼版（含 HAND 手部放大）真的返回给你看（并记「看过」），逐块确认后再 `comfy_audit(path, confirm=true)` 记账。**只出拼版不算确认，口头说看过不算**；换掉文件内容（sha 变了）旧确认立即失效；FAIL 的图确认也救不回来。
- **FAIL 不给可发路径**：失败回执里是 `REJECTED=<路径>（诊断用）` + 预览，不再有标准 `PATH=`，别照抄去发。
- **检测器不可用**（没 torch/ultralytics 或预筛跑挂）→ 自动降成 `NEED_EYES`，不拿「技术分高」冒充「结构看过了」。
- **覆盖所有会落到 `refs/out` 的入口**：`comfy_draw`、`comfy_graph`、`comfy_upscale` 都跑同一份判定并记账。
- **老图兼容**：改造前的生成图没有记录，桥接发图时会**当场复审一次**，真合格才放；网图、QQ 上传原图、refs/pick 素材、视频不受影响。
- **失败候选清理**：`--check` 下每张自己没达标的候选当场删掉（只删本次自己产的），保留最终通过那张；`--keep-failed` 才全留。开 `--check`/`--min-fidelity` 时 `--batch` 强制为 1（多张只有第一张会被评分，其余会绕过质量关）。

---

## denoise 甜点（2026-11-12 实测）

| 目的 | 参数 | denoise |
|---|---|---|
| 保她本人，只改表情和光线 | `draw --image refs/fish_square.png` | 0.55 |
| 脸最像她，服装可以重搭 | 同上 | 0.75 |
| 换姿势、大改构图 | 线稿 img2img | 0.88（会崩，慎用） |
| 只要一张蓝发女仆 | **已无可用 LoRA**：她专属那条 `deepseek_maid_outfit` 已删；`jyojifuku` 经 Civitai 核实是「女孩衣服」不是女仆装，别拿来顶替。要女仆装只能靠 prompt 描述 | — |

- **出图尺寸统一长边 2048**：约 2.5 MB，离 QQ 发图 12 MB 上限很远。**不要输出 4096**——实测 10.7 MB，复杂图必超限。
- img2img 输出跟源图尺寸，所以**源图一律用 `refs/fish_square.png`**。
- 手部 LoRA `detailed hand focus style illustriousXL v1.1` 用 `--lora "...:0.35"` 挂，手指明显收敛；觉得画风被带偏就去掉。
- **要复现同一张图**：`edit_image` 没有 seed 参数，改用命令行：
  `$PY tools/comfy_flow.py draw --image refs/fish_square.png --seed 777001 --tag repro --prompt "..."`
  同 seed 输出完全一致；`--check` 会出完图自动自检。
- `fish_square.png` 由**官方立绘 `refs/1769.png`（1086×1448）等比缩放到 1024 高、居中贴在 1024×1024 纯白画布**得到，不是 AI 生成的图。四角纯白，白底无缝。**不要再拿 AI 自己生成的图当锚点**（会一路传成「标准动漫脸」，越画越不像她）。
- `refs/04-04-detailed-short-maid.png`、`05-05-chibi-blue-maid.png` 是三视图设定稿（带 FRONT/SIDE/BACK 文字），**只能当结构参考，绝不能当出图源图**，否则会画出三胞胎。
- `fish_official.png` / `fish_tachie.png` **已不在盘上**（2026-11-30 全盘核查确认），别再引用；身份比对一律用 `refs/1769.png`。
- 0.88 档会把参考图的画框、碎字、海报边自己画出来，negative 里已加 `border, frame, panel borders, comic panel, speech bubble` 压制，但仍以 0.55/0.75 为主。

---

## 锁姿势用线稿（ControlNet canny）

1439 张线稿是**完整人形轮廓线稿**（有肌肉、手指、脚趾），不是火柴人骨架，所以 openpose 控制网吃不下它们。正确用法：把线稿当 img2img 源图，或走 canny。

```bash
$PY tools/refs.py stage full_sexy_P040_front   # 线稿进 refs/pick/
$PY tools/comfy_flow.py draw --controlnet canny --cn-image refs/pick/full_sexy_P040_front.png --cn-strength 0.5 --prompt "..." --size 832x1216 --check
# 双人
$PY tools/refs.py stage pair60_P001_front
$PY tools/comfy_flow.py draw --image refs/pick/pair60_P001_front.png --prompt "2girls, ..." --denoise 0.88 --check
```

- **ControlNet strength 固定 0.5**，别调高——两个 canny/openpose 模型在 Illustrious 上 >0.6 就糊成雾，0.85 直接崩，这是模型特性
- 引擎内部已做 `Canny` 预处理（线稿 → 黑底白边），直接喂原线稿即可
- 线稿是完整人形轮廓不是骨架点，双人用 `pose_pair`
- 尺寸跟线稿比例走（832×1216），别硬塞 1024 方形
- 每组 5 机位：`_front / _side / _diag / _low / _high`，换机位只换文件名
- prompt 必须写清「几个人、谁在左谁在右、各自发色+服装」，SDXL 不会自己分配角色；双人写 `2girls, standing face to face, one lifting one leg`
- 线稿 img2img 的 denoise 0.88 是甜点：0.82 只出黑白线稿，0.92 上色但配色乱跑，0.95+ 结构漂

## 深度图锁姿势 + 双 ControlNet（2026-12-01 实测）

深蹲、桥式、团身仰翻这类反人类姿势，**纯文字必崩**。深度图能一把锁住：

```bash
# 深度图在 refs/depth/（1320 张，与姿势图同 stem，在工作区内不用 stage）
$PY tools/comfy_flow.py draw --controlnet depth \
  --cn-image refs/depth/full_sexy_P066_side.png \
  --cn-strength 0.6 --cn-end 0.65 --prompt "..." --size 896x1216 --check
```

**参数是硬结论，别乱调**：

| 参数 | 值 | 原因 |
|---|---|---|
| `--cn-strength` | **0.6** | 0.8 会把头锁成「无五官的蛋」——深度图的头本来就是个光滑圆球 |
| `--cn-end` | **0.65** | 0.65 就放手，留后段步数让脸自己长出来；全程 1.0 脸必糊 |
| 尺寸 | 896×1216 | 深度图是 900×1200，比例对上不拉伸 |

同一 seed 同 prompt 实测（桥式高抬胯，`full_sexy_P066_side`）：

| 做法 | 姿势 | 脸 | 技术分 |
|---|---|---|---|
| 纯文字 | ❌ 崩成裆部特写 | 裁掉 | 88.5 |
| depth 0.8 / 全程 | ✅ 对 | ❌ 光头蛋 | 74.6 |
| depth 0.6 / end 0.65 | ✅ 对 | ✅ 正常 | 80.1 |

**双 ControlNet 串联（2026-12-01 加）**：第一个的 pos/neg 直接喂给第二个。

```bash
$PY tools/comfy_flow.py draw --controlnet depth  --cn-image refs/depth/X.png --cn-strength 0.6 --cn-end 0.65 \
                          --controlnet2 canny --cn-image2 refs/pick/lineart.png --cn-strength2 0.3 --cn-end2 0.5 \
                          --prompt "..."

# 注意：双挂实测 82.6 分（单挂 depth 0.6 是 90.1），头脸会畸变、背景被压平。
# 能不能双挂取决于素材，不是为了"更准"就默认挂两个；openpose 本机没有素材，别写它。
```

- 第二个强度**必须压到 0.25~0.35**，双强约束会把人体锁成塑料、失去自然弯曲
- **canny 只能喂线稿不能喂照片**：喂照片算出来的全是皮肤褶皱边，实测把画面压成粉红扁平填色（62.7 分）
- **姿势库那 1439 张是「人偶线稿」（白底黑线 + 球形关节），不是 openpose 骨架**：openpose 要的是黑底彩色关节点（红颈/蓝右臂/绿左臂），靠颜色编码分左右，人偶线稿没有这套编码，喂进去无效
- **人偶线稿的正解是 canny**（本来就写着），实测喂照片会崩、喂人偶线稿就稳：桥式同 seed 对比 `canny+照片 62.7` vs `canny+人偶线稿 76.1`（姿势都准，后者眼睛被线稿眼线带歪，加 `eyes open, red eyes` 修）
- canny 喂人偶线稿用 `--cn-strength 0.5`；分数偏低多是空墙/地板让亮度标准差变小，不是画质问题
- **openpose 这条暂时封着**：没有骨架素材，也没装预处理器节点（custom_nodes 只有 GGUF/Impact-Pack/yesha_auto_lora，没有 controlnet_aux）；要用得先装 aux 或用 YOLO-pose 现算骨架
- 双 CN 默认不开，只在「既要形体准又要关节准」时才上；单挂 depth 已经够常规需求

---

## 全身构图三种做法（2026-12-02 实测，890×1216 同 seed 6666）

| 做法 | 画质分（剔除尺寸） | 结果 |
|---|---|---|
| 纯文字加 `full body, from head to toe` | 87.5 | 全身成立，但**配色会漂**（该例整张偏红，色偏 94） |
| 线稿 + canny 0.5 | 87.6 | 姿势与线稿一致、脸最准；画面偏平 |
| 深度图 + 0.6/end 0.65 | **90.1** | 姿势精确、细节最多；脸容易被压扁 |
| 双挂（depth 0.6 / canny 0.3） | **82.6 FAIL** | 姿势锁死但**头和脸被拉变形**、背景压成单色，明暗层次不够 |

用法：普通站姿纯文字加 `full body` 就够；**姿势明确或构图重要时上深度图**（细节），**脸必须准就上 canny**。别指望措辞能锁住复杂姿势——那是 ControlNet 的活。

**双挂不划算（2026-12-02 实测）**：depth 0.6 + canny 0.3 只有 82.6 分，比任一单挂都低，头脸被两路约束同时拉扯变形、背景明暗层次也掉。两路信息本来就同源，叠加只是互相打架，**除非单挂反复失败，否则不要双挂**。

## 仍需留意的问题

- **传子目录 LoRA 必须用反斜杠**（2026-12-02 实测）：`--loras "角色/本人/X.safetensors:0.8"` 会被 ComfyUI 拒成 `Value not in list`，并回一长串候选；写成 `角色\本人\X.safetensors` 或干脆只传文件名 `X.safetensors` 都对。

1. **graph 提交前必须先 upload** — LoadImage 只认 ComfyUI `input` 目录里的文件，`refs/out` 里的读不到
2. **跨底座叠 LoRA 必糊** — qwen 的 LoRA 只能配 qwen 底座，sdxl 的只能配 Illustrious
3. **Illustrious 只吃 danbooru 英文标签** — 中文提示词在这条线上没用（中文优先是千问那条线的事，别混）
4. **`catalog --kind upscale` 报错** — 不支持这个 kind，超分模型要查 `/object_info/UpscaleModelLoader`
5. **mcp-comfy 默认 disabled** — `~/.dsh/profiles/desktop/cordis.patch.yml` 里 `id: mcp-comfy` 的 `disabled` 必须是 `false`；改完热重载有时 MCP 客户端不重连，命令行这条路不受影响



## 参数速查表（2026-12-02 实测重写）

所有出图参数只看这张表，别翻旧笔记。

### 文生图（`draw_hq2.py`，二次元 / LoRA 角色）

底模 + LoRA 直出就能用，**参数只是决定尺寸和有没有锯齿**，不是靠堆模块提质量。三档：

| 档 | 命令参数 | 实测 |
|---|---|---|
| **试稿（最快）** | `--size 1024x1536 --no-hires`（其余默认） | 92.8 分 / 1024×1536，长边 1536 已过自检 |
| **定稿（默认，2026-12-02 锁死）** | 全部是默认值，只写 `--prompt` / `--loras` / `--check` 即可（896×1216 / 20 步 / hires 1.68:0.55:26 / 不超分 / 不开 FaceDetailer） | **100 分** / 1504×2040（同 seed 与旧档 36步/0.45 同分） |
| 可选 | `896x1216` 且不 hires | 不判不合格（尺寸不参与判分）；细节比 hires 版少一档，赶时间可用 |

| 参数 | 怎么定 | 依据 |
|---|---|---|
| `--size` | 定稿 `896x1216`（hires 后 1504×2040）；试稿 `1024x1536` | 尺寸不参与判分，选大的只为细节 |
| `--steps` | **20（已锁死为默认）** | 只比画质时 20/26/36 = 92.0/90.6/91.0，20 步饱和；锯齿靠 hires 兜，不靠堆步数 |
| `--hires` | 定稿 `1.68:0.55:26`（denoise 已锁默认），**scale 或 steps 缩水必出锯齿** | 参数关会抓，缩水压 69 分 |
| hires denoise | **0.55（已锁死为默认）**，别低于 0.45 | 实测 0.35 判糊（69 分）、0.45→92.4、0.55→93.3 |
| `--face` | **默认就是关的，不用加任何 flag** | 实测开关同分、脸无差别；只在脸占比大又糊时手动加 `--face`。**MCP 传 face=true 现在真的会落 `--face`**（以前只走 `--no-face` 分支，等于开了也不修） |
| `--upscale` | **不加** | 默认关；超分把画面磨平。**MCP 传 `upscale=true` 现在真的会落 `--upscale`**，数字（如 1536）会同时落 `--upscale --long-side 1536`（以前只改长边、根本没超分） |
| `--check` | 加 | 及格 85，不过换 seed 重画 3 次 |
| 元数据 | 自动写 | PNG 带 `dsh_hires/dsh_steps/dsh_engine`，自检据此判缩水 |

### 总检（一条命令）

| 命令 | 作用 |
|---|---|
| `qa.py <图>` | 技术分 + 参数关 + YOLO 结构（脸/手数量），三项全过才 PASS |
| `qa.py <图> --sheet` | 再出 13 块结构拼版（九宫格+FACE+CROTCH+HAND），供人眼过指头/裆部/多耳 |
| `qa.py <图> --faces 2` | 双人图 |
| `qa.py <图> --no-prescreen` | 跳过 YOLO（没装 torch 时） |
| `qa.py <图> --ignore-size` | 2026-12-03 起**已无实际作用**（尺寸本来就不计分了），参数保留兼容 |

**三态判定（2026-12-03 加，比自己猜分要紧）**：总检输出三种结果，别只看分数——

| 结果 | 含义 | 该做什么 |
|---|---|---|
| `PASS` | 技术关全过且不是露骨图 | 可以发 |
| `NEED_EYES` | 技术过关，但**必须人眼过 13 块拼版** | 跑 `audit_sheet.py` 逐块看裆部/四肢/手指，看完再决定 |
| `FAIL` | 不许发 | 换 seed 或换构图重画 |

露骨图（正向里出现 nude / pussy / nipple / spread legs 等）**永远不会给自动 PASS**，脚本会强制转 `NEED_EYES` 并自动出 `refs/pick/audit_*.jpg`；退出码 0/2/1 对应三态，自动化流程要把 2 当「未完成」。

### 图生图 / 改图（`comfy_flow.py draw`）

| 场景 | 底座 | 关键参数 |
|---|---|---|
| 换装保脸保场景 | qwen21（默认） | 自动 `edit_mode=restyle`；`--image` 传源图 |
| 光辉 img2img | 加 `--base illustrious` | `--denoise 0.55`（0.52 只改边缘、0.64 会改坏配饰） |
| 线稿重绘 | 光辉 | `--denoise 0.88`（0.82 只出黑白、0.92 配色乱跑） |
| 保真硬拦 | 任意 | `--min-fidelity 0.85`（KEEP≥0.88 / WARN 0.72–0.88 / FAIL<0.72） |

### 锁姿势（ControlNet）

| 素材 | 参数 | 备注 |
|---|---|---|
| 人偶线稿（1439 张） | `--controlnet canny --cn-strength 0.5` | 只喂线稿，喂照片会压成扁平填色 |
| 深度图（1320 张） | `--controlnet depth --cn-strength 0.6 --cn-end 0.65` | 0.8 或 end 1.0 会把头锁成无五官的蛋 |
| 双挂 | `--controlnet2 ... --cn-strength2 0.25~0.35` | 第二个超过 0.4 会把人体锁成塑料 |
| 骨架 | 无法用 | 本机无骨架素材、无预处理器节点 |

### 取素材（`refs.py`）

| 命令 | 用途 |
|---|---|
| `refs.py tags <ID或中文名>` | 任意素材 → 英文 tag（服装走 en、姿势走 pose_tags、脸走发型词表） |
| `refs.py pose-lock <名>` | 找齐人偶线稿+深度图并打印出图命令 |
| `refs.py stage <ID>` | 工作区外素材复制进 `refs/pick/` 才能当 `--image` |
| `pose_tags.py lookup <中文名>` | 姿势中文名 → danbooru tag |

---

## 附录·实测记录（正文的结论都出自这里，别再重复测一遍）

### A. 超分 vs hires（2026-11-30）

同 seed 12345 五组对照（光辉 v170 + 她的 LoRA 0.8，896x1216，1:1 像素看）：

| 组 | 配置 | 分 | 尺寸 | 观察 |
|---|---|---|---|---|
| BASE | 旧默认·对照组（超分 4x_fatal_Anime + hires 1.5:0.4:18） | 97.6 | 1508x2048 | **睫毛像台阶、蕾丝白边硬，锯齿明显** |
| G | 无超分 + hires 1.68:0.35:22 | 98.3 | 1504x2040 | 干净无锯齿，细节中等 |
| **FIN** | **无超分 + hires 1.68:0.45:26 + 36 步** | **97.8** | **1504x2040** | **睫毛根根分明、布料褶皱最丰富、零锯齿** |
| H | 无超分 + hires 1.68:0.5:24 | 96.5 | 1504x2040 | 细节更多但蕾丝开始变形 |
| I | realesr-general-x4v3 + hires 1.5:0.38:20 | 95.6 | 1508x2048 | 最软最糊 |

对比图存 `refs/pick/q_cmp3.jpg`（1:1 像素四列）、`refs/pick/q_cmp4.jpg`（0.35/0.45/0.50 三列），定稿图 `refs/out/q_fin_00001_.png`。

### B. 底模 + LoRA 到底够不够（2026-12-02）

同角色、同 prompt、同 seed 7001：

| 配置 | 技术分 | 尺寸 |
|---|---|---|
| hires 1.68/0.45/26 + 36 步，FaceDetailer 开 | 95.3 | 1504×2040 |
| 同上，`--no-face` | **95.3** | 1504×2040 |
| 1024×1536 + 30 步，不 hires | 92.8 | 1024×1536 |
| 896×1216 直出不 hires | 69.0 | 896×1216 |

### C. 只比画质（`qa.py --ignore-size`，2026-12-02，seed 5555）

| 配置 | 分 |
|---|---|
| 896×1216 直出 20 / 26 / 36 步 | 92.0 / 90.6 / 91.0 |
| hires denoise 0.35 / 0.45 / 0.55 | 69.0（判糊）/ 92.4 / 93.3 |

### D. 已废弃、别再照抄的说法

- 「`--hires` 会糊，要清晰别用」——**反了**，hires 正是画质正解，缩水才出锯齿。
- 「中文提示词没用」——对 SDXL 线成立，对千问线不成立，别混。
- 「加 FreeU 更好」——实测抹细节（95.6），v170 上别开。
- 「openpose 锁姿势」——本机没骨架素材也没预处理器，用不了；人偶线稿走 canny。

### 底座守卫（2026-12-04 加）

> 与出图无关但同属控制台改动：LoRA 页旁边新增「群友外号」页（`state/member-aliases.json` 可视化编辑），见 `AGENTS.md` 同名条目。

光辉链路只吃 SDXL/Illustrious 底的 LoRA。千问（`qwen_image_2`）和 H3 视频 LoRA 现在**在提交前就被拦死**，四条路共用同一份判定和同一句文案：`comfy_flow.py draw` 的文生图 / 图生图、`draw_hq2.py`、`comfy_flow.py graph`（手写节点图按 `lora_name` 扫），以及 MCP 的 `comfy_draw`（自己不校验，直接回传 Python 的报错）。报错写明「当前底模 → 哪条需要哪个底模」，`--allow-mismatch`（MCP `allow_mismatch: true`）才放行。判定三级（文件头 `ss_base_model_version` → `lora-meta.json` 的 `base` → 文件名），所以绝区零那批只写 `_IL` 后缀的卡也能正确认成光辉。控制台 LoRA 页的「当前底模」下拉会把不匹配的卡标红。

### 画质增强 LoRA 实测（2026-12-03，同角色同 seed 20261203）

测试条件：光辉 `waiIllustriousSDXL_v170` + 星见雅角色卡 0.8，`896x1216 + hires 1.68/0.55/26 + 20 步`，只在末尾追加一条画质 LoRA，量化指标取整图拉普拉斯均值（锐度）与 3×3 高频残差均值（细节能量）。

| LoRA（Civitai） | 权重 | 锐度 | 高频细节 | 观感结论 |
|---|---|---|---|---|
| 基线（不挂） | — | 5.03 | 1.43 | 参照 |
| **Add Detail - Slider (Illustrious)** | **0.9** | **5.40 (+7%)** | **1.56 (+9%)** | **唯一值得挂：发丝、睫毛、衣褶明显更清楚，画风不变** |
| Add Detail - Slider | 0.6 | 5.21 | 1.48 | 有提升但不如 0.9 明显 |
| Detail Tweaker Illustrious v3 | 0.6 | 4.39 | 1.23 | **变糊**：推成半写实，线条变软、皮肤出高光 |
| AQM Masterpiece [illus] v1 | 0.6 | 5.03 | 1.44 | 只加腮红和皮肤光泽，细节不变 |
| AQM Best Quality [illus] v1 | 0.7 | 5.00 | 1.42 | 与基线持平 |
| Eye detail (eye_focus, illus) | 0.5 | 4.99 | 1.41 | 与基线持平，特写眼睛再试 |

**结论**：光辉底模 + 角色 LoRA + hires 1.68 本身细节已经够，命令行和 MCP 默认不叠加画质 LoRA。需要加强细节时，CLI 用 `--quality on` 或 MCP 用 `quality: true`，会加 `非角色\风格画质\add_detail_slider_illustrious_v1.2.safetensors`，权重 0.9。已手动挂这条时保留手动权重。**风格与画质类 LoRA 没有触发词。**
