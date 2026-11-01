# 情绪系统重构 · 进度存档（2026-10-31 21:2x 暂停，明天继续）

## 一句话现状
统一情绪引擎 `src/emotion.js` 已上线并接到 bridge.js 全链路（提示词/语音/管理命令/落盘），三套测试全绿，线上情绪库已恢复成「4 个记仇用户 + 2 个会话」。桥接正跑新代码 PID 30396（2026-11-01 09:10 起为 PID 29972）。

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

---

## 2026-11-01 09:0x 收尾（本机实测）

已结清：
1. `scripts/attitude-prune.mjs` 删除；`emotion-prune.mjs` 判据修正（历史 strike 带 `via` 就保留，不再用 `detectTargeting` 翻案），干跑零误删后 `--apply`，记仇分规范成 Σweight：神 4 / 溯游虞 5 / 吃你个大辣椒 2；琛风（剩 0.8 已过期）与零分用户出名单。备份 `state/emotion.json.bak-2026-11-01T01-10-00-821Z`。
2. `package.json` 新增 `emotion:preview` / `emotion:prune` 两个 script（:69-70）。
3. 文档：新写 `docs/guides/EMOTION_SYSTEM.md`（7541 字节），并在 `docs/README.md` 的 guides 表格（:29）与「想找什么」（:83）各加一行。
4. 有效性核查：`normalizeEmotionConfig({}, attitudeRaw)` → enabled=true / thr=3 / strong=6 / decayDays=7 / ownerExempt=true / gain=1；`voiceToneParams` 六种极端心情实测分档正确：暴怒→cold(+0.022/-0.2/-3/+0.086)、委屈→woeful(-0.134/-0.094/-1/+0.02)、开心→playful(+0.134/+0.096/+1/+0)、发骚→horny(+0.032/+0.18/+3/-0.05)、犯困→sleepy(-0.2/-0.2/-3/+0.08)、基线→calm(全 0)。（注意：手搓 store 测分档时 `moodAt` 必须给 `Date.now()`，否则按 1970 衰减到基线、全部落到 calm。）
5. 测试复跑：`--check` 四个文件全过；`test-emotion` 23 / `test-attitude-integration` 7 / `test-emotion-integration` 8，全 0 fail。

仍未做（都需要真人）：
- SnowLuma 掉线：进程被拉起（PID 21188）但只开了 WebUI 5099，没登录 QQ（3000/3001 无监听，`/api/status` 401）。需在 http://127.0.0.1:5099 扫码/快速登录后 bridge 自动重连。
- QQ 里手试 `/心情` `/心情重置` `/脾气` `/原谅` `/原谅 某人`。
- 听一次真实语音，确认情绪偏置上耳（缓存指纹已含 `mode:band`，改心情不会命中旧音频）。

桥接现状：PID 29972（09:10:14 guard 拉起），加载 3 人情绪库；SnowLuma 未登录期间每 30s 刷一条「首次连接失败（code=1006）」，属预期不崩。


## 2026-11-01 09:5x 补刀：记仇分焊进嗓子（grudgeHeatOf）

背景：m00726 那个问题「情绪和语音打通了吗」当时只能答「打通一半」——心情进语音，记仇只进提示词，于是第 3 天出现「文字还冷着、声音已经热了」。这一刀把缝焊上。

改动：
- `src/emotion.js:925` 新增 `grudgeHeatOf(store, convKey, cfg, nowMs)`：本会话里 decayedScore 最高的那个人，`< threshold` 给 0，否则 `0.35 + 0.65*(worst-thr)/(strong-thr)`，`strongThreshold` 满格 1。
- `voiceToneParams(snapshot, cfg, opts)` 收 `opts.grudgeHeat`：`speed +1.5%`、`temperature -0.09`、`topK -2`、`rep +0.035`；热度 ≥0.8 直接压成 `cold`；返回值多一个 `grudgeHeat` 字段。向后兼容（describeEmotion / preview 仍传两参）。
- `src/bridge.js:2489 emotionVoiceBiasV2` 同时取 snapshot 与 heat 传下去；缓存指纹（`:2520`）从 `mode:band` 扩成 `mode:band@heat`，热度变了必重合成；`:2600` 加一行 `[语音] 情绪 x/y｜记仇热度 z｜speed…`，以后从 bridge.log 就能看见这次语音拿的是什么参数。
- 为什么不按人：`synthesizeVoiceForV2(text, opts)` 只有 convKey，没有「这句说给谁听」；按人偏置要改三处调用链（7443/10513/10545）并给 onebotSend 加 speakerId，留作下一步。

实测（真实 state/emotion.json，2026-11-01 09:48）：
- `private:2861213709` 热度 0，偏置全 0（管理员永远不在名单里）。
- `group:780075412` 心情 woeful/2、热度 0.78（溯游虞 5 分最近记的）：只按心情 temp −0.092 / topK −1 / rep 0.032；叠记仇后 temp −0.162 / topK −3 / rep 0.06 / speed −0.065→−0.053。

测试：`test-emotion.mjs` 23→25（记仇热度四断言 + 声音参数更冷）；`test-emotion-integration.mjs` 8→9（seed 6 分 → bias.mode==='cold' && grudgeHeat===1，别的会话不串味，`/原谅` 后热度归零）；`test-attitude-integration.mjs` 7 条仍全绿。

桥接现状：PID 26736（09:50:10 guard 拉起，已加载新代码）。遗留：按人偏置（同一群对两个人两种音色）还没做。

## 2026-11-01 10:2x 按人偏置（收尾）

心情管「这一阵的空气」，人是谁单独算：同一个群里对骂过她的人冷、对心尖上的人软。

- `src/emotion.js` 新增三个按人查询，全部只读 `store.users[emotionKey(convKey, userId)]`：
  - `personHeatOf(store, convKey, userId, cfg, nowMs)`：这个人的 `decayedScore` 走 `heatFromScore`（过 `threshold` 0.35，到 `strongThreshold` 满 1）。`grudgeHeatOf` 现在也复用它。
  - `personWarmthOf(...)`：`aff = decayedAffinity(...)`，`clamp((aff-20)/60, 0, 1)`。
  - `personChillOf(...)`：膈应维度，`clamp((-aff-10)/40, 0, 1)`（-10 = wary 门槛，-50 = 仇人级）。真实数据现在没有活记仇（管理员 10:17 哄过一次，神 4→1.4、溯游虞 5→1.75、吃你个大辣椒 2→0，全在 thr=3 以下），只剩膈应，所以这一维必须有。
- `voiceToneParams` 吃 `opts.{grudgeHeat, warmth, chill}`：speed `+heat*0.015 -warmth*0.025 +chill*0.012`；temp `-heat*0.09 +warmth*0.06 -chill*0.045`；topK `-heat*2 +warmth -chill`；rep `+heat*0.035 -warmth*0.025 +chill*0.02`；mode 仍只由 heat≥0.8 决定（好感哄不甜仇人）。
- `src/bridge.js`：import 补 `personChillOf/personHeatOf/personWarmthOf`；新增 `lastSpeakerV2`/`msgSenderV2` 两个 Map 与 `noteInboundSenderV2(convKey, messageId, userId)`（`msgSenderV2` 超 400 条淘汰最早）、`resolveVoiceTargetV2(convKey, opts)`（`@` → 引用条发言人 → 最后说话的人）；`emotionVoiceBiasV2(convKey, opts)` 按 target 走 `person*`，没 target 退回 `grudgeHeatOf`；`synthesizeVoiceForV2` 自己解析 `targetUserId`；缓存指纹扩成 `mode:band@heat/warmth/chill/听者`；日志加 `听者 / 亲热 / 膈应`。入站处（`handleIncoming` 早退之后）调 `noteInboundSenderV2(key, messageRef, event.user_id)`。
- 三个 TTS 调用点全带上线索：`/api/socialV2/send-voice` 用 `body.atUserId` / `body.replyToMessageId`；onebotSend 两处用自动回复上下文里的 `atUserId` / `replyToMessageId`。
- 测试：`test-emotion.mjs` 25→28（按人算账、好感软、膈应冷）；`test-emotion-integration.mjs` 9→11（按人偏置 + 路由、膈应比陌生人更凉）；`test-attitude-integration.mjs` 7 条仍全绿。桥接 10:20:58 重启，PID 26276。
- 真实数据算出来的偏置（group:780075412，心情 woeful/2 打底）：神（分1.4 好感-20.57）膈应 0.26 → temp −0.012；溯游虞（分1.75 好感-29.35）膈应 0.48 → temp −0.022；吃你个大辣椒（0/-11.35）0.03；其余 0（普通人原样）。private:2861213709 全 0。
- 没做：`/心情` 视图里还不显示「按人」这三项；`emotion-prune` 与按人无关，未动。
