# 情绪系统重构 · 进度存档（2026-10-31 21:2x 暂停，明天继续）

## 一句话现状
统一情绪引擎 `src/emotion.js` 已上线并接到 bridge.js 全链路（提示词/语音/管理命令/落盘），三套测试全绿，线上情绪库已恢复成「4 个记仇用户 + 2 个会话」。桥接正跑新代码 PID 30396。

## 已完成
- `src/emotion.js`（1079 行）：8 维心情（joy/anger/hurt/shy/lust/tired/bored/smug）+ 事件表 + 关系好感(affinity) + 记仇分(score/strikes) + 半衰期衰减 + 疲劳/被冷落/冷场 + 说话模式 + 声音参数 `voiceToneParams` + 提示词渲染 `formatEmotionPrompt` + `/心情` 视图 `describeEmotion`。
- `src/bridge.js` 接入 10 处：
  1. import（:18-20）
  2. 情绪库读写/迁移（:149-199，EMOTION_FILE、writeEmotionFile、IIFE 迁移、saveEmotionStore 800ms 防抖）
  3. `recordEmotionV2` / `sootheEmotionV2` / `formatEmotionV2` / `emotionCfgOf`（:200-282）
  4. 语音情绪偏置 `emotionVoiceBiasV2` + 缓存指纹带 `mode:band` + `voiceEmotionParams` 叠加（:2368、:2395-2397、:2455-2459）
  5. TTS 三处调用点带 `convKey`（:6878 send-voice、:9874/:9906 onebotSend 语音标记）
  6. 唤醒提示词注入情绪段（:13947-13958）
  7. `recordSentMessagesV2` 里 `noteSelfSpoke`（:13163）判定「说完没人接」
  8. reserved2 入站调 record/soothe（含 hasMedia/stickerOnly）
  9. 管理命令 `/心情` `/心情重置` `/脾气` `/原谅` `/原谅 某人`
 10. 启动日志报迁移（main() 开头，:1786 起）
- `config.json` 的 `socialV2.emotion`（enabled/gain/权重/疲劳/静默/关系衰减等，已写死一份方便调）。老的 `socialV2.attitude` 保留，只作 grudge 配置 + 迁移来源。
- 新脚本：`scripts/preview-emotion.mjs`（只读看提示词段/`/心情`/`/脾气`）、`scripts/emotion-prune.mjs`（干跑为主，`--apply` 才写回并备份）。
- 测试：`scripts/test-emotion.mjs` 23/23、`scripts/test-attitude-integration.mjs` 7/7、`scripts/test-emotion-integration.mjs` 8/8（新增两条回归：迁移要在启动日志里报一声；迁移来的记仇分不许被后续保存冲掉）。
- 线上数据已修：21:10 那次「保存把迁移数据冲掉」是旧版 IIFE 里调了 `saveEmotionStore()`（撞 `emotionSaveTimer` 的 TDZ）导致内存里是空壳，已改成只 `writeEmotionFile`。合并回 attitude.json 的 4 个记仇用户：神 3.6、溯游虞 4.6、琛风 1、吃你个大辣椒 2（原文都在）。备份 `state/emotion.json.bak-2026-10-31T13-15-40-389Z`。

## 明天要继续的
1. 真人在 QQ 里试管理命令：`/心情`、`/心情重置`、`/脾气`、`/原谅 某人`、`/原谅`（测试里验过，线上没跑过）。
2. 听一次真实语音，确认情绪偏置听感（生气时冷/快、开心时软/慢）；缓存指纹已带 mode:band，不会命中旧音频。
3. 决定 `scripts/attitude-prune.mjs` 去留（现在只认 attitude.json，已被 emotion-prune 取代、无引用）——删掉或改成一行转发。
4. 可选：`docs/README` 补一段情绪系统说明（配置项、命令、日志前缀 `[情绪]`）。
5. 观察 `state/emotion.json` 别再被冲掉（已有回归用例；线上每隔一阵看一眼人数）。
6. 老 `state/attitude.json` 只留作备份，不再写入；确认没别的脚本还在读它。

## 常用命令（node 不在 PATH）
```bash
NODE=C:/Users/TaiNiu/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/node/bin/node.exe
$NODE --check src/bridge.js
$NODE --test scripts/test-emotion.mjs
$NODE --test scripts/test-attitude-integration.mjs
$NODE --test scripts/test-emotion-integration.mjs
$NODE scripts/preview-emotion.mjs            # 列出所有有心情/记仇的会话
$NODE scripts/preview-emotion.mjs group:780075412
$NODE scripts/emotion-prune.mjs              # 干跑；--apply 才写回
powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/restart-bridge.ps1
```

## 坑（踩过的）
- 模块加载期（:149-186）不能调 `log()`：`LOG_LINE_MAX`/`emotionSaveTimer` 都在 TDZ，会变成「(日志参数无法序列化)」或者直接抛。
- 迁移日志要放 `main()` 开头（`const cfg = loadConfig();` 之后）：测试 harness 在 `bot.onPrivateMessage` 那行就 return，放文件末尾的日志在测试里根本不执行。
- `listAttitude`/`describeAttitude` 在 `src/attitude.js`，不在 `emotion.js`。
- `edit` 工具会把整份文件回显，只打印一行确认，别 JSON.stringify 结果。
