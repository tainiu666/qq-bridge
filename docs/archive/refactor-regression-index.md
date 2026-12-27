# QQ Bridge 原始缺陷回归索引

2026-12-16 按 12 月 13 日归档清单逐项复核。40 项中，37 项现行行为通过离线回归，3 项随作息功能移除。复测命令为 `npm run test:refactor-regressions`。测试使用临时目录、合成素材与模拟网关，线上交付另行验证。

编号以原始场景为准。R18 指空语音标记，发送队列审计中同号的用例单独统计。R24 和 R30 还通过了 9 组语音配置下的 MCP 注册与调用检查。

原始清单 SHA-256 为 `3f9313837338040c7a95dec0f597d044180e7ca5df65f109f567ef14d951e388`。

## 高优先级

| ID | 模块 | 原始缺陷 | 复核依据 | 结果 |
|---|---|---|---|---|
| R01 | 工作区重置 | Windows 正斜杠和大小写路径被漏掉 | [functional-recovery](../../scripts/test-functional-recovery.mjs#L222) | 离线通过 |
| R02 | 工作区重置 | `..` 路径可能将工作区外会话纳入清理 | [functional-recovery](../../scripts/test-functional-recovery.mjs#L223) | 离线通过 |
| R03 | 工作区重置 | DSH 会话缺少 cwd 时抛异常 | [functional-recovery](../../scripts/test-functional-recovery.mjs#L229) | 离线通过 |
| R04 | 视频指令 | 英文逗号分隔的两个 B 站链接被合并 | [video-auto](../../scripts/test-video-auto.mjs#L115) | 离线通过 |
| R05 | 视频指令 | 前置格式指令与后置 GIF 指令不能分别作用于对应链接 | [video-auto](../../scripts/test-video-auto.mjs#L127) | 离线通过 |
| R06 | 视频指令 | 前置格式指令与后置裁剪指令不能分别作用于对应链接 | [video-auto](../../scripts/test-video-auto.mjs#L127) | 离线通过 |
| R07 | 图集账本 | 图集记录淘汰后，旧说明可能再次发送已送达或未确认图片 | [qq-media-send](../../scripts/test-qq-media-send.mjs#L255)、[重载](../../scripts/test-qq-media-send.mjs#L267) | 离线通过 |
| R08 | 群聊上下文 | 一名群员对另一人说“别发了”会拦截机器人给原提问者的回复 | [group-context](../../scripts/test-group-context.mjs#L203) | 离线通过 |
| R09 | B 站分 P | 元数据 ID 缺失分 P 后缀且网页参数冲突时仍继续下载 | [ytdlp-download-audio](../../scripts/test-ytdlp-download-audio.mjs#L94) | 离线通过 |
| R10 | 群聊唤醒 | 真实 @ 自己后加称呼和明确拒绝时不唤醒 | [group-context](../../scripts/test-group-context.mjs#L92) | 离线通过 |
| R11 | 收件人继承 | 连续短补句重置计时，超过原始 30 秒仍继承他人收件人 | [group-context](../../scripts/test-group-context.mjs#L100) | 离线通过 |
| R12 | 语音恢复 | 未知任务状态被恢复并发送 | [voice-chain](../../scripts/test-voice-chain.mjs#L326) | 离线通过 |
| R13 | 裁剪指令 | “别发完整版”会让明确裁剪指令失效，整条视频被发送 | [video-auto](../../scripts/test-video-auto.mjs#L46) | 离线通过 |
| R14 | X 视频位次 | 仅有 variants 且缺主 URL 时，第二位可能返回第一位 | [video-link-chain](../../scripts/test-video-link-chain.mjs#L118) | 离线通过 |
| R15 | X 备用下载 | yt-dlp 元数据位次与请求冲突仍继续下载 | [ytdlp-download-audio](../../scripts/test-ytdlp-download-audio.mjs#L65) | 离线通过 |
| R16 | X 原生 GIF | 图集更换下载来源后丢失 GIF 标记并发送 MP4 | [tool-surface](../../scripts/test-tool-surface.mjs#L419) | 离线通过 |
| R17 | 语音/唱歌/表情 | 无正文的混合标记只处理其中一种媒体 | [functional-audit](../../scripts/test-functional-audit.mjs#L254) | 离线通过 |
| R18 | 空语音标记 | 空标记或只有语种参数仍提交空消息数组 | [functional-audit](../../scripts/test-functional-audit.mjs#L263) | 离线通过 |
| R19 | 作息补看 | 全时段活跃时仍安排定时补看 | [移除记录](functional-audit-2026-12-12.md#L43) | 功能已移除 |
| R20 | 作息时区 | 纽约春季跳时把 1 秒开窗间隔算成约 1 小时 | [移除记录](functional-audit-2026-12-12.md#L43) | 功能已移除 |
| R21 | 作息时区 | 纽约秋季回拨少计算约 1 小时等待时间 | [移除记录](functional-audit-2026-12-12.md#L43) | 功能已移除 |
| R22 | GIF 指令 | “别发视频只发 GIF”被识别成否定 GIF 意图，结果发送 MP4 | [video-auto](../../scripts/test-video-auto.mjs#L37) | 离线通过 |
| R23 | GIF 超时 | 单档或后续档超时可能被误报为输入错误或体积超限 | [qq-media-send](../../scripts/test-qq-media-send.mjs#L142)、[后续档](../../scripts/test-qq-media-send.mjs#L157) | 离线通过 |
| R24 | 语音提示 | 默认语音工具关闭时，群聊提示仍推荐仅工具可用的语音/唱歌工具 | [functional-audit](../../scripts/test-functional-audit.mjs#L48)、[9 组 MCP](../../scripts/test-qq-delivery-receipts.mjs#L332) | 离线通过 |
| R25 | GIF 指令 | “别发视频，只发 GIF”逗号前的非 GIF 否定会抑制明确 GIF 意图 | [video-auto](../../scripts/test-video-auto.mjs#L37) | 离线通过 |

## 中优先级

| ID | 模块 | 原始缺陷 | 复核依据 | 结果 |
|---|---|---|---|---|
| R26 | GIF 降档 | 首档超限后，末档超时或无效产物会被误报为最小档超限或输入损坏 | [qq-media-send](../../scripts/test-qq-media-send.mjs#L157) | 离线通过 |
| R27 | GIF 超时预算 | 总预算小于单档预算时，单档执行仍可能超过总预算 | [qq-media-send](../../scripts/test-qq-media-send.mjs#L165) | 离线通过 |
| R28 | 语音提示 | 默认关闭语音工具时，唱歌提示仍残留工具名 | [functional-audit](../../scripts/test-functional-audit.mjs#L54) | 离线通过 |
| R29 | 工具开关提示 | 关闭等待或视频裁剪后，最终唤醒提示仍要求调用对应工具 | [functional-audit](../../scripts/test-functional-audit.mjs#L61) | 离线通过 |
| R30 | 语音工具开关 | voice.enabled 与 sendVoice 组合会让工具清单、注册和调用结果不一致 | [tool-surface](../../scripts/test-tool-surface.mjs#L71)、[9 组 MCP](../../scripts/test-qq-delivery-receipts.mjs#L332) | 离线通过 |
| R31 | 视频回执 | 重复请求中间片段回执丢失真实起点 | [video-auto](../../scripts/test-video-auto.mjs#L59) | 离线通过 |
| R32 | 视频回执 | 片尾不足请求时长时，重复请求回执返回原请求时长 | [video-auto](../../scripts/test-video-auto.mjs#L59) | 离线通过 |
| R33 | Token 账本 | 淘汰采样跨越投影基线时，累计可能重复计入 | [token-usage](../../scripts/test-token-usage.mjs#L212) | 离线通过 |
| R34 | Token 账本 | 无投影基线时，重放包含淘汰记录的快照会重复计入 | [token-usage](../../scripts/test-token-usage.mjs#L236) | 离线通过 |
| R35 | Token 账本 | 多轮重试快照重放会抬高走势图逐轮用量 | [token-usage](../../scripts/test-token-usage.mjs#L264) | 离线通过 |
| R36 | 梗词预查 | 标题结尾的“吗”被清洗，可能匹配到去掉末字的另一标题 | [group-context](../../scripts/test-group-context.mjs#L399) | 离线通过 |
| R37 | 梗词预查 | 标题中的逗号被误认为别名分隔符 | [group-context](../../scripts/test-group-context.mjs#L408) | 离线通过 |
| R38 | 梗词预查 | 别名逗号周围的空格未统一，重复别名被误判为唯一 | [group-context](../../scripts/test-group-context.mjs#L416) | 离线通过 |
| R39 | 梗词搜索 | `%` 被当作 LIKE 通配符，匹配无关词条 | [group-context](../../scripts/test-group-context.mjs#L426) | 离线通过 |
| R40 | 梗词搜索 | `_` 被当作 LIKE 通配符，匹配无关词条 | [group-context](../../scripts/test-group-context.mjs#L426) | 离线通过 |

