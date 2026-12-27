# 大肥鱼语音与唱歌

## 本机自动调优

在仓库根目录运行 `node scripts/tune-voices.mjs <批次名>`。每套音色取一个常用档位，三句中文或日文，原配方及三套候选使用逐句相同的种子。先用两句选出一套，再用第三句检查。批次名只用英文字母、数字、下划线或连字符。相同批次会跳过已有合成和评估，调整模型或工具版本后请换批次。

默认只评估。确认结果后同一命令加 `--apply`，独立写入对应音色目录的 tuning.json。已存在的其他配方会阻止覆盖。加 `--rollback` 按批次部署记录撤回，跳过安装后被人工改动的配方。本轮含额外两组近邻参数，撤回命令为 `node scripts/voice-tune-select.mjs tune1221 --rollback`。

合成时按语言、档位、原参数、提亮设置和参考材料指纹匹配，失败沿用原配方。中文参考稿中的一至三个连续大写英文字母按中文读音展开，保留磁盘原文。测试仅覆盖本机当前的提亮设置，开启呼吸或水声时不应用调优。

音频、回读和分数保存在 state/voice-tuning 下，勿上传。summary.json 汇总 ERes、CAM++、DNSMOS、Whisper 回读，权重分别为 40%、20%、20%、20%。标准句繁简等价，按最长公共子序列除以较长字数计算，反复念也会扣分。每句须通过声学自检及最低分 0.5、0.35、2.7、0.7。分数只反映本批次，不代表人耳相似百分比。真实使用仍保留随机采样与原有复核。

## 说话

用 `[voice:excited:今天的阳光真好呀！]` 指定档位。原有 daily、sweet、spicy、explain 继续可用。新增 coax（哄人）、sad（委屈）、angry（生气）、sleepy（困倦）、excited（兴奋）、whisper（轻声）。新增档位通过语速和采样温度调整表达，轻声档不保证真实耳语。可在 `socialV2.voice.tts.profiles` 覆盖参数和绑定 voice。会话提示词更新后在新会话验证。

最终选定的音色目录提供 ref.wav、ref.txt、ref.json。可在 ref.json 的 references 中为 aux1.wav 至 aux3.wav 分别填 lang、profile、cps、f0。以语种筛选、档位与语速音高排序，最多使用两段。更新参与合成的参考文件会刷新缓存。首次合格即用，失败后按 review.retries 生成有限候选，通过声学检查及发送复核后按声学分选优，最终文件原子发布。

学习素材的噪声、削波、混响和多人声风险写在 quality.sample。缺说话人标签时，声学代理只提供风险提示。全部候选高风险时保留标记并交由安装验收。新学嗓子有至少两条合格 ERes 结果才写有效 speakerBaseline。旧嗓子不自动重写。ref.json 的 calibration 可设 minSpeakerSim、minCamSim、minMos、asrMinCoverage，可在 languages 和 profiles 下按语言和档位覆盖。有效基线会把 ERes 下限提高到至少低样本分减 0.15，自动计算值上限 0.65。两次样本只适合作为初值。

CPU 质检进程按需加载 ERes、CAM++ 和 DNSMOS。默认空闲 60 秒退出，可用 VOICE_WORKER_IDLE_MS 调整。异常时异步尝试单次脚本。CAM++ 可用 CAMPPLUS_MODEL 指定权重。

## 原曲点歌

群聊唤醒大肥鱼或私聊说「点歌 晴天 周杰伦」。回复标记为 `[play:晴天 周杰伦]` 或 `[点歌:晴天]`，每条只处理第一首。指定歌手时匹配标题和歌手，未指定时可能命中同名曲。仅接受可播放的 60 至 480 秒完整曲目，不接受本地路径、链接或近似曲目。共用串行歌曲队列和会话权限检查，跳过分离、移调、唱转和混音。原曲经响度处理，按 QQ 语音限制切为每段最多 60 秒，发送结束清理临时分段。回执未确认先核对，不自动重发。明确点名翻唱用 `[sing:歌名]`。

点歌在第一段前发歌名、原唱和段数。翻唱在确认音源后报歌名和原唱，每首一次。原唱字段取自所选发行版本的歌手信息，不能保证是历史首唱者。近似音源、视频和本地文件只标音源歌手，未知时不猜。仅生成不发送时不报幕。

## 唱歌

默认使用当前说话音色。在同一音色目录的 singing 子目录放入本人独唱干声 WAV，可按风格和音区命名，例如 ballad-high.wav。自动调音开启时按文件名匹配 style，再按有效音域选取。缺少唱歌样本时沿用说话参考。关闭 autoPitch 会同时关闭自动选唱歌参考。下列设置位于 socialV2.singing。

| 设置 | 缺省值 | 作用 |
| --- | --- | --- |
| autoPitchMaxSemi | 3 | 自动移调绝对上限，最多 4 个半音 |
| minScore | 78 | 审核最低分 |
| minSpeakerSim | 0.35 | 唱转干声抽样与目标参考的 ERes 下限，需按实际歌声校准 |
| localRepair | true | 最多修 3 处，单处最多 6 秒，总计最多 15 秒，交叉淡化 80 毫秒 |
| autoCloneMaxSeconds | 180 | 允许整段重唱的时长上限 |

音准命中和发声时间重合各需至少 50%，整体移调偏差不得超过 150 音分。复审不通过时默认拦截。默认只用目标音色修复或重唱，单次显式传 autoCloneOriginal=true 才允许尝试原唱音色。控制台原有 review=false 和 forceSend=true 仍是人工例外。回执未知先核实，不能自动重发。

音源、分离、音域分析、唱转、混音缓存位于 state/sing-cache/v2。默认 2 GiB、256 项，可用 SONG_CACHE_MAX_BYTES 和 SONG_CACHE_MAX_ENTRIES 调整。链接音源按 URL、时长和 UTC 日期分隔。唱转权重、配置、脚本及音频内容均参与唱转缓存键。

## 验收范围

2026-12-21 在主工作区运行离线筛选 voice、sing、v5-、gpu-lease、guard-tts-watchdog、ffmpeg-path、functional-audit、preset，共 29 个脚本通过。外置 voice-tool 缺失，相关可选断言跳过。新测试入口为 `node scripts/test-all.mjs --only v5-`。

本机实测 GPT-SoVITS 一句 excited，关闭提亮、ASR 回读和通用兜底，声纹 0.777，MOS 3.095。Seed-VC 以 9 秒说话片段做 12 步干声转换，审核 86.8，目标声纹 0.8509，提示采样突变。专用唱歌参考、完整歌曲听感、真实长歌修复和 QQ 实发均未验收。合成数据覆盖局部修复、拼接时长及混音。

## 本地重选参考片段

使用原始录音对应的分离人声轨。以下流程限 cute77 日常和 cute77-soft 轻柔，沿用本机对应的 daily 和 spicy 档位。扫描中排除的两个时间范围对应本次录音原有主参考。换录音前需核对时间范围。每组使用新批次名，在仓库根目录运行，Python 指向本机 GSV 环境。

1. 用 `python scripts/reference-scan.py <人声轨> state/voice-tuning/<候选批次>/scan` 提取片段并本地回读。用 `node scripts/reference-shortlist.mjs state/voice-tuning/<候选批次> --save` 输出 selection.json。检查主参考文字是否与音频吻合，存疑时只用作辅助音。
2. 用 `node scripts/voice-autotune.mjs <批次> --references` 分别合成无 selection.json 的基准和有 selection.json 的候选。独立复测时另建一对批次，两边都加 `--confirm`。同一批次不得替换 scan 下的素材。显存忙时等空闲再运行，已有完整合成记录会跳过。
3. 对每批运行 `python scripts/voice-tune-measure.py <批次>`。原有 ref.wav 始终作声纹基准。运行 `node scripts/reference-report.mjs <基准批次> <候选批次> [更多候选批次]`，最后一个批次目录生成 summary.json 与 listen.html。候选编号在各音色内按批次顺序累加。
4. 前两句按综合得分和声纹选一组，后两句留验。逐句检查声学、双声纹、DNSMOS 和回读覆盖率，另对照原版汇总。预测指标不能代替听感。报告只给建议，不写正式音色、不发送 QQ。

## 日常 6 和轻柔 3 的联合调参

本地复现实验使用三个新的批次目录 A、R、B，都从 refcheck1221 复制 selection.json 和 scan。原始对照来自 refbase1221 和 refcontrol1221，日常 6 对应 refmain1221 的第一组，轻柔 3 对应 reselect1221 的第三组，第二轮参考均用 refcheck1221 第一组。报告会校验参考音字节、提示词、原音色指纹、句子和种子。

1. 分别运行 `node scripts/voice-autotune.mjs A --joint` 和 `node scripts/voice-autotune.mjs R --joint --joint-refine`，每批结束后用上文的 voice-tune-measure.py 测量。每种参考试五组采样参数和语速，保留原分句策略。
2. `node scripts/joint-report.mjs A R B --screen` 按前四句合格数量排序，同数量按综合分减去声纹总体标准差的 40 倍排序。入围名单只写一次。
3. `node scripts/voice-autotune.mjs B --joint --confirm` 只对入围参数合成第二组四句。完成测量后运行 `node scripts/joint-report.mjs A R B`。B 目录保留八句三组试听页和完整统计。复测用的是上轮重选参考时用过的台词，未用于本轮参数排序。
4. 八句都要通过逐条检查。双声纹综合值按 ERes 两份和 CAM 一份求均值，要求高于原版和仅换参考，各模型及复测综合值不低于原版，标准差不高于仅换参考。回读覆盖率不低于原版，预测音质均值最多下浮 0.05。未通过不自动改选其他组合，不写线上配方。
