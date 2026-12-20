# 模型清单（2026-11-18 全量扫描）

> 数量为 2026-11-18 快照；2026-12-19 实测 LoRA 目录已有 82 个 `.safetensors`，现行数量与清单以当前目录和文件为准。

扫的是 `F:/Comfy-Desktop/ComfyUI-Shared/models`，ComfyUI 实际读取的共享目录。
统计口径：`.safetensors / .ckpt / .pt / .pth / .bin / .gguf / .sft`。

## 总览

| 目录 | 文件数 | 占用 |
|---|---|---|
| checkpoints | 2 | 13.08 GB |
| diffusion_models | 2 | 26.29 GB |
| text_encoders | 2 | 33.99 GB |
| vae | 4 | 4.12 GB |
| controlnet | 3 | 6.99 GB |
| loras | 50（2026-11-18 快照；2026-12-19 实测 82） | 9.88 GB |
| upscale_models | 4 | 0.19 GB |
| ultralytics/bbox | 2 | 0.05 GB |
| **合计** | **69** | **94.59 GB** |

> 2026-11-18 清理掉 3 个文件共 9.16 GB，明细见文末「清理记录」。

## checkpoints（SDXL 底模）

| 名称 | 大小 | 用途 |
|---|---|---|
| `waiIllustriousSDXL_v170.safetensors` | 6.5 GB | **默认主力底模**，常规立绘（2026-11-23 起取代已删除的 v130）。`draw_hq2.py` / `comfy_flow.py` 的默认值 |


## diffusion_models（扩散主模型）

| 名称 | 大小 | 用途 |
|---|---|---|
| `qwen_image_2.1_int8_convrot.safetensors` | 6.76 GB | 千问 image-2.1，本地唯一写实/真人生图通道（云端会因露骨词被绿网拦） |

## text_encoders（文本编码器）

| 名称 | 大小 | 用途 |
|---|---|---|
| `qwen3vl_8b_int8_convrot.safetensors` | 8.71 GB | 千问生图当前在用，`resolve("clip","int8")` 的唯一选择 |

> H3 的全部权重已于 2026-12-07 删除（8GB 显存 + 32GB 内存跑不动），此表不再列。

## vae

| 名称 | 大小 | 用途 |
|---|---|---|
| `qwen_image_2.1_vae_bf16.safetensors` | 0.63 GB | 千问 VAE |
| `sdxl_vae.safetensors` | 0.31 GB | SDXL VAE |

## controlnet（全部 SDXL）

| 名称 | 大小 | 用途 |
|---|---|---|
| `controlnet-canny-sdxl.safetensors` | 2.33 GB | 线稿/边缘控制，**锁姿势主力**，强度固定 0.5（>0.6 必糊） |
| `controlnet-openpose-sdxl.safetensors` | 2.33 GB | 骨架控制。**本机没有黑底彩色骨架素材、也没装预处理器节点，实际用不了**；要锁姿势用人偶线稿走 canny |
| `controlnet-depth-sdxl-1.0-fp16.safetensors` | 2.33 GB | 深度图控制 |

## upscale_models（放大）

| 名称 | 大小 | 用途 |
|---|---|---|
| `4x-AnimeSharp.pth` | 0.06 GB | 二次元锐化（**不是默认**：hq2 默认超分模型是 `4x_fatal_Anime_500000_G.pth`，且 2026-12-01 起超分默认关） |
| `4x-UltraSharp.pth` | 0.06 GB | 通用锐化超分 |
| `RealESRGAN_x4plus.pth` | 0.06 GB | 写实向超分 |
| `realesr-general-x4v3.pth` | 0.01 GB | 轻量通用超分 |

## ultralytics/bbox（检测，供 FaceDetailer 用）

| 名称 | 大小 | 用途 |
|---|---|---|
| `face_yolov8m.pt` | 0.05 GB | 找人脸，FaceDetailer 修脸 |
| `hand_yolov8n.pt` | 0.01 GB | 找手 |

---

# LoRA（51 个，8.51 GB）

底座分布：**SDXL/Illustrious 42 个**、**qwen_image_2.1 9 个**。
底座是读 safetensors key 前缀判的，比文件名可靠。

## 她本人

| 名称 | 大小 | 用途 |
|---|---|---|
| `DeepseekChan_illust.safetensors` | 0.21 GB | **大肥鱼角色 LoRA**（SDXL），挂 0.8 |

## qwen_image_2.1 专用（9 个，只能配 `--base qwen21`）

| 名称 | 大小 | 用途 |
|---|---|---|
| `Qwen2.1_Anything2RealCharacters.safetensors` | 0.30 GB | 二次元角色转真人 |
| `Qwen-Image-2.1 Manga to Photo V1.safetensors` | 0.15 GB | 漫画转照片 |
| `Ricklistic.safetensors` | 0.15 GB | 写实增强（名字里没 qwen，实际是 qwen_image_2） |
| `High quality.safetensors` | 0.07 GB | 画质提升（同上，元数据判定） |
| `genshintcg_style_qwen21.safetensors` | 0.15 GB | 原神 TCG 卡牌画风 |
| `lenovo_qwen21.safetensors` | 0.07 GB | 风格微调 |
| `qwen21E9B2B8E9B1BCE5.G182.safetensors` | 0.15 GB | 编码化命名，具体风格未核实 |
| `hina_QwenImage2.1_asianMix_Lora_v3.0-rank64.safetensors` | 0.31 GB | 亚洲人脸混合 |
| `Nick_2anime_QwenImage2.1.safetensors` | 0.08 GB | 动漫风格 |

## SDXL 角色 LoRA（27 个）

### 鸣潮
| 名称 | 大小 | 触发词 / 角色 |
|---|---|---|
| `lupa (wuthering waves)_Illustrious.safetensors` | 0.38 GB | 露帕 |
| `Phoebe(Wuthering Waves)-1.safetensors` | 0.38 GB | 菲比 |
| `qingxiao_illustrious_v1.safetensors` | 0.21 GB | 长离 `qingxiaowuwa` |
| `camellya_illustrious_v1.safetensors` | 0.16 GB | 椿 |
| `hsin_illustrious_v3.safetensors` | 0.16 GB | 今汐 `hsinwuwa` |
| `Cantarella-ill-Tanger.safetensors` | 0.11 GB | 坎特蕾拉 |
| `Cartethyia&Fleurdelys-ill-Tanger.safetensors` | 0.11 GB | 卡提希娅 |
| `zani-ill-Tanger.safetensors` | 0.11 GB | 赞妮 |
| `deniaV2-000005.safetensors` | 0.08 GB | 丹瑾 `denia` |
| `c_phrolova_(wuthering_waves)_ilv1.0_xl.safetensors` | 0.04 GB | 弗洛洛 |
| `c1_iuno (wuthering waves)_ilv1.0-xl.safetensors` | 0.04 GB | 尤诺 |

### 崩坏：星穹铁道
| 名称 | 大小 | 触发词 / 角色 |
|---|---|---|
| `robin_honkai_star_rail_for_IL-000008.safetensors` | 0.11 GB | 知更鸟 |
| `Robertlu1021_kafka_honkai_star_rail_v1.0-000010.safetensors` | 0.05 GB | 卡芙卡 |
| `Robertlu1021_the_herta_honkai_star_rail_v2.0-000010.safetensors` | 0.05 GB | 黑塔 |
| `Robertlu1021_cyrene__demiurge__v2_0_epoch_10.safetensors` | 0.05 GB | 昔涟 `cyrene` |
| `BigCyrene_Il_bs1_noTE_trig_detailed.safetensors` | 0.32 GB | 昔涟（大体积版） |
| `c1_firefly (spring missive) (honkai star rail)_ilv1.0_xl.safetensors` | 0.04 GB | 流萤 |
| `c2_constance_(honkai_star_rail)_ilv1.0-xl.safetensors` | 0.04 GB | 康丝坦丝 |

### 原神
| 名称 | 大小 | 触发词 / 角色 |
|---|---|---|
| `genshin-hutao-officialart-illustriousxl-lora-nochekaiser.safetensors` | 0.21 GB | 胡桃 |
| `genshin-shenhe-officialart-illustriousxl-lora-nochekaiser.safetensors` | 0.21 GB | 申鹤 |
| `raiden-shogun-officialart-illustriousxl-lora-nochekaiser.safetensors` | 0.21 GB | 雷电将军 |
| `yae-miko-officialart-illustriousxl-lora-nochekaiser.safetensors` | 0.21 GB | 八重神子 |

### 其他作品
| 名称 | 大小 | 触发词 / 角色 |
|---|---|---|
| `YvonneEndfield-opt_illusXL_bs1_noTE_trig_64-64-000030.safetensors` | 0.32 GB | 终末地 伊冯 `yvonne` |
| `Rossi_Ilv01_20.safetensors` | 0.32 GB | `rossi`（具体作品未核实） |
| `ShouAnRen_ill.safetensors` | 0.16 GB | `shouanren`，蓝发白衣 |
| `elysia_illustrious_12in1.safetensors` | 0.05 GB | 崩坏3 爱莉希雅 `elys` |
| `zhuangfangyi_v1_ill-000008.safetensors` | 0.07 GB | 明日方舟 庄方宜 `zhuang fangyi` |

## SDXL 风格 / 功能 LoRA（14 个）

| 名称 | 大小 | 用途 |
|---|---|---|
| `detailed hand focus style illustriousXL v1.1.safetensors` | 0.42 GB | **修手**，挂 0.35 手指明显收敛 |
| `Pleasured Orgasm pose - XL - IL v1.0.safetensors` | 0.42 GB | 表情/姿势 |
| `Smooth_Booster_v5.safetensors` | 0.18 GB | 画质平滑（柔光磨皮），**2026-11-23 起不再自动叠**；要柔光显式 `--loras "Smooth_Booster_v5.safetensors:0.4"` |
| `iLLC0lorL1nes.safetensors` | 0.21 GB | 色线风格 `c0lorl1nes` |
| `Big_mouths_Illustrious-XL.safetensors` | 0.21 GB | 张嘴表情 |
| `Female_POVILLV5.safetensors` | 0.21 GB | 女性 POV 视角 `female pov` |
| `jyojifuku_illustrious_V2.0.safetensors` | 0.12 GB | 日式制服/女仆装 `jyojifuku` |
| `Ohogao_illustrious_v1.safetensors` | 0.11 GB | 大颜表情 `ohogao` |
| `claude_illi_v5.safetensors` | 0.05 GB | 画风（触发词 `very awa`） |
| `Front Innocent_v2_illustriousXL.safetensors` | 0.03 GB | 正面构图 |
| `StS-Illustrious-Detail-Slider-v1.0.safetensors` | 0.01 GB | 细节强度滑块，**draw_hq2 / MCP 默认自动挂 0.3** |

## 曾经认不出的 LoRA（已鉴定，2 删 1 留）

原本有 3 个无触发词的 LoRA，靠画图反推后处理掉了：

| 名称 | 大小 | 结论 |
|---|---|---|
| `ZMD-IDOR.safetensors` | 0.24 GB | **保留**。疑似《绝区零》妮可·德玛拉 |
| ~~`Q2717BM100...P2Lt.safetensors`~~ | ~~0.24 GB~~ | 已删。与 ZMD 同为橙发双马尾蓝瞳，md5 不同（是两个独立版本），留了名字可读的 ZMD |
| ~~`kcIllE9B8A3E6BDAEE7BBAF.37x4.safetensors`~~ | ~~0.21 GB~~ | 已删。脏数据集角色包 |

---

# 占用体检

## 确认在用的

全部 checkpoints、controlnet、upscale、bbox、vae、`qwen3vl_8b_int8_convrot`、`qwen3vl_32b_minimax_h3_int8_convrot`、两个 diffusion_models、H3 turbo LoRA、`DeepseekChan_illust`、`Smooth_Booster_v5`、`detailed hand focus`。

## 死重量（已全部清理，见文末）

清理前有 9.16 GB 的确认无用品，2026-11-18 已删完。现在目录里没有已知的死重量。

---

# 失效记录（别重下）

## unsloth / leejet 的 MiniMax-H3 GGUF —— 不能用

`minimax_h3_fl2va_pruned-UD-Q2_K_XL.gguf`、`qwen3vl_32b_minimax_h3-Q2_K_M.gguf` 是 **stable-diffusion.cpp 格式**，
ComfyUI-GGUF 的 `detect_arch` 认不出，分别报：

```
This gguf file is incompatible with llama.cpp!
This model is not currently supported - (Unknown model architecture!)
```

已在 2026-11-18 删除（19.7 GB）。H3 只认 `int8_convrot` safetensors。

## 下载源效率

魔搭（`www.modelscope.cn/models/Comfy-Org/MiniMax-H3/resolve/master/<路径>`）实测 **39-50 MB/s**；
hf-mirror 仅 1.3 MB/s、huggingface.co 直连 1.9 MB/s。大文件一律走魔搭。

---

# 精度对比：fp8 vs int8 编码器（2026-11-18 实测）

同底模（qwen_image_2.1）、同 prompt、同 seed（777001）、20 步，只换 `--clip`：

| 编码器 | 耗时 | 画质 |
|---|---|---|
| `qwen3vl_8b_fp8_scaled.safetensors` | **78 秒** | 基准 |
| `qwen3vl_8b_int8_convrot.safetensors` | **71 秒** | 肉眼无差异 |

对比图：`refs/out/enc_full_cmp.png`（整图）、`refs/out/enc_face_cmp.png`（脸部放大）（历史实验图，盘上已不存在，可按原流程重跑生成）

## 结论：留 int8，删 fp8

1. **3070（Ampere）没有 fp8 硬件加速**。fp8 tensor core 是 Ada(40系)/Hopper 才有，30 系跑 fp8 权重只能先反量化回 fp16 再算，等于「付了量化精度的代价，拿不到速度的好处」。
2. **实测 int8 反而快 9%**（71s vs 78s）。
3. **画质肉眼分不出**。脸部放大对比，发丝、皮肤纹理、眉毛细节完全一致，差的只是每张图固有的随机噪声。

所以 `qwen3vl_8b_fp8_scaled.safetensors`（8.71 GB）属于死重量，**已于 2026-11-18 删除**。

---

# 鉴别记录：三个未知 LoRA

测试条件：prompt `1girl, solo, upper body, looking at viewer, simple background`、seed 9001、权重 0.8。

## ZMD-IDOR.safetensors（0.24 GB）

- 元数据只有 3 个字段：`sdxl_a1111_compat`、epoch 69、global_step 552。无触发词。
- **画出来：橙发双马尾、蓝瞳、头两侧黑色尖角状发饰、深蓝+白女仆改良装**
- 与对照组（红发红瞳白女仆）完全不同，确认是**角色 LoRA**。
- **推测：《绝区零》妮可·德玛拉（Nicole Demara）**。橙粉双马尾 + 蓝眼 + 黑色尖刺发饰是标志性特征，`ZMD` 也像 "ZZZ Nicole Demara" 的缩写。
- 状态：吻合度高但**未核实**，需要你确认。

## E6988EE697A5E696B9E8889FE7BB88E69C.P0Gb.safetensors（0.24 GB）

- 元数据只有 3 个字段：`sdxl_a1111_compat`、epoch 100、global_step 800。乱码名，无描述。
- **画出来：橙发双马尾、青蓝瞳、黑色翼状发饰、白衬衫金扣 + 深色下装**
- **与 ZMD-IDOR 高度相似，极可能是同一角色的另一个训练版本**。
- 状态：**未核实**。

## kcIllE9B8A3E6BDAEE7BBAF.37x4.safetensors（0.21 GB）

- 82 个元数据字段，`modelspec.title` 是中文但**编码已损坏不可恢复**（显示为 `KC-ill-????-?ѩ`）。
- 数据集：`8_A`，73 张图，1024×1024。
- **训练标签（236 个）指向**：`grey hair`(67) / `red eyes`(57) / `white kimono`(38) / `japanese clothes`(62) / `high ponytail`(38) / `sword`(25) / `mole under eye`(29)
  → 灰白长发、红瞳、白和服、高马尾、持太刀、眼下泪痣的和风角色。
- **但数据集是脏的**：混进 `fujiwara no mokou`（东方 藤原妹红）、`kamisato ayaka`（原神 神里绫华）、`fox girl`、`wolf ears`、`robot`、`armor` 等互相矛盾的特征。
- **画出来：粉发双马尾、红瞳、黑色蝴蝶结、浅蓝+黑露肩装** —— 和标签的白和服高马尾对不上，说明角色特征压不住底模，或数据集太杂学歪了。
- 状态：**「脏数据集角色包」**，出图不稳定。

## 执行结果（2026-11-18，主人授权）

| 文件 | 判断 | 处置 |
|---|---|---|
| `ZMD-IDOR` | 疑似绝区零 妮可 | **保留**，名字可读，作为该角色的唯一版本 |
| `Q2717BM...` | 疑似同角色另一版 | **已删** |
| `kcIllE...` | 脏数据集，出图不稳定 | **已删** |

> 补充事实：`ZMD-IDOR` 与 `Q2717BM...` 字节数完全相同（都是 256,056,360），但 **md5 不同**
> （`8d06e83f...` vs `e925e1a3...`），确认是两个独立训练版本，不是同一文件的副本。



---

# 清理记录

## 2026-11-18（主人授权「行吧都删掉」）

| 文件 | 字节 | 折算 | 删除理由 |
|---|---|---|---|
| `text_encoders/qwen3vl_8b_fp8_scaled.safetensors` | 9,350,798,360 | 8.71 GB | 实测比 int8 慢 9%（78s vs 71s）、画质无差；3070 是 Ampere，无 fp8 tensor core |
| `loras/E6988EE697A5E696B9E8889FE7BB88E69C.P0Gb.safetensors` | 256,056,360 | 0.24 GB | 与 ZMD-IDOR 同角色（橙发双马尾蓝瞳），保留名字可读的那个 |
| `loras/kcIllE9B8A3E6BDAEE7BBAF.37x4.safetensors` | 228,457,868 | 0.21 GB | 脏数据集（236 个标签混了 6 个互相矛盾的角色），出图不可控 |
| **合计释放** | **9,835,312,588** | **9.16 GB** | |

清理后：模型总数 72 → **69**，总占用 103.75 → **94.59 GB**。

**未动**：`ZMD-IDOR.safetensors`（保留）、其余 LoRA（2026-12-19 全目录共 82 个）、所有 checkpoints / controlnet / vae / upscale / H3 五件套、以及 `refs/out/` 里的测试图。

## 同日删除（更早，H3 装机时）

| 文件 | 大小 | 理由 |
|---|---|---|
| unsloth `minimax_h3_fl2va_pruned-UD-Q2_K_XL.gguf` | 7.51 GB | stable-diffusion.cpp 格式，ComfyUI-GGUF 认不出 |
| unsloth `qwen3vl_32b_minimax_h3-Q2_K_M.gguf` | 12.20 GB | 同上 |
