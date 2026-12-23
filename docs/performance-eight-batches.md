# 八批架构升级与运行边界

## 实现与开关

| 批次 | 运行行为 | 验证入口 |
| --- | --- | --- |
| 1 | Rust 管道操作 4 读取帧数与请求字节数，查询本身不计数。Python 记录握手冷启动、管道耗时、超时和回退次数。合成基准采样父子进程内存及 CPU。 | scripts/check-native.mjs、scripts/bench-seven.mjs |
| 2 | 下载、转码、浏览器默认分别限 4、2、2。设置 QQB_RESOURCE_DIR 为各参与进程共用的本机绝对目录后，以 SQLite 写事务占槽。进程退出时由系统释放。GPU 继续使用原有租约。 | scripts/test-upgrade-shared-budget.mjs |
| 3 | QQB_GROUP_SQLITE=shadow 在 JSON 写入成功后增量更新 WAL 副本，失败时下次写入重建。控制台重置也清空副本。QQB_DRAW_SQLITE=1 允许绘图任务按 ID 查询使用 WAL 索引，保留对同长改写和残尾的检查。 | scripts/test-five-snapshot.mjs、tools/test_draw_jobs_index.py |
| 4 | 本地视频和 OneBot 内联视频分块落入私有临时目录，抽帧后清理。内联 JSON 仍需整体解析。丢弃超过模型上限的图片输出前先检查文件长度。 | scripts/test-upgrade-video-worker.mjs |
| 5 | 操作 5 在一次缩放、一次遍历中计算全图及发色。复用图库尺寸和缩略图，长度异常时重建。QQB_PALETTE_MODE 默认 python，可选 shadow 对照或 native 加速。 | tools/check_native_palette.py、tools/test_wardrobe_thumb.py |
| 6 | QA 服务按需复用最多两个拼图解释器，子进程超时后回收。QQB_QA_SHEET_POOL=0 恢复单次 CLI。语音停止时取消旧队列和延迟启动，后续请求可正常启动。 | tools/test_qa_sheet_slots.py、scripts/test-five-worker-stats.mjs |
| 7 | 会话恢复和 OneBot 输入分别由 session-store.js、media/onebot-input.js 管理。损坏状态保持只读，恢复时尊重已删除条目及全量重置。 | scripts/test-five-sessions.mjs、scripts/test-media-search.mjs |
| 8 | 同目录 LoRA 清单合并异步扫描，排名和触发词更新使缓存失效。相同搜索合并在途请求，缓存按配置隔离，主动清空后旧结果不得回填。7799 前台每 5 秒刷新，闲置一分钟后每 15 秒刷新，隐藏且无操作时暂停普通请求。 | scripts/test-four-3j.mjs、scripts/test-four-4k.mjs、scripts/test-issue-followup-mcp.mjs |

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

## 图像保真检查的可选加速

`tools/fidelity_check.py` 在整图模式复用 SSIM，分栏模式独立计算栏内与整图结果。仅 SSIM 和 RGB 统计使用本地动态库，边缘检测继续使用 NumPy。

在项目根目录执行 `python -B tools/bench_fidelity_native.py` 可用本机 rustc 编译临时库并做离线对照。加 `--install` 时，只有逐项结果一致且 1024×1024 两项中位耗时分别至少减少 30%，才原子替换 `native/fidelity/target/` 下的动态库。需要 Python、NumPy、Pillow 和本机 Rust 编译器。动态库不入库，换机器或修改 Rust 源码后需重新构建。

未安装、接口不可用、尺寸不适合或设置 `QQB_NATIVE_SSIM=0` 时使用 NumPy。新启动的 Python 进程读取本机动态库。验证可运行 `node scripts/test-perf-fidelity.mjs`，涵盖整图、分栏、禁用及无库回退。
