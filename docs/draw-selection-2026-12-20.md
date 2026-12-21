# 本地画图选优、控制与回收

## 日常用法

- 单张原有用法不变。光辉 hq2 设置 `draft_variants: 2` 开启选图，范围 1–6。默认尊重指定数量，打开 `auto_budget: true` 时结合可用显存和最近五次 hq2 定稿耗时缩减。1 表示不额外试稿。顺序执行，ComfyUI 可以复用同底模，不重排外部队列。
- `rank_character: "deepseekchan"` 使用官方立绘 `refs/1769.png`。其他参考通过 `rank_refs` 提供最多三张已确认的同角色单人图，可选不同角度。包括 `identity_src` 在内合计最多四张。多视图拼版不作为身份参考，不自动把生成图加入参考库。正式身份门槛仍只看指定的 `identity_src` 和 `min_identity`。
- `pose_ref` 接单人原图或深度图，比较共同可见关节和肢体朝向。需要直接控制姿势时用 flow，设 `base: "illustrious"`、`controlnet: "openpose"`、`controlnet_strength: 0.6`、`controlnet_image` 指向骨架 PNG，`depth_guide` 指向同机位深度图。第二路深度强度 0.3，结束 0.65。回执 `POSE_SIMILARITY` 为辅助值，多人或有效点过少时 UNKNOWN。
- `augment_prompt` 默认为关。打开后只为缺少站位的多人画面追加约束，提示词锁定和参考编辑不改写。冲突提醒以预检回执为准。
- `repair_regions: "auto"` 只尝试一个有框缺陷或局部显著模糊的手脸区域。手动传数组可指定 `{"kind":"hand","box":[127,1566,414,1803]}`，单位为成图像素，右下界不含。支持 face、hand、clothes、background。只用于新生成的 hq2 图，沿用底模、LoRA、种子和本地局修采样档，保留原图，核对蒙版外像素、技术分、缺陷和身份。局修后必须再次看图。已有图修手仍用 `comfy_repair_hands`。手指数、接触点、发饰和眼睛颜色需要人工查看。
- `comfy_recipes` 新增 `action: "recommend"`，可传 style 和 prompt。复用配方有质检结果时写入本地效果记录。只有用户明确表态才用 `action: "feedback"`，传 id 和 liked。没有历史数据时可能返回空列表。记录主题标签和摘要，不保留原提示词。文件可用 `QQB_DRAW_FEEDBACK_FILE` 覆盖。

## 排序与失败恢复

手脸 30%、构图 25%、技术和局部画质 30%、人数 15%。排除明确硬缺陷，未抓到手不直接判坏。可比较时角色相似度占 28%、姿势占 24%，其余按上述比例缩放。DINO 是外观近似指标，不能证明身份。缺少有效比较时统一退回基础分，避免有图受罚、无图反而占优。最终图独立复核。随机请求选出种子后仍允许按预算重试，优先尝试下一候选。用户指定固定种子时需显式允许质量失败换种。

断链、截断下载保留待对账状态，执行失败独立标记。对账优先处理未查过或最久没查的任务，跳过活跃进程。先执行 `tools/draw_jobs.py pending`，再用 `tools/draw_jobs.py reconcile`，不要重新提交。找回的试稿和局修中间文件仍需检查，不可直接作为定稿。

## 本机依赖与复验

- 使用 ComfyUI Python。身份特征来自本地 `models/dino/` 的 facebook/dinov2-small（config.json、preprocessor_config.json、model.safetensors），权重 SHA256 为 `ae1e99fcefd534ed978cdeb8326f08030c96e28b7a81ffcbc98a857c84d14be1`。也可通过 `QQB_DINO_DIR` 指定。离线回归用 `QQB_IDENTITY_BACKEND=classic_cv` 隔离旧后端。正式环境无需设置。
- 姿势模型用 Ultralytics v8.3.0 的 `models/pose/yolo11n-pose.pt`，CPU 执行。运行 `tools/pose_local.py refs/depth/full_single_P016_front.png` 生成 OpenPose 配色骨架图及 COCO 17 点 JSON。按内容和权重版本缓存。不覆盖已有配对。此次处理 1320 张深度图，新增 591 对，其中全身 375、双人 53、半身 163。4 张文件截断，其他未通过置信度、部位或人数检查的图不写入。不能把检出数量当作姿态精度。
- 本地权重、缓存和素材库不入 Git。无模型时仍可走技术分及弱后备。上面的命令都以本机 Python 解释器启动。重开 MCP 进程后可用新增参数。
- 离线复验包括 `scripts/test-draw-selection.mjs`、`scripts/test-up-*.mjs`、`scripts/test-draw-runtime.mjs`、`scripts/test-draw-jobs.mjs`，均已纳入离线扫描。
