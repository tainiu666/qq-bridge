# 八批架构升级与运行边界

## 实现与开关

| 批次 | 运行行为 | 验证入口 |
| --- | --- | --- |
| 1 | Rust 管道操作 4 读取帧数与请求字节数，查询本身不计数。Python 记录握手冷启动、管道耗时、超时和回退次数。合成基准采样父子进程内存及 CPU。 | scripts/check-native.mjs、scripts/bench-seven.mjs、scripts/bench-native-media.mjs |
| 2 | 下载、转码、浏览器默认分别限 4、2、2。设置 QQB_RESOURCE_DIR 为各参与进程共用的本机绝对目录后，以 SQLite 写事务占槽。进程退出时由系统释放。GPU 继续使用原有租约。 | scripts/test-upgrade-shared-budget.mjs |
| 3 | QQB_GROUP_SQLITE=shadow 在 JSON 写入成功后增量更新 WAL 副本，失败时下次写入重建。控制台重置也清空副本。QQB_DRAW_SQLITE=1 允许绘图任务按 ID 查询使用 WAL 索引，保留对同长改写和残尾的检查。 | scripts/test-five-snapshot.mjs、tools/test_draw_jobs_index.py |
| 4 | 本地视频和 OneBot 内联视频分块落入私有临时目录，抽帧后清理。内联 JSON 仍需整体解析。丢弃超过模型上限的图片输出前先检查文件长度。 | scripts/test-upgrade-video-worker.mjs |
| 5 | 操作 5 在一次缩放、一次遍历中计算全图及发色。复用图库尺寸和缩略图，长度异常时重建。QQB_PALETTE_MODE 默认 python，可选 shadow 对照或 native 加速。 | tools/check_native_palette.py、tools/test_wardrobe_thumb.py |
| 6 | QA 服务按需复用最多两个拼图解释器，子进程超时后回收。QQB_QA_SHEET_POOL=0 恢复单次 CLI。语音停止时取消旧队列和延迟启动，后续请求可正常启动。 | tools/test_qa_sheet_slots.py、scripts/test-five-worker-stats.mjs |
| 7 | 会话恢复和 OneBot 输入分别由 session-store.js、media/onebot-input.js 管理。损坏状态保持只读，恢复时尊重已删除条目及全量重置。 | scripts/test-five-sessions.mjs、scripts/test-media-search.mjs |
| 8 | 同目录 LoRA 清单合并异步扫描，排名和触发词更新使缓存失效。相同搜索合并在途请求，缓存按配置隔离，主动清空后旧结果不得回填。7799 前台每 5 秒刷新，闲置一分钟后每 15 秒刷新，隐藏且无操作时暂停普通请求。 | scripts/test-four-3j.mjs、scripts/test-four-4k.mjs、scripts/test-issue-followup-mcp.mjs |

## Rust 运行时开关一览

所有 Rust 路径都是可选增强：产物缺失、协议不符、超时或结果异常时回退原 JS/Python 实现。构建产物都在忽略目录，不入库。

| 开关 | 默认 | 生效路径 | 关闭/回退 |
| --- | --- | --- | --- |
| `QQB_CHAT_CORE` | `auto` | Rust→WASM 群聊计算（详见 [rust-chat-core.md](rust-chat-core.md)） | `js` 禁用；`shadow` 对照后仍用 JS；`native` 强制尝试六项内核 |
| `QQB_HTML_MODE` | `js` | `native/qq-perf` 的 HTML→纯文本 | 未设置或无效值走 JS；仅 256 KiB–2 MiB 合法 Unicode HTML 进管道 |
| `QQB_NATIVE_MEDIA` | 关闭 | `native/qq-perf` 的 SHA-256 / 文件头探测 | 默认用 Node `crypto` 与普通读取；仅 `=1` 启用共享管道 |
| `QQB_PALETTE_MODE` | 由状态文件决定，默认 `python` | `tools/native_palette.py` 的 64×96 色板提取 | `shadow` 对照后仍用 Python；`native` 才返回原生结果；`python` 禁用 |
| `QQB_NATIVE_BINARY` | 发行构建默认路径 | 覆盖 `qq-perf` 可执行文件路径 | 仅用于隔离测试/自定义构建 |
| `QQB_NATIVE_SSIM` | 启用（库存在时） | `tools/fidelity_check.py` 的 SSIM/RGB 动态库 | `=0` 或库不存在/接口异常时用 NumPy |

色板模式优先级：`QQB_PALETTE_MODE` 环境变量 > `state/performance/native-palette.enabled` 空文件（`QQ_BRIDGE_TEST_LIVE=0` 时忽略） > `python`。CI 构建并验证 Rust chat-core、`qq-perf` 和原生色板；`native/fidelity` 动态库不随 CI 构建，由离线基准脚本按需生成。

## 启用和恢复

- 先在独立临时目录测试，运行 node scripts/test-all.mjs 验证离线行为。Rust 在 native/qq-perf 下以 cargo build --release --locked 构建。无原生程序或协议不兼容时，色板回退 Python。
- 不设置共享目录时，各进程独立限流。跨进程协调仅覆盖接入同一目录的调用方，不能约束独立运行的外部命令。不要在使用中移动或删除槽位文件。
- 两个存储开关默认关闭。JSON 和 JSONL 仍是恢复依据。群状态仍逐行检查嵌套修改并写完整快照，绘图索引仍读取台账字节以检测改写。不要使用副本覆盖正式数据。关闭开关即可回到原读写路径。
- 桥接、运维台和常驻 Python 服务各自在重新加载后使用新代码。上线前核对活动任务，在空闲窗口逐项启用。若出现排队、回退或内存占用异常，先撤销对应开关并重新加载相关进程。必要时按批次倒序回退提交并保留运行数据。

## 本机启用与回退

在本机未纳入 Git 的 state/performance/ 下用同名空文件启用各项功能。显式环境变量优先，QQ_BRIDGE_TEST_LIVE=0 时忽略这些文件。

- shared-slots.enabled 让下载、转码和浏览器使用同一项目的 slots/ 目录协调并发。
- group-shadow.enabled 在保存群状态时同步写入 SQLite 副本，恢复仍以 JSON 为准。
- draw-index.enabled 为默认绘图台账按需建立 SQLite 索引，保留原 JSONL。
- native-palette.enabled 在下次建图库索引时使用 Rust。监听器的 Python 缺少 Pillow 时，索引脚本会尝试本机 DSH 的 Python。原生调色板不可用时回退 Python 算法。

移走对应标记并重载相关进程即可撤销本机设置，保留台账与副本。QA 拼版池默认启用，设置 QQB_QA_SHEET_POOL=0 后重载 QA worker 可关闭。

## 离线性能样本

tools/bench_palette_index.py 的 100 张合成图批量索引三轮输出一致。Python 耗时 2082.87、2016.56、2104.51 ms，原生路径耗时 511.93、471.65、503.13 ms。每批共 101 次管道往返，包含一次握手。计时覆盖批量建索引，不能据此推算 QQ 消息端到端延时。

## 后续迁移：网页正文提取

浏览器渲染和纯 HTTP 路径共用 `src/native-html.js`。URL 校验、请求、浏览器调度、标题处理和结果截断仍由 JS 负责。Ego 已返回的正文和 HTTP 纯文本直接沿用原路径。

桥接启动时读取 `QQB_HTML_MODE`。未设置或值无效时使用 `js`。设置 `shadow` 时逐页比较两种实现并返回 JS 正文。设置 `native` 时直接使用 Rust 正文。建议先用 `shadow` 观察目标页面，特别是嵌套不规范的 HTML 和特殊字符实体。切回 `js` 并重载桥接即可停用。

仅 256 KiB 至 2 MiB 的有效 Unicode HTML 进入本地管道。每个桥接进程最多一个在途提取请求，忙时走 JS。新进程先握手，单次管道请求超时 1 秒，空闲 30 秒回收。握手、超时、退出或解码错误触发 JS 回退，60 秒后允许再试。管理端 `GET /api/status` 的 `htmlExtraction` 返回当前模式、原生次数、对照次数、差异次数、失败及旁路次数，计数器不保存网页内容。

在项目根目录运行以下命令。正式路径为 `native/qq-perf/target/release/qq-perf`（Windows 带 .exe）。隔离验证时可将 `CARGO_TARGET_DIR` 指向独立的绝对目录，检查与基准脚本会跟随该目录，桥接仍使用正式路径。正式构建时取消该变量，注意同一可执行文件也用于图库色板。

```sh
cargo test --release --locked --manifest-path native/qq-perf/Cargo.toml
cargo build --release --locked --manifest-path native/qq-perf/Cargo.toml
node scripts/check-native.mjs
node --test scripts/test-native-html.mjs scripts/test-four-3a.mjs
node scripts/bench-native.mjs
```

本机 1,000,000 字节重复段落样本每轮预热 5 次、计时 100 次。三轮吞吐量为 JS 101、106、103 次/秒，Rust 144、148、146 次/秒（2026-12-27 复测 JS 82–87、Rust 119–123 次/秒，p95 约 14.5–16.9 ms 对 9.5–10.6 ms）。计时包含进程间传输和 UTF-8 编解码，未计冷启动、抓取或浏览器渲染。具体收益随页面结构变化。

2026-12-27 同机离线复测其它开关的结论：

- `bench-chat-core.mjs`：200 条密集引用链自动走 Rust 约 265 µs，对比纯 JS 约 4104 µs；但 `native` 全量下稀疏/无引用/历史/关键词等小输入反而更慢（例如 `read` 5.2 µs 对 1.2 µs），所以默认 `auto` 只放行满足条件的 `threads`。
- `bench-native-media.mjs`：Node `crypto` 的 SHA-256 约 1.3–1.7 GB/s，`qq-perf` 管道约 0.15–0.23 GB/s（慢约 7–10 倍）；文件头探测约 0.10 ms/次。因此媒体 hash 保持默认关闭，只有需要进程隔离时才开。
- `bench_palette_index.py`：100 张合成图的批量索引 Python 约 2.0–2.46 s，原生约 0.46–0.62 s（约 4 倍）；单图 p95 约 29–30 ms 对 25–30 ms，差异不稳定。色板仍保持默认 Python、按需启用 native。

## 图像保真检查的可选加速

`tools/fidelity_check.py` 在整图模式复用 SSIM，分栏模式独立计算栏内与整图结果。仅 SSIM 和 RGB 统计使用本地动态库，边缘检测继续使用 NumPy。

在项目根目录执行 `python -B tools/bench_fidelity_native.py` 可用本机 rustc 编译临时库并做离线对照。加 `--install` 时，只有逐项结果一致且 1024×1024 两项中位耗时分别至少减少 30%，才原子替换 `native/fidelity/target/` 下的动态库。需要 Python、NumPy、Pillow 和本机 Rust 编译器。动态库不入库，换机器或修改 Rust 源码后需重新构建。

未安装、接口不可用、尺寸不适合或设置 `QQB_NATIVE_SSIM=0` 时使用 NumPy。新启动的 Python 进程读取本机动态库。验证可运行 `node scripts/test-perf-fidelity.mjs`，涵盖整图、分栏、禁用及无库回退。
