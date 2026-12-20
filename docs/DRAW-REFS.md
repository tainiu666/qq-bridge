# 参考图库分册（AGENTS.md 分册）

> 本文命令里的 `$PY` 指本机 Python 解释器：先设置 `PY=python`（或你的解释器路径）再跑，
> 别直接把 `$PY` 当命令复制。

## 怎么读这本

三步走：**list 找素材 → stage 复制进 work区 → 出图时当 `--image` / `--cn-image`**。
只想要文字 tag（不想要图）就直接 `refs.py tags <名>`，别为了查词去 stage。
素材库 3146 张（服装 1407 / 姿势 1439 / 人像 300），深度图 1320 张单独在 `refs/depth/`。

QQ 侧用 `refs_search` 找精确 ID，再调用 `refs_pick`。`kind="depth"` 搜 `refs/depth/`，`kind="anime_line"` 搜二次元线稿，二次元彩图按 `anime_outfit`、`anime_hair`、`anime_pose` 检索。两套素材按实际磁盘文件建索引。将回执中的 `PATH` 交给下一步。暂存文件名保留 `__depth` 或 `__line`，因此同名素材可以同时取用。

---

## 素材源与目录

完整说明在 `refs/README.md`。素材源 `F:\ai\originals`（3146 张，2026-12-01 瘦身后），工作区软链 `refs/wardrobe/`：

| 类别 | 数量 | 命名 | 规格 |
|---|---|---|---|
| 服装 | 1407 张 | `SPR\|SUM\|AUT\|WIN\|SXY\|LNG\|SWM\|PTY-####.png` | 1366x2048，无头人台穿搭 |
| 姿势 | 1439 张 | `full_single\|full_sexy\|upper80v2\|pair60_P###_{front,side,diag,low,high}.png` | 900x1200，关节线稿，每组 5 机位 |
| 人像 | 300 张 | `f<12位hex>.png` | 1122x1402，发型/妆容/脸型参考 |
| 她的立绘 | 1 张 | `refs/1769.png` | 1086x1448，最清晰的身份参考 |

## 检索器 tools/refs.py

```bash
PY="python"  # 按你的环境替换

$PY tools/refs.py list  -k autumn -c 红|深红 -n 12     # 查清单
$PY tools/refs.py list  -q "站立 单臂" -n 8             # 中文语义检索：空格=且，| =或
$PY tools/refs.py list  -k pose_pair -q "抱起"          # → pair60_P001 五机位
$PY tools/refs.py sheet -k autumn -c 红 -n 9 -o aut    # 拼版 → read_image 看 refs/sheets/aut.jpg
$PY tools/refs.py stage  AUT-0029                       # 复制原图到 refs/pick/（edit_image 只认工作区内路径）
$PY tools/refs.py compose AUT-0029                      # 立绘+服装拼成单张参考图 refs/pick/combo_AUT-0029.jpg
```

`-k`（kind）可选值：
`spring summer autumn winter sexy lingerie swim party pose_full pose_sexy pose_upper pose_pair face`

中文名/分类/标签来自 `anhao/ai-pose-gallery-zh` 的汉化数据（MIT 代码；图片版权归 ギア @giaaibusi），已用 `tools/merge_zh.py` 全量并入索引，原 4345 条 0 漏（瘦身后索引 3146 条）。字段：`nm` 中文名、`cls` 分类、`sys` 体系、`ang` 角度、`tg` 标签、`srch` 检索串。

## 五机位命名（pose 类）

每组姿势 5 个机位，换机位只换文件名：

| 后缀 | 机位 |
|---|---|
| `_front` | 正面 |
| `_side` | 侧面 |
| `_diag` | 斜侧 |
| `_low` | 低角度 |
| `_high` | 高角度 |

族别前缀：单人 `full_single_P###`、双人 `pair60_P###`、性感 `full_sexy_P###`、上半身 `upper80v2_P###`。

## 出图用法

拿服装/姿势图做参考出图**不在本册**，看 `docs/DRAW-SDXL.md`（img2img denoise 甜点、Canny 0.5、compose 拼图的注意事项都在那）。

这里只记两条和取图直接相关的硬约束：

- `refs/wardrobe/` 是软链（实际指向 `F:\ai\originals`，**在工作区外**），**不能直接当 `--image` / `--cn-image` 的路径**，否则报 `resolves outside the session workspace`。必须先 `refs.py stage <ID>` 复制进 `refs/pick/`。
- 拼版 jpg 只用来挑选，别当出图参考（格子里多套衣服会串味）。

### 姿势名 → danbooru tag（2026-12-01 加）

姿势库 1439 条里有 287 个独立中文姿势名，标签是中文（`nm`/`cls`/`ang`），不能直接进 prompt。用对照表翻成英文 tag：

```bash
$PY tools/pose_tags.py build                  # 从 wardrobe_index.json 重新生成 refs/pose_tags.json
$PY tools/pose_tags.py lookup 跪立            # 模糊查中文名
$PY tools/pose_tags.py lookup 趴卧 --cls 趴卧  # term 也匹配类别
$PY tools/pose_tags.py lookup M字 --angle 侧面  # 附带机位视角 tag
$PY tools/pose_tags.py lookup P001 --json      # 机器读
```

- 输出直接可拼进 prompt，例如 `趴卧` → `lying on stomach, ...`；`--angle` 把 正面/侧面/斜侧/俯视/仰视 翻成 front view / from side / three-quarter view / from above / from below。
- 想精确锁姿势走 `refs.py pose-lock <姿势名>`（自动找齐线稿+深度图），再喂 `--controlnet canny`（0.5）或 `--controlnet depth`（0.6/end 0.65）。**openpose 用不了**——本机既没有骨架素材也没装预处理器节点；对照表管文字版，两条路共用同一套姿势名。

### 任意素材取 tag：`refs.py tags`（2026-12-01 加）

三种素材的 tag 来源不一样，统一用这一条查：

```bash
$PY tools/refs.py tags SUM-0001              # 服装：直接用索引里的 en 字段
$PY tools/refs.py tags full_sexy_P066_side   # 姿势：查 refs/pose_tags.json（含机位）
$PY tools/refs.py tags f000a1c4200           # 脸：中文发型描述合成英文 tag
$PY tools/refs.py tags 高跟 --all            # 中文模糊搜，全列
```

| 素材 | 数量 | 英文 tag 来源 | 备注 |
|---|---|---|---|
| 服装（8 类） | 1407 | 索引自带 `en` 字段，**100% 覆盖** | 顺手输出 main colors（中文色名翻英文） |
| 姿势 | 1439 | `refs/pose_tags.json`（287 个中文名）+ `ang` 机位 | 索引无 en，靠对照表 |
| 脸 | 300 | 中文 `sty` 48 种发型描述 → 英文 | 补 hair 长度；151 张是「标准基础款」占位，只出长度 |

实测输出：

```
SUM-0001  summer  橙色黄色长裤・衬衫・白色运动鞋
    orange yellow pants shirt white sneakers mini bag gold necklace, main colors: light brown, orange, off-white
full_sexy_P066_side  pose_sexy  桥式高抬胯・双膝打开
    solo, bridge pose, arched back, knees apart, from side
f000a1c4200  face  中发・一刀切外翘中长波波头
    bob cut, blunt bangs, medium-long, flipped ends
```

### 一条命令锁姿势：`pose-lock`（2026-12-01 加）

不用再手动 stage + 拼命令，直接按姿势名找齐「人偶线稿 + 配对深度图」并打印现成命令：

```bash
$PY tools/refs.py pose-lock 桥式高抬胯 --view 侧面    # 按中文名 + 机位（正面/侧面/斜侧/俯视/仰视）
$PY tools/refs.py pose-lock full_sexy_P066_side      # 按 stem
$PY tools/refs.py pose-lock 跪立 --all               # 命中多条全跑
```

它会做三件事：① 把线稿从 `F:/ai/originals` 复制进 `refs/pick/`（工作区内才能当 `--cn-image`）② 报出 `refs/depth/` 里配对的深度图 ③ 打印三条可直接粘的命令（canny / depth / 双挂）。

| 素材 | 走哪个 ControlNet | 参数 |
|---|---|---|
| 人偶线稿（1439 张，白底黑线+球关节） | **canny** | `--cn-strength 0.5` |
| 深度图（1320 张，灰度人体） | **depth** | `--cn-strength 0.6 --cn-end 0.65` |
| 彩色骨架图（约定 `refs/openpose/<stem>.png`） | **openpose** | `--controlnet openpose --cn-strength 0.6`；没有文件时 `pose-lock` 按原样只给 canny/depth |

## 骨架图与索引重建（2026-12-20）

- 骨架图约定：`refs/openpose/<stem>.png`（可选关键点 `refs/openpose/<stem>.json`，和姿势线稿/深度图同 stem）。有骨架时 `refs.py pose-lock` 会自动多打印 openpose 命令；没有时输出保持原样。
- `$PY tools/refs.py missing [--kind depth|openpose|both] [--limit N]` 列缺口；2026-12-20 实测：姿势线稿 1439 个，缺深度 119，缺 openpose 1439。
- 补齐：`$PY tools/pose_fill.py --dry-run` 只看计划，`--kind both --limit N` 经 ComfyUI 预处理器节点补（`LoadImage → 预处理器 → SaveImage`，输出先写 `.part` 再替换）；预处理器候选含 DepthAnything/MiDaS/LeReS/Metric3D、Openpose/DWPose。当前 ComfyUI 0.49.2 没有这些预处理器节点（也没装 `comfyui_controlnet_aux`），实跑会在探测阶段退出码 2；装了节点后再跑并先 `--limit 1` 看线稿关键点检出质量。
- 索引自动重建：`$PY tools/refs_watch.py --once` 立即跑一次，`--interval 60` 常驻；监听 `refs/wardrobe`（解开根软链）、`refs/depth`、`refs/openpose`、`refs/anime`，指纹变化并去抖后重建 `refs/wardrobe_index.json` 与 `refs/pose_tags.json`。已接入 `start-lifecycle.mjs`（在 lora_watch 后、dsh 前，以 pythonw 常驻）与 `stop-targets.ps1`（只停 `<Root>\tools\refs_watch.py` 且不带 `--once` 的进程）。测试或手工演练用 `--dry-run` 或临时 `--root/--state-dir`，别直接指向真实 state。
- 环境变量：`REFS_WARDROBE_SRC` 覆盖素材源目录（默认 `F:\ai\originals`）、`REFS_OUT` 覆盖 refs 输出目录；`wardrobe_index.py` 的 `srch` 检索串照旧生成。
