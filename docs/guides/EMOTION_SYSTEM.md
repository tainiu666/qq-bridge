# 情绪系统（她的心情 · 关系 · 记仇）

欧鲸鲸不是每次都对同一个人同一个态度。她心里有一本账：**此刻什么心情**（8 维）、**对每个人的位置**（好感）、**谁踩过她**（记仇分 + 骂人原话）。
这本账进两处：唤醒提示词（决定她怎么说话）、语音合成参数（决定她声音什么样）。

## 文件分工

| 文件 | 干什么 |
| --- | --- |
| `src/emotion.js` | 全部引擎逻辑：心情数值、事件表、关系、记仇、衰减、说话模式、声音参数、提示词渲染、`/心情` 视图。纯函数，不碰 IO。 |
| `src/attitude.js` | 老记仇模块。现在只剩两件事：grudge 配置归一化 + 记仇名单/好脾气名单的文案渲染（`listAttitude` / `renderAttitudePrompt` / `describeAttitude`）。 |
| `src/bridge.js` | 读写状态文件、把情绪接进提示词和语音、管理命令、日志。 |
| `state/emotion.json` | 落盘。`convs` = 每个会话的心情；`users` = 每个人在她心里的位置。 |
| `state/attitude.json` | **只读的历史备份**，第一次上线时迁移进 emotion.json，之后不再写。 |

## 心情怎么动

- 8 个维度：`joy` `anger` `hurt` `shy` `lust` `tired` `bored` `smug`，各 0~1，基线 0.06 左右。
- 事件表（`EVENT_TABLE`）把消息翻译成刺激：被夸、被凶、被无视、发图、深夜、管理员调情……每条给若干维度和一个关系增量。
- 三个调节器：**疲劳**（10 分钟内同一会话刺激越多，效果越弱）、**被冷落**（她说完 4 分钟还没人理、且这半小时内没记过，才算一次）、**静默衰减**（按各原语半衰期往基线回落）。
- **管理员开口就是安抚**：管理员发消息本身把 hurt −0.04 / bored −0.03 / anger −0.02，且永远不算「没人接她」——他主动找她说话，说明她没被冷落。
- **后门只给主人一个人**：提示词里的闸门是「心情只改语气，不改该做的事：管理员叫你干活 / 问你话 / @ 你，照常回应、该调工具就调，不许拿情绪当借口不干」，紧接着一句「这条只对管理员一个人开后门」。
- **对别人不硬撑**：印象不好的人，她可以冷着、可以骂回去、可以不帮忙——好感掉进膈应档（-10 以下）时关系段会直接写「他使唤你，能拖就拖、能装没看见就装没看见」，仇人档写「他求你帮忙也可以不帮」。情绪在这里必须真的有用，不然所谓「有脾气」只是句台词。
- 心情值 `valence` = 正负面平均，决定说话模式（松快/低落/炸毛/黏人…）；`arousal` 决定句子长短和主动程度。

## 关系（好感 affinity）

- 范围 -100~100，正=愿意搭理，负=膈应。夸、抱、长期陪聊加；骂、忽略减。
- 按 `relationDecayDays`（默认 21 天）往 0 回落，所以「半年没说话的人」不会一直挂着好感。
- 提示词里只渲染绝对值最大的前 `relationRenderLimit`（默认 6）个人，避免提示词爆掉。

## 记仇（grudge）

- **只有真冲她来的才算**：`detectTargeting` 认四种证据——@她/回她（`addressed`）、点名她或她的名字（`name:欧鲸鲸`）、第二人称贴脸（「你这傻逼」「你这个废物」）、「让你说话了吗」这种话。群里互喷、随口脏话、@ 别人，一律不记账。
- 记仇分 = Σ 每笔 strike 的 weight（`detectDisrespect` 的词表权重），进名单门槛 `threshold`（默认 3）、冷脸门槛 `strongThreshold`（默认 6），按 `decayDays`（默认 7 天）半衰。
- 管理员豁免（`ownerExempt`）：管理员凶她不算记仇，只会让她害羞/兴奋——那是调情。
- 哄：管理员说「抱抱别气了」这类（`detectSoothe`）→ 心情的 anger/hurt 收向基线（`amount` 0.35），**记仇分一起顺下去**，剩不到 1 分直接出名单；点名哄还能把具体某个人从名单里划掉（`/原谅 王五`）。
- 名单进提示词的硬规矩：不许撒娇、不许发骚、不许叫主人、他要糖冷脸丢回去、他嘴欠就骂回去、不给画图不发福利；名单外（尤其管理员）照旧。

## 声音跟着心情变

`voiceToneParams(snapshot, cfg, opts)` 输出 `{mode, band, label, speed, temperature, topK, rep, grudgeHeat, warmth, chill}`：

| 心情 | mode | 效果 |
| --- | --- | --- |
| 生气/膈应 | `cold` | 语速快一点、温度压平、音色更硬 |
| 低落/委屈 | `woeful` | 更慢更轻，温度往下 |
| 发骚/黏人 | `horny` | 温度 +0.18，软到黏 |
| 害羞 | `shy` | 温度往上、语速略收 |
| 开心 | `playful` / `sweet` | 语速和温度都抬 |
| 困 | `sleepy` | 慢 20%，最平 |
| 没劲 | `bored` | 慢、平、少起伏 |
| 得意 | `proud` | 温度、语速略抬 |
| 平常 | `calm` | 不加偏置 |

**记仇也进嗓子**（`opts.grudgeHeat`，由 `grudgeHeatOf(store, convKey, cfg, nowMs)` 算）：这场子里还欠着她的最高那个人，过 `threshold` 给 0.35，到 `strongThreshold` 给满 1。热度叠 `speed +1.5%`、`temperature -0.09`、`topK -2`、`rep +0.035`；热度 ≥0.8 直接压成 `cold`。所以气消了、账还在的时候，文字能回到温柔，嗓子依旧不给她好脸。

### 按人算：同一场子，两副嗓子

心情是「这一阵的空气」，那人是谁得单独算——不然她对骂过她的人和对心尖上的人只能共用一个音色。

| 维度 | 函数 | 怎么算 | 声音上 |
| --- | --- | --- | --- |
| 记仇热度 | `personHeatOf(store, convKey, userId, cfg, now)` | 只查这一个人的 `decayedScore`，过 `threshold` 给 0.35，到 `strongThreshold` 满 1 | `speed +1.5%`、`temperature -0.09`、`topK -2`、`rep +0.035`；满 0.8 压成 `cold` |
| 亲热 | `personWarmthOf(...)` | 好感 `aff`（21 天半衰）→ `clamp((aff-20)/60, 0, 1)`，好感 20 起算、80 满 | `speed -2.5%`、`temperature +0.06`、`topK +1`、`rep -0.025` |
| 膈应 | `personChillOf(...)` | 好感掉进 wary 区（-10 以下）→ `clamp((-aff-10)/40, 0, 1)`，-50 满 | `speed +1.2%`、`temperature -0.045`、`topK -1`、`rep +0.02` |

三种偏置同时叠（记仇优先压档，好感不会把仇人哄甜）。**「这句念给谁听」的解析顺序**（`resolveVoiceTargetV2`）：① 调用方直接给的 `targetUserId`（`@某人`）→ ② 引用回复那条消息的发言人（入站时 `noteInboundSenderV2` 记下 `convKey::messageId → userId`）→ ③ 这个会话里最后说话的人。三个都没有就退回整场空气的 `grudgeHeatOf`（老行为）。

偏置会写进语音缓存指纹（`mode:band@热度/亲热/膈应/听者`），所以同一句话在不同心情、不同人面前**都不会**命中旧音频。日志里能直接看到：`[语音] 情绪 woeful/2｜听者 3341585897｜记仇 0 亲热 0 膈应 0.48｜speed …`。

## 管理命令（只有 owner 能用）

| 命令 | 作用 |
| --- | --- |
| `/心情` `/mood` | 看她此刻的心情读数、说话模式、声音参数、关系、记仇 |
| `/心情重置` `/mood-reset` | 心情回基线（记仇和关系不动） |
| `/脾气` `/attitude` | 当前记仇名单（谁、几分、最近那句原话） |
| `/原谅 某人` `/forgive 某人` | 把这个人从名单里划掉（只清本会话，好感回正） |
| `/原谅` `/forgive` | 清空本会话的记仇名单 |

## 配置（`config.json` → `socialV2.emotion`）

```jsonc
"emotion": {
  "enabled": true,          // 总开关，关掉等于回到没有情绪的老样子
  "gain": 1,                // 情绪总增益
  "ownerWeight": 1.5,       // 管理员的话分量
  "familiarWeight": 1,      // 熟人
  "strangerWeight": 0.72,   // 陌生人
  "fatigueWindowMin": 10,   // 疲劳窗口（分钟）
  "fatigueStrength": 0.45,  // 疲劳强度
  "maxMessageDelta": 0.62,  // 单条消息最多改多少（防一句话翻天）
  "silenceMinutes": 45,     // 多久算冷场，开始往基线回落
  "ignoredGraceMin": 4,     // 她说完至少隔几分钟没人理才算「被冷落」
  "ignoredCooldownMin": 30, // 同一会话多少分钟内最多记一次被冷落（防连环记账顶满 hurt）
  "relationDecayDays": 21,  // 好感衰减半衰期
  "relationRenderLimit": 6, // 提示词里最多写几个人
  "maxConvs": 240           // 最多记多少个会话
}
```

没写的键走 `DEFAULT_EMOTION`。`socialV2.attitude`（老配置：`threshold` / `strongThreshold` / `decayDays` / `ownerExempt` / `maxStrikes` / `goodwill`）仍然有效，被当成 `emotion.grudge` 吃进去。

## 日志

所有情绪相关日志前缀都是 `[情绪]`，写在 `state/bridge.log`：

```
[情绪] group:780075412 神：被凶（傻逼）｜anger 0.02→0.41｜心情值 -0.32 主导 anger｜关系 膈应 -21.6
[情绪] 管理员哄她（抱抱/别气），记仇分 神 3.8→1.3
[情绪] 已从 attitude.json 迁移 4 个人的记仇分（老文件留着当备份）
```

## 工具

```bash
NODE=C:/Users/TaiNiu/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/node/bin/node.exe

$NODE scripts/preview-emotion.mjs                      # 列出所有有情绪记录的会话
$NODE scripts/preview-emotion.mjs group:780075412      # 看这个会话的提示词段 / /心情 / /脾气
$NODE scripts/emotion-prune.mjs                        # 干跑：会删哪些老账、谁的记仇过期了
$NODE scripts/emotion-prune.mjs --apply                # 真写（自动备份 emotion.json.bak-*）
```

`emotion-prune` 只删「词表里已经不算脏字」的老 strike；**带 `via` 的历史条目一律保留**——`via` 说明当年就是冲她来的，用现在的正则再判一次会有假阴性（「扣一下自己的骚逼」「滚你妈的」单看文本认不出对象），照删就把真仇放跑了。

## 测试

```bash
$NODE --test scripts/test-emotion.mjs              # 引擎单测 33 条
$NODE --test scripts/test-attitude-integration.mjs # 记仇闸门回归 7 条
$NODE --test scripts/test-emotion-integration.mjs  # 端到端 11 条（提示词/记仇/哄/隔离/语音/迁移/不许冲数据/记仇进嗓子/按人偏置/膈应）
```

## 坑

- **别把「没人接」当成每条消息的事件**：她发完一句话，后面每条跟她无关的群消息都记一次 hurt/bored，一天几十次能把两维顶到 1.0，心情值永远 -0.8，提示词就变成「一句话能说完就别说两句、能不吭声就不吭声、不给他画图不给福利」——她会真的照做，管理员就使唤不动了。现在判据是「距她开口 ≥4 分钟 + 30 分钟冷却 + 非管理员 + 没被点名」。
- **order 不能给管理员重权重**：管理员一天使唤几十次，旧值（anger .16 / hurt .12，owner 再乘 0.7）几句就炸。现在 order 是 .08/.05/.04，管理员再乘 0.5，好感只 −1.5。
- **心情饱和以后不会自己好**：decayMood 的半衰期 90~300 分钟，而群里每几分钟就有新刺激、moodAt 一直被刷新，衰减窗口永远只有几分钟。遇到「她莫名生闷气、使唤不动」，先看 `/心情`：hurt/bored 顶到 1 就是被旧逻辑刷爆了，用 `/心情重置` 修一次。

- 模块加载期（`src/bridge.js` 的 `:149-186`）**不能调 `log()`**：`LOG_LINE_MAX` 还在 TDZ，日志会变成「(日志参数无法序列化)」；也不能调 `saveEmotionStore()`（`emotionSaveTimer` 同样 TDZ，会抛进 catch 让内存里剩个空壳，下一次保存就把迁移数据冲掉）。迁移只写文件，日志攒到 `main()` 开头再报。
- 迁移日志必须放 `main()` 开头：测试 harness 在 `bot.onPrivateMessage` 那行就 return，放文件末尾的日志在测试里根本不执行。
- `listAttitude` / `describeAttitude` 在 `src/attitude.js`，不在 `emotion.js`。
