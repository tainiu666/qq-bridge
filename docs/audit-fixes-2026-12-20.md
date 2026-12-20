# 画图链路升级与验收记录 · 2026-12-20

> 本次对 `E:\qq-bridge` 画图链路做 9 项升级：GPU 仲裁、并发排队与超时对账、QA 常驻提速、身份/保真指标、姿势素材补全、试稿选优、云端兜底质检、配方治理、工程测试与索引监听。全部验收使用临时目录、合成图和本地 mock，没有重启正式服务、没有生成真实样图、没有向 QQ/DSH 发消息。

## 1. 交付清单

| 项 | 实现 | 主要文件 |
|---|---|---|
| GPU 仲裁 | `draw` / `tts` / `sing` 三种持有者共用 `state/gpu-lease.json`；画图提交前领租约、按 1/3 TTL 续租、finally 释放；唱歌与 TTS 在活跃 draw 租约期间等待；`freeComfyMemory()` 遇活跃 draw 租约或 ComfyUI `/queue` 非空闲不卸载模型 | `src/gpu-lease.js`、`src/voice-ensure.js`、`src/singing.js`、`tools/gpu_lease.py` |
| 并发与对账 | 画图提交前 best-effort 对账；任务台账 `state/draw-jobs.jsonl`（submitted/done/timeout/failed/reconciled）；超时后 `tools/draw_jobs.py reconcile` 用原 `prompt_id` 找回结果，不重复提交；回执带 `JOB`、`PROMPT_ID`、`LEASE_WAIT_MS`、`RECONCILED` | `tools/draw_jobs.py`、`tools/comfy_flow.py`、`tools/draw_hq2.py` |
| QA 提速 | 常驻 worker `tools/qa_worker.py`（127.0.0.1 临时端口 + token，状态 `state/qa-worker.json`，空闲 15 分钟退出）；`qa.py` 优先走 worker、自动拉起、失败回退旧子进程；`detail_prescreen.py` 的 YOLO 权重进程内只加载一次 | `tools/qa_worker.py`、`tools/qa.py`、`tools/detail_prescreen.py` |
| 身份/保真 | `tools/identity_check.py`（后端优先级 insightface → 本地 CLIP/DINO → classic_cv 弱后备；无脸返回 UNKNOWN/NO_FACE）；`qa.py --identity-src/--min-identity/--hand-probe`；`fidelity_check.py` 增加 histogram/phash/edge 辅助指标与比例差异提示 | `tools/identity_check.py`、`tools/fidelity_check.py`、`tools/qa.py` |
| 姿势素材 | `refs/openpose/<stem>.png` 约定；`refs.py pose-lock` 有骨架时追加 openpose 命令；`refs.py missing` 列出缺深度/骨架的姿势；`tools/pose_fill.py` 通过 ComfyUI 预处理器补齐（缺节点退出码 2） | `tools/refs.py`、`tools/pose_fill.py` |
| 试稿选优 | `draw_hq2.py --draft-variants N`（1–6）：先低成本出 N 张按技术分选最佳 seed 再定稿；试稿清理；MCP `draft_variants`；结果带 `draft` / `DRAFT=` | `tools/draw_hq2.py`、`src/draw-gate.js`、`src/mcp-comfy.js` |
| 云端兜底质检 | `cloud-provenance.js` 识别 `<DSH_HOME>/image-gen`、`attachments`、工作区 `dsh-image-gen/image-<hex>.<ext>`、PNG `dsh_cloud`、sha 侧车 `state/cloud-images.json`、请求 `cloud:true`；发图闸对云端图同样要求 QA 记录 | `src/cloud-provenance.js`、`src/bridge.js`、`src/media/file-send-route.js`、`src/draw-gate.js` |
| 配方治理 | `DRAW_RECIPE_VERSION=2` 兼容读取 v1 并内存迁移；保存经 `sanitizeDrawRecipeInput`；`lintDrawRecipe` 提醒过时参数；MCP 回执 `RECIPE_LINT=` | `src/draw-recipes.js`、`src/mcp-comfy.js` |
| 参考索引监听 | `tools/refs_watch.py` 监听 refs 变化并重建 `wardrobe_index.json` / `pose_tags.json`；已接入启停脚本常驻与停止目标 | `tools/refs_watch.py`、`scripts/start-lifecycle.mjs`、`scripts/stop-targets.ps1` |

## 2. 新增与变更接口

### 环境变量
- 租约/台账：`QQB_GPU_LEASE_FILE`、`QQB_DRAW_LEASE_TTL_MS`、`QQB_DRAW_LEASE_WAIT_MS`、`QQB_DRAW_JOBS_FILE`、`GSV_BOOT_WAIT_MS`（沿用）
- QA：`QQB_QA_WORKER`（`0` 禁用）、`QQB_QA_WORKER_FILE`、`QQB_QA_WORKER_IDLE_MIN`、`QQB_QA_BBOX`、`QQB_QA_PICK`、`QQB_QA_LEDGER`
- 身份：`QQB_FACE_MODEL`、`QQB_BBOX_DIR`、`QQB_HAND_MODEL`、`QQB_FACE_FALLBACK`、`QQB_IDENTITY_MODEL_DIR`、`QQB_IDENTITY_MODEL_NAME`、`QQB_CLIP_DIR`、`QQB_DINO_DIR`
- 云端：`QQB_CLOUD_IMAGE_DIRS`、`QQB_CLOUD_PROVENANCE_FILE`
- 参考库：`REFS_WARDROBE_SRC`、`REFS_OUT`

### CLI 与 MCP
- `python tools/draw_jobs.py status|pending|reconcile [--json]`
- `python tools/comfy_flow.py draw ... --json` 与 `python tools/draw_hq2.py ... --json` 顶层新增 `job_id`、`prompt_id`、`lease_wait_ms`、`reconciled`；hq2 的 `--draft-variants N` 另带 `draft: {variants, chosen_seed, scores}`
- `python tools/qa.py <图> --identity-src <原图> [--min-identity 0..1] [--hand-probe] [--no-worker]`
- MCP `comfy_draw` 新增 `identity_src`、`min_identity`、`draft_variants`、`fidelity_src`；`comfy_check` 新增 `identity_src`、`min_identity`；回执新增 `IDENTITY=`、`JOB=`、`PROMPT_ID=`、`LEASE_WAIT_MS=`、`RECONCILED=`、`DRAFT=`、`RECIPE_LINT=`
- `python tools/refs.py missing [--kind depth|openpose|both] [--limit N]`；`python tools/pose_fill.py --list|--dry-run|--kind ... [--limit N]`；`python tools/refs_watch.py --once|--force|--dry-run|--interval N`

## 3. 验收

全部 **149 个 offline 测试通过**（批量 `node scripts/test-all.mjs --skip test-audit` → 136/136，用时 371.2s；12 个 `test-audit-*.mjs` 首轮批量已过；`test-audit.mjs` 单独 → 1/1，136.9s）。关键回归：
- `node scripts/test-draw-chain-audit.mjs` → 56/56
- `node scripts/test-draw-runtime.mjs` → 19/19
- `node scripts/test-draw-recipes.mjs` → 9/9；`test-draw-jobs.mjs` → 10/10；`test-draw-people.mjs` → 3/3
- `node scripts/test-gpu-lease.mjs` → 15/15（不要同时设置 `QQB_GPU_LEASE_FILE`，它会污染测试自身的临时根）
- `node scripts/test-qa-worker.mjs` → 13/13；`test-qa-identity.mjs` → 8/8；`test-identity-check.mjs` → 6/6
- `node scripts/test-cloud-gate.mjs` → 8/8；`test-image-sender.mjs` → 15/15；`test-mcp-servers-stdio.mjs` → 全接入正常
- `node scripts/test-refs-watch.mjs`、`test-start-lifecycle.mjs`（28 项）、`test-stop-targets.mjs`（8 项）→ 全过
- `node scripts/test-voice-chain.mjs` 29/29、`test-voice-idle.mjs` 37/37、`test-guard-tts-watchdog.mjs` 19/19
- `tools/test_refs_pose_fill.py`、`tools/test_refs_index_util.py`、`tools/test_identity_check.py`（6 tests）→ 全过

## 4. 已知边界
- 本机 ComfyUI 0.49.2 已有 openpose/depth ControlNet 模型，但 custom_nodes 没有 `comfyui_controlnet_aux`/预处理器节点；`pose_fill.py` 实跑会在探测阶段退出 2，需要先装预处理器并单独验证预处理器对线稿的关键点检出率。
- `identity_check.py` 当前默认走 `classic_cv` 弱后备（无 insightface/onnxruntime，transformers 本地无 CLIP/DINO 权重）；它用于告警，不当作可靠的换人硬判；有本地模型权重后无需改调用方即可升级后端。
- 云端图识别依赖路径规则、PNG `dsh_cloud` 或已写入的 sha 侧车；从未经过本桥接且被改名/移动的云图需显式 `QQB_CLOUD_IMAGE_DIRS` 或在发图请求带 `cloud:true`。
- `draw-jobs.jsonl` 为追加记录不做自动压缩；试稿 job 记录会留下已清理的临时路径，对账只处理 `submitted/timeout`。
