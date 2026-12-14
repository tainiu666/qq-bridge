# 自建工作流出图（ComfyUI 直连）

> 2026-11-15 起，群聊里的画图不再「挑一个预设 workflow 名字」。
> 预设那套（参考图-竖版/平衡/重绘/强锁定、ILL-姿势上色/换装、角色-XXX、千问-写实人像）
> 把画风、构图、denoise 全焊死在 JSON 里，每张图一个味儿；现在改成现场拼节点图。

## 一、两条链路各干什么

| 场景 | 入口 | 说明 |
|---|---|---|
| 群聊 / 私聊里画图 | MCP `comfy_draw` | 默认用光辉和 `engine=hq2`，img2img、ControlNet 或显式选千问时切 `flow` |
| 插画文生图定稿 | `tools/draw_hq2.py` | 两段 hires、FaceDetailer 和 4x_fatal_Anime |
| 要 img2img / ControlNet / 换底座 | `tools/comfy_flow.py` | 积木引擎，参数即积木 |
| 桌面会话、群聊兜底、或 ComfyUI 没开 | `generate_image` / `edit_image`（dsh-image-gen；通道见 profile 的 image-gen 行，当前 openai-compat / gpt-image-2.6） | 保底；本地能出就别走云端 |

### 两个引擎的选择（2026-11-18 定稿）

| | `engine=hq2`（默认） | `engine=flow` |
|---|---|---|
| 文生图 | ✅ 画质最好 | ✅ |
| img2img / ControlNet | ❌ | ✅ |
| qwen21 写实文生图和参考编辑 | ❌ | ✅ |
| 节点 | 两段 hires、FaceDetailer、超分。FreeU 可选 | 单段采样，可选二次采样和超分 |

传了 `image` / `controlnet` / `base="qwen21"` 时**自动走 flow**，不用手动指定。

### 两个底模怎么分工

| 底模 | 体积 | 用在什么上 | 怎么选 |
|---|---|---|---|
| `waiIllustriousSDXL_v170` | 6.5 G | 默认底模，包括画大肥鱼、写实风和改图 | 省略 `base` 或填写 `illustrious` |
| `qwen_image_2.1_int8` | 6.8 G | 主人点名千问后的写实文生图和参考编辑 | 显式传 `base="qwen21"`，改图另传 `edit_mode` |

- **以前的 `Illustrious-XL-v1.0` 和 wai 的 v130 都已不在磁盘上**（v130 在 2026-11-23 被 v170 取代并删除）。`comfy_flow.py` 现在显式默认 `waiIllustriousSDXL_v170`，不再靠名字子串去猜。
- **qwen21 不能删**：它是本地唯一不审核的写实通道。云端 `dashscope` 碰到露骨词直接被绿网 `400 DataInspectionFailed`，写实又要尺度只剩本地这条。当前已安装 9 个千问图片 LoRA，其中 `Qwen2.1_Anything2RealCharacters`、`Manga to Photo` 是「二次元转真人」，SDXL 系做不到。
- `qwen3vl_8b_fp8_scaled`（8.71 G）**已于 2026-11-18 删除**。同底模同 prompt 同 seed 实测：fp8 78 秒、int8 71 秒、脸部放大画质肉眼无差。根因是 **3070 属 Ampere 架构，fp8 tensor core 是 Ada(40系)/Hopper 才有**，30 系跑 fp8 只能先反量化回 fp16 再算——付了量化精度的代价，拿不到速度好处。现在只留 `qwen3vl_8b_int8_convrot`。

### 先选构图，再选底模和素材

下面的数字都是起点。尺寸、采样器、步数、CFG、重绘强度、LoRA 权重、控制强度和超分都可以随画面调整。

| 想拍成什么样 | `framing` / `--framing` | 超分前尺寸 |
|---|---|---|
| 头像、方构图 | `square` | 1024×1024 |
| 人像、半身 | `portrait` | 896×1216 |
| 单人全身、竖版 | `full_body` | 832×1216 |
| 双人并排、需要交代环境 | `landscape` | 1216×832 |
| 空间感更强的宽景 | `wide` | 1344×768 |

画布比例跟画面走。这几档都约 1MP，可用 `size` 覆盖。参考编辑默认采用角色原图比例。角色需要按名字绘制时，用 `comfy_catalog(kind="lora", query="关键词")` 查兼容底座与触发词。

### 已调校的 LoRA

`comfy_catalog(kind="lora", query="关键词")` 支持中文别名，返回推荐权重和用法。CLI 的 `catalog --kind lora --json` 读取同一份设置。

| 选用名称 | 默认权重 | 用法 |
|---|---:|---|
| 大肥鱼 | 0.8 | 自动补 `deepseekchan`。按需从目录取 `outfit_trigger` 加到正向词。换装省略服装词。保原立绘裙长或脸型时，用官方立绘低强度重绘。 |
| 胡桃 | 0.8 | 自动补 `genshin hutao`。服装和构图写进正向词。 |
| 手部细节 | 0.35 | 手部是重点时可单独试挂。温室托盘样图里加挂后手型没有明显改善。 |

QQ 定稿选用上面的角色 LoRA 时，默认只使用选中的 LoRA。`quality=true` 可额外加 Detail Slider 0.3。显式填写 `weight` 会覆盖推荐值。温室样图中 0.8 保留了托盘上的壶和杯，0.95 只保留了杯。胡桃同 seed 样图加滑块后领口发生了变化，两张技术分均为 100。

### Qwen LoRA 和真人化

主人明确指定本次用千问后，QQ 用 `comfy_catalog(kind="lora", base="qwen21")` 查本机图片模型的 LoRA。命令行用 `tools/comfy_flow.py catalog --kind lora --base qwen21`。清单里的推荐权重来自本机对照，显式权重优先。

| 用途 | LoRA 别名 | 起始权重 |
|---|---|---:|
| 纪实人像、街拍、自然光 | Qwen 写实质感（Ricklistic） | 0.65 |
| 写实图的光影调色 | Qwen 电影质感（High quality_movie） | 0.45 |
| 柔和的亚洲人像近景 | Qwen 亚洲人像（Hina） | 0.55 |
| 线条干净的动漫插画 | Qwen Nick 动漫 | 0.60 |
| 轮廓和色块鲜明的卡牌插画 | Qwen 原神TCG画风 | 0.65 |

新三条在 832×1024 同 seed 对照中都通过技术自检。Hina 让温室人像的光线和皮肤更柔。Nick 简化了奇幻插画的细碎笔触，TCG 形成更清楚的轮廓和色块。TCG 的 `genshintcg_style` 触发词由工具自动补入。目录里的通用 LoRA v1 和鲸鱼 LoRA 仍可手动选择，具体效果待对照验证。

写实文生图默认 20 步、CFG 2.5、Euler/Simple。雨窗人像同 seed 测试里，两条 LoRA 主要改变光影、织物和背景细节。CFG 1 的样片暗部和饱和度不足，未通过技术自检，所以保留 CFG 2.5。使用 `edit_mode="restyle"` 把一张插画转成照片或其他画风，提示词说明要保留的五官、发型、服装和构图。大肥鱼立绘的真人化对照中，Manga to Photo（0.45）和 Anything2RealCharacters（0.4）引入了侧边竖条。两条转换 LoRA 继续留在目录供选用。

单独把选中的底图超分时，可用 `comfy_upscale` 的 `upscale_model` 选像素模型且维持原 seed。雨窗人像用 4x-UltraSharp 和 RealESRGAN_x4plus 放大到长边 2048，技术分分别为 82.1 和 81.7，默认仍用 4x-UltraSharp。

在 QQ 里用 `refs_search` 找素材，再用 `refs_pick(name="素材 ID")` 查看预览并取得工作区路径。姿势轮廓用 Canny（**OpenPose 本机用不了，没骨架素材也没装预处理器**）。对照 LoRA 时可固定 seed，把 `hires`、`face`、`hand`、`upscale` 都设为 `false` 查看底图。选中后用 `comfy_upscale(path=底图路径)` 做像素超分，默认成片长边 2048。

`qq_list_loras` 和控制台卡片、表格视图的「复制调用」共用同一份示例。光辉与千问示例各自指定 `comfy_draw` 的 `base`。检查本地媒体依赖状态可用 `qq_selfcheck`，传当前会话 `key` 和 `token`。

### 换装或换姿势时保留角色身份

默认用光辉，把角色原图填 `image`，在提示词里描述要改的部分和要保留的五官、发型。小改可以从 `denoise=0.55` 试起，换姿势可用 Canny 线稿辅助，成片要对照脸和指定改动。

主人明确点名用千问时，QQ 传 `base="qwen21"` 和 `image`。换装用 `edit_mode="outfit"`，换姿势用 `edit_mode="pose"`。可以直接在提示词里写新衣服或动作。给了第二张服装或姿势参考时用 `edit_reference`，图库素材先用 `refs_pick` 取工作区路径。工具生成一张合成参考图，编码前识别左边角色和右边指南。这样姿势线稿的头、无头人台和左右排版都会与角色身份区分开。

把要改的内容写具体，例如“画面右边的手举过头顶，左边叉腰，保留原来的眼睛、发型和长裙”。换装只写衣服时，顺手写清希望保留的手脚位置和角度。本地 Qwen 参考编辑用文字指定改动，省略 `denoise`、SDXL LoRA 和 ControlNet。出图后用 `comfy_compare` 对照角色原图，为脸、动作或服装不符合的成图返工。

只有一张角色图时，命令行用 `comfy_flow.py draw --base qwen21 --edit-mode outfit --image 角色图 --prompt 改动说明 --check`。另有参考时先 `refs.py stage 素材ID`，再 `refs.py compose 素材ID --her 角色图`。把合成图作为唯一的 `--image`，同时加 `--paired-reference`。姿势用 `--edit-mode pose`。

### 按画面选局部重绘

保原立绘只改打光时，可从普通图生图的 `denoise=0.55` 试起。要从零画新场景时，可以用角色 LoRA 和姿势引导。

HQ2 的 `face_denoise`、`hand_denoise` 可以分别控制脸、手的重绘。特写已清楚时可用 `face=false` 保留五官。全身图可视脸部大小启用 hires 或修脸。用 `hand=true` 处理明确要看清的手部动作，或在底图暴露出手部问题时试用。出图返回实际采样器、步数、CFG 和局部重绘设置。

## 二、引擎：`tools/comfy_flow.py`

```bash
PY="C:/Users/TaiNiu/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/python/python.exe"

$PY tools/comfy_flow.py catalog                 # 全部模型/采样器
$PY tools/comfy_flow.py catalog --kind lora     # 只看 LoRA（带底座标签）
$PY tools/comfy_flow.py nodes -k qwen           # 搜节点
$PY tools/comfy_flow.py nodes --name TextEncodeQwenImage21   # 看签名
$PY tools/comfy_flow.py draw --prompt "..." --dry-run        # 只打印节点图
$PY tools/comfy_flow.py graph --file my_graph.json           # 提交手写节点图
$PY tools/comfy_flow.py check refs/out/xxx.png               # 技术自检
$PY tools/comfy_flow.py upscale refs/out/xxx.png   # 只放大选中的成图
```

### draw 的积木

| 参数 | 作用 | 备注 |
|---|---|---|
| `--base illustrious\|qwen21` | 底模 | 不填按 `--lora` 底座推断，都没有则 illustrious |
| `--lora 名[:权重]` | 叠 LoRA，可重复 | 支持已调校的别名和推荐权重 |
| `--prompt` / `--prompt-file` | 正向词 | 必填 |
| `--negative` | 追加负向 | 内置通用负面已在 |
| `--raw-negative` | 只用自己给的负向 | |
| `--size WxH` / `--framing` | 采样尺寸 | 显式尺寸优先；无任何参考与设定时 illustrious 832×1216 / qwen 1024×1024 |
| `--steps --cfg --sampler --scheduler --seed` | 采样参数 | 不填走档位默认 |
| `--image 源图` | img2img | 素材库原图先 stage 到 refs/pick；同理适用于 `--cn-image` |
| `--edit-mode outfit/pose/restyle` | 参考编辑 | Qwen2.1 按原图换装、换姿势或换画风 |
| `--paired-reference` | 组合参考图 | `--image` 传 `refs.py compose` 输出 |
| `--denoise` | 重绘强度 | 仅 img2img；**有源图自适应**（见下） |
| `--controlnet canny\|depth` | 控制网 | 需配 `--cn-image`；canny 固定 0.5、depth 0.6/end 0.65。**openpose 本机用不了** |
| `--cn-strength` / `--cn-start` / `--cn-end` | 控制权重和采样区间 | 省略时从 0 控制到 1，默认权重 0.5 |
| `--hires 1.5:0.45:12` | latent 放大 + 二次采样 | 缩放:denoise:步数；这里只是示例 |
| `--max-side 2048` | 边长上限 | 别调 4096，必超 QQ 12MB |
| `--upscale` | 真超分 | 不带值=缩到 `--max-side`；带值=目标长边，如 `--upscale 1536`。**只放大不增细节**，要细节走 `--hires` |
| `--upscale-model` | 指定超分模型 | 默认取 catalog 里第一个 4x；hq2 的默认是 `4x_fatal_Anime_500000_G.pth` |
| `--check --retry 3` | 出图自检 + 自动重画 | 低于 `--min-score`（默认 85）换 seed；**每张自己没达标的候选当场删掉**（只删本次生成的这批），保留最终通过那张 |
| `--keep-failed` | 保留不合格成图 | 默认删；开了就全留（调试用） |
| `--no-fidelity` | 关掉保真自检 | 与 `--min-fidelity` 同传会直接报错（自相矛盾） |
| `--min-fidelity 0.85` | 保真硬门槛 | 低于即不合格并删图；**算不出分也算不合格**；没参考源（无 `--image`/`--fidelity-src`）会在提交前就报错 |
| `--fidelity-src 角色原图` | 保真比对源 | 双参考拼版时传它，直接拿原角色图比；不传则拼版只比左栏（`PANEL=left`） |
| `--tag` / `--out` | 文件名标记 / 输出目录 | 默认 refs/out |

> **2026-12-05 三条行为变更**：①`--check` / `--min-fidelity` 与 `--batch>1` 同用时强制 `batch=1`（多张只有第一张会被评分，其余会绕过质量关）；②`restyle` 不再整个跳过保真（照常算、只报告，显式 `--min-fidelity` 才拦）；③`fidelity_check.py` 默认只信 compose 的布局元数据，普通照片的竖灰线不会被当拼版（旧拼版显式 `--paired-reference` 才按灰缝认）。

### 质量闸（出图 → 发图同一条记录）

`--check` 之外，判定统一由 `tools/qa.py` 给：`PASS / WARN / NEED_EYES / FAIL`，写成 `state/image-qa/<sha256>.json`。桥接 `/api/images/send-file` 按**同一份哈希**复查：FAIL 不发、NEED_EYES 必须先 `comfy_audit(path)` 看拼版再 `confirm=true` 记账、状态未知不发；网图/上传图/视频不过闸。**85 分不是放行条**，别拿分数当理由发出去。

### 自动档位（可被显式参数覆盖）

| base | steps | cfg | sampler | scheduler |
|---|---|---|---|---|
| illustrious 文生图 | 28 | 5.5 | dpmpp_2m | karras |
| illustrious img2img | 26 | 5.5 | dpmpp_2m | karras |
| qwen21 | 26 | 2.5 | euler | simple |

### 底座判定（2026-11-15 修，别再靠文件名猜）

LoRA 挂错底座会直接糊。判定顺序：

1. safetensors 头里的 `__metadata__.ss_base_model_version`（最准）
2. `modelspec.architecture` 里含 qwen / xl
3. **tensor key 特征**：先认 `lora_unet_` / `lora_te1_` / `lora_te2_` → sdxl；
   再认 `transformer_blocks` / `diffusion_model.` → qwen
   （顺序不能反：**SDXL 的 UNet attention 块也叫 transformer_blocks**，
   反过来判会把 StS 细节滑块这类 SDXL LoRA 误判成 qwen）
4. 文件名正则兜底
5. `state/lora-aliases.json` 人工校正（可覆盖底座与触发词）

结果缓存到 `state/lora-meta.json`（`catalog --refresh-meta` 重建）。

**实测修正**：`High quality` / `Ricklistic` 名字里没有 qwen，真实底座是 `qwen_image_2`，
旧的文件名规则把它们判成 sdxl；`ZMD-IDOR` 真实是 `sdxl_a1111_compat`。

**源图自适应 denoise**：`--image` 给了但没给 `--denoise` 时，脚本先判断源图是不是白底线稿
（白像素 > 50% 且颜色数 < 4000）——线稿自动 0.88，彩图 0.6。
显式给了 denoise 就用填写的值；低重绘可能只留下原线稿。
理由：0.62 喂线稿实测只有 54.7 分（出来是张白纸），0.88 才出得了图。这就是以前那个"魔法数字"。

### 输出契约

末行固定：

```
PATH=<绝对路径> SEED=<int> SIZE=WxH CHECK=<分数|-> TRIES=<n>
```

`--json` 会输出完整结构（MCP 用它解析）。`--dry-run` 只打印节点图 JSON，不提交。

## 三、MCP：`src/mcp-comfy.js`

| 工具 | 用途 |
|---|---|
| `comfy_catalog` | 列模型；`kind` 可选 ckpt/unet/vae/clip/cn/lora/sampler/scheduler |
| `comfy_nodes` | 查节点签名（`keyword` 模糊、`name` 精确） |
| `comfy_draw` | 出图并返回路径、seed、实际 LoRA、技术分和预览 |
| `comfy_graph` | 提交任意 api-format 节点图（真·自建） |
| `comfy_check` | 查看技术分、缺陷和调整建议。`preview=true` 可同时打开 `refs/out` 成图预览 |
| `comfy_compare` | 将成图与参考立绘并排查看脸、发型、发饰和服装特征 |

`comfy_draw` 兼容旧的 `lora:名:0.8` 前缀写法：会自动抽成真正的 LoRA 层（以前这写法是无效的）。

### 技术自检和目检

技术自检比较结构清楚的区域在两个尺度下的细节，检查全图发糊、成对硬边、严重彩噪和透明空图。技术分低于 85 的成图返工并删除（2026-11-30 起及格线 85）。报告里的诊断给出原因和改动方向，例如仅在成片里出现彩噪时，先比对底图，再考虑减少细节 LoRA 或更换超分模型。

按原图要求选择 `check_style`。常规用 `standard`，黑白或线稿用 `monochrome`，有意柔焦用 `soft`，暗调用 `low_key`。指定的自检风格保存在出图 PNG 中，复查和单独超分默认沿用。命令行出图用 `--check --check-style monochrome`，独立检查可用 `fish_check.py <路径> --style monochrome` 覆盖保存的设置。

技术过关后看实际预览核对角色、人数、构图和动作，再看脸、手、文字和边框。角色有官方立绘时可用 `comfy_compare` 并排复查。

注册：`scripts/setup-dsh.mjs` 的 servers map + `dsh/agent-presets/qq-chat-v2/agent.cordis.yml`
的 `mcp-comfy` 行 + 守卫白名单 `KEEP_PREFIXES` 里的 `mcp__comfy__`。

## 四、坑（都是实测踩出来的）

1. **Qwen 的 latent 只能取 `TextEncodeQwenImage21` 第三个输出**。前两路是正/负 CONDITIONING；
   用 `EmptyQwenImageLayeredLatentImage` 或 `EmptyLatentImage` 会报 `too many values to unpack`。
   纯文生图不连接参考图。参考编辑连接 `images.image_1`。有组合参考时，第二个端口来自同一张合成图的右侧。
2. **Qwen 能吃 LoRA 了（2026-11-15），但仍不接 ControlNet**。Qwen 的 LoRA 权重全在
   `diffusion_model.transformer_blocks` 上（实测 coxnpk 384 个 tensor、Nick 448 个，都没有文本编码器部分），
   所以走 `LoraLoaderModelOnly`（只要 MODEL），完全不碰 qwen3vl 那套 CLIP，不会有 key mismatch。
   `catalog --kind lora --base qwen21` 列出当前可选的图片 LoRA。
   ControlNet 仍只有 SDXL 的 canny/depth（openpose 用不了）。Qwen 参考编辑可读姿势图作为外部动作参考。
3. 本机 Canny 对一些画面的高强度控制会发雾；出现这个问题时，可以试降低强度、缩短控制区间，或换更贴合画面的轮廓。
4. **线稿是完整人形轮廓**（有肌肉、手指、脚趾），不是骨架点，所以当 img2img 源图或 canny 用，
   不能当 openpose。
5. **`refs/wardrobe/` 是工作区外软链**，`edit_image` 的 source_path 收不了；`comfy_flow.py` 因为自己
   upload 所以能吃，但 MCP 那层为了统一，仍建议先落到 `refs/pick/`。
6. hires 会多做一次采样，占用更多显存。需要重绘细节时可用；只想放大已有好图时用纯超分。
7. QQ 发送端还有尺寸处理及 12MB 上限。大图可以留在本地，发 QQ 时按成片需要选择尺寸。
8. **`config.json` 的 `loraDir` 在顶层**，不在 `imageGen` 下面。读错层级会导致元数据全部读不到、
   静默退回文件名规则——症状就是「底座判定看起来没生效」，而且不报错。
9. `--upscale` 放大像素，`--hires` 会在放大的 latent 上重画。显式同时给出两个参数时，先重绘后超分。已有一组样片里，纯超分比叠加更清楚，所以是否合用看画面需求和实际预览。

## 五、复现同一张图

`comfy_draw` 返回的 `SEED` 填回去即可，其它参数也别动。命令行同理：

```bash
$PY tools/comfy_flow.py draw --prompt "..." --seed 777001 --check --tag rerun
```

## 六、2026-11-15 实测记录

| 用例 | 结果 |
|---|---|
| t2i 立绘（女仆装 LoRA 0.55 + 平滑 0.35，832×1216，seed 777001） | **100.0** 一次过，身份 5 项全中 |
| 双人 1girl+tomboy，1216×832 | **100.0** 一次过 |
| refs 线稿 img2img（自动抬到 0.88） | 52.7 → 重画 **93.3** |
| canny 锁姿势（strength 0.5） | **94.8** |
| qwen21 写实人像 1024×1024 | **96.4** |
| hires 1.5（832×1216 → 1248×1824） | **93.7** |
| hires 1.5 + upscale 叠加（已废弃，引擎自动跳过） | 93.3（白掉 7 分） |
| 手写 8 节点图 `comfy_graph`（dpmpp_2m_sde + exponential，故意非默认） | 出图成功 |
| MCP `tools/call comfy_draw` 端到端 | 出图成功 |

线稿那条第一次仍然不过（52.7），说明 0.88 是"能上色"而不是"稳过"——所以 `--check --retry` 必须留着。
