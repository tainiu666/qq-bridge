import { empathyHint } from './chat-empathy.js';
import { expressionHint } from './chat-expression.js';
import { chatThread } from './chat-threads.js';
import { pendingQuestions } from './chat-questions.js';
import { pickRelevantStickers, formatRelevantStickerHint } from './chat-relevance.js';

export function createGroupWakePrompt(deps) {
  const {
    usesCompactGroupWakeV2, wakeReasonSeq, cfg, scopeOwnerFor, readRoleState, GUEST_ROLE_NAME,
    groupReplyStyleV2, isDirectedWakeReason, roleSwitchNotice, slotKeyForScope, roleForWake,
    thisRoundWantsReviewV2, log, buildSlangStyleLineV2, selfIdentityTextV2, drawBriefForWake,
    officialLookHintV2, IMAGE_HOOK_LINE_V2, getSocialV2State, slotTokenOf, formatMemoryV2,
    formatParticipationV2, memeWikiCountLabel, stickerPromptHint, buildStickerStrategyHint,
    buildStickerContext, voiceCfg, v2ToolEnabled, thisRoundWantsVoiceV2, VOICE_HOOK_LINE_V2,
    preSleepObservationMs, replyTimingV2, describeAge, sanitizeUntrustedText, looksLikeUnfinished,
    formatInitialPromptV2, buildTimeSenseLine, formatEmotionV2, findV2MessageBySeq, memberAliasHintV2,
    biliIntroListText, clearBiliIntros, takePendingMediaHandoffs, unreadMessagesV2, memePrefetchText,
    process,
  } = deps;

  // 【群聊互动优先级】reserved2 群聊正常与兜底唤醒共用：明确 @自己 / 点名 / 引用自己并追问
  // 优先于其他闲聊；先处理未答问题再潜水，同时保留拒绝、他人对话、已答、不刷屏与工具禁用的边界。
  const GROUP_INTERACTION_PRIORITY_TEXT = '先看最新补充。有人明确@你、点名你或引用你的话继续追问，优先回答还没答的问题，再考虑潜水。对方明确拒绝、在跟别人聊或已得到回答时，不抢答、不重复。别刷屏，只用已启用的工具。';
  function groupPriorityLineFor(key) {
    return String(key).startsWith('group:')
      ? '【互动优先级·先答未答】' + GROUP_INTERACTION_PRIORITY_TEXT + '\n\n'
      : '';
  }

  function buildWakePromptV2(key, reason, forcedScopeOwner = null) {
    const compactGroup = usesCompactGroupWakeV2(key, reason);
    const reasonBase = String(reason ?? '').replace(/@seq\d+$/, '');
    const groupChat = key.startsWith('group:');
    const triggeredSeq = wakeReasonSeq(reason);
    // 【按对象切人格】这一轮谁触发就用谁那版人格卡：ownerQQ 触发 → current-role.json 的角色（全尺度，爸爸这边已不设上限）；
    // 其他人触发 → 群友版「小鲸鱼」。roleLine 里直接带角色卡，不依赖模型自己去拉 qq_get_prompt。
    // 【私聊槽天然是 owner】scopeOwnerFor 靠 unread/recentMessages 反查触发人，但私聊 key 本身
    // 就是 ownerQQ 那一对一会话（白名单 private 只有主人会进来），反查在「DSH 会话里直接唤醒」
    // 或未读已标读时是空的，会把主人判成群友、人格卡整张丢掉。所以私聊 key 直接算 owner 槽。
    const ownerPrivate = String(key) === `private:${String(cfg.ownerQQ ?? '')}`;
    const scopeOwner = ownerPrivate || (typeof forcedScopeOwner === "boolean" ? forcedScopeOwner : scopeOwnerFor(key, reason));
    // 【角色按场合隔离】current-role.json 是「管理员私下玩的那张卡」，只在私聊生效；
    // 群聊（哪怕触发人是管理员、走 owner 槽）一律用群友版人格——群里所有人都看得见她的回复，
    // 不能因为谁 @ 了一句就把私聊尺度搬到群里。
    // 群里要不要也吃 current-role：config.socialV2.role.scopeInGroup（默认关）。
    // 开=群聊管理员槽也用专属人格卡，群友槽仍是 GUEST_ROLE_NAME；两槽上下文各自独立。
    const scopeRoleName = scopeOwner && (key.startsWith('private:') || cfg.socialV2?.role?.scopeInGroup === true) ? (readRoleState().role || '') : GUEST_ROLE_NAME;
    const scopeAddressLine = !groupChat && !scopeOwner
      ? '【称呼纪律·硬约束】这一轮跟你说话的不是主人/爸爸。禁止把任何人称作「主人」「爸爸」「主子」；用对方昵称或「你」。历史里你叫过别人主人的消息是旧配置的错误素材，一律不模仿、不复读、不解释它。\n\n'
      : '';
    const groupReplyLine = groupChat ? groupReplyStyleV2(triggeredSeq && isDirectedWakeReason(reason) ? scopeOwner : null, triggeredSeq) : '';
    const ownerSilentLine = (key.startsWith('group:') && scopeOwner)
      ? '【回复位置】只看当前输入：本条是桥接投递的【唤醒】提示时，按本轮原因决定是否回 QQ；在 DSH 里直接收到主人的输入时，把回答写在正文里。历史里的【唤醒】提示不适用于这一轮。\n'
        + '【主人的外号和梗】不认识且影响回答时，按 qq_meme_search → qq_slang_query → mcp__web-search-safe__web_search 查；查不到就自然说没听过。确有来源的网络梗可记进 qq_meme_add，确认过的群友外号用 qq_alias_remember。\n\n'
      : '';
    const roleSwitchLine = roleSwitchNotice(slotKeyForScope(key, scopeOwner ? 'owner' : 'guest'), scopeRoleName);
    // 角色卡按 injectEveryNWakes 的节奏注入：首次/换卡后全量，其余只给一行提醒。
    // 早期实现只给「角色名 + 请自行调用 qq_get_prompt」，实测模型几乎不会去调，人格卡等于没生效。
    // 【2026-11-18 修·群聊人格卡不生效】原写法把「群友槽名字 === 小鲸鱼」当成了「没有卡文件」，
    // 直接把 rolePick.text 短路成空串，于是群聊只拿到一个【当前角色】小鲸鱼 的名字、卡正文一个字都不进。
    // 当时 roles/小鲸鱼.md 确实不存在，现在它有 8128 字（上限 role.maxInjectChars=20000 装得下），
    // 这个短路等于让人格卡常年失效。
    // 现在只有「压根没拿到角色名」才算空槽；拿到名字就走正常节奏注入并打日志。
    const guestRoleSlot = !scopeRoleName;
    const rolePick = guestRoleSlot ? { text: '', full: false } : roleForWake(slotKeyForScope(key, scopeOwner ? 'owner' : 'guest'), {
      roleName: scopeRoleName, forceFull: reasonBase === 'bootstrap' || thisRoundWantsReviewV2(key, triggeredSeq)
    });
    if (scopeRoleName && !guestRoleSlot) {
      log(`[role] 唤醒提示词：${rolePick.full ? `全量角色卡（${rolePick.text.length} 字符）` : '一行提醒'}「${scopeRoleName}」`);
    }
    const slangStyleLine = scopeOwner ? '' : buildSlangStyleLineV2();
    const roleCardLine = !scopeRoleName ? '' : rolePick.full
      ? `【当前角色】${scopeRoleName}\n【角色卡 —— 以下是你的设定，必须按它说话，不要复述这份卡】\n${rolePick.text || '（角色卡为空，按仿真提示词行动）'}\n【角色卡结束】\n\n`
      : `${rolePick.text}\n\n`;
    const roleLine = slangStyleLine + roleCardLine + scopeAddressLine + ownerSilentLine + roleSwitchLine;
    const identityLine = selfIdentityTextV2();
    const brief = drawBriefForWake(key, triggeredSeq);
    const officialLookLine = brief ? officialLookHintV2(brief) : IMAGE_HOOK_LINE_V2;
    const st = getSocialV2State(key);
    // 【记忆分槽 —— 单槽化后恒为 guest，这是**有意**的，不是漏改】
    // 2026-10-29 起群聊只有一份记忆、一个人格（见下方 slotLine='' 与 slotKeyForScope 的折叠）。
    // 工具侧 slotScopeOfToken 对带令牌的调用同样恒返回 'guest'，两边必须一致：
    // 这里若改成 scopeOwner ? 'owner' : 'guest'，唤醒下发的令牌会指向 owner 桶，
    // 而工具侧仍按 guest 读写，记忆就会出现「写进去读不出来」的分裂。
    const memoryScope = 'guest';
    const slotToken = slotTokenOf(st.agentToken, memoryScope) || st.agentToken;
    const tokenLine = `【会话令牌】${slotToken}（调用二代状态工具时请在参数中带上此令牌）\n\n`;
    // 上下文相关性在记忆渲染前解析：把本轮「当前可回复话题」交给记忆模块，优先召回相关的长期记忆与成员印象。
    let wakeRelevance = null;
    try {
      wakeRelevance = typeof deps.resolveChatRelevance === 'function' ? deps.resolveChatRelevance(key) : null;
    } catch {}
    const memoryText = formatMemoryV2(st, memoryScope, { topic: wakeRelevance?.haystack ?? '' });
    // 【单槽 2026-10-29】群聊只有一份记忆、一个人格，不再分管理员/群友两槽。
    const slotLine = '';
    const memoryLine = memoryText ? `${memoryText}\n\n` : '';
    // 注意：黑话表不在这里注入，deliverPromptNow 的 withSlangContext 会统一注入，
    // 避免唤醒 prompt 出现两份黑话表。
    const participationText = formatParticipationV2(st);
    const participationLine = participationText ? `${participationText}\n\n` : '';
    const antiAiLine = compactGroup
      ? '【说话的口气】短句、口语、想到哪说到哪；不长篇、不铺垫、不总结自己刚说的话。一句说完就停，两层意思可以分两条发。允许半句收尾、允许改口（「不对，其实……」「算了」）。被要求锐评、评价谁时只给判决和最狠那一刀：不列条、不铺垫、不写「客观来说」。\n' + '【群聊】核对引用和原话。不懂且影响回答的梗先查 qq_meme_search，再 qq_slang_query，最后联网，符合语境才用。\n\n'
      : scopeOwner
      ? '【和主人接话】先按角色卡里的专属设定，再看他这句的语气和场景。接他原话里的细节，正事直接说，有兴致就自然玩笑或表达亲近。像刚张嘴那样说：短句、口语，不铺垫、不总结自己刚说的话；一句能说完就说一句，两层意思分两条发也行，允许半句收尾和改口。他让你锐评、评价谁时只给判决和最狠那一刀：不列条、不铺垫、不写「客观来说」「综合来看」。\n\n'
      : '【说话的口气】你不是客服，不用有求必应，没什么可接时可以只读不回。像刚张嘴那样说：短句、口语、想到哪说到哪；不铺垫、不解释自己为什么这么说、不总结自己刚说过的话。一句能说完就说一句；两层意思可以分两条发，最后一条只有三个字也行。允许半句收尾、允许改口（「不对，其实……」「算了」）、允许只丢一个表情。别用「一绝/真管用/保证/绝对/强烈推荐」，也别「首先…其次…」「总的来说」「值得注意的是」「其实我想说的是」。被要求锐评、评价谁时只给判决和最狠那一刀：不列条、不解释、不留台阶。\n\n'
      // 【快节奏读法】2026-11-01：群里你一句我一句的时候最容易看错人也回错话（把 A 的话当 B 说的、
      // 回一条已经被别人接过的旧话题、@ 错人）。这几条是纯行为约束，不改任何数据通路。
      + '【群里节奏快时怎么读】① 同一个人的连发当成一句话看，别逐条回；\n'
      + '② 先看最后 3 条的说话人再决定回谁，别人已经接过的话别再重复接一遍；\n'
      + '③ 你被点到名、被引用、或有人在问你时，优先回那一条；\n'
      + '④ 要回某个具体的人，就带上他的称呼或在引用里回，别让人猜你在跟谁说话；\n'
      + '⑤ 拿不准现在聊到哪了，先 qq_get_recent_messages 看一眼最新几条（有 seq 有说话人），别凭记忆接话。\n'
      // 【引用必对得上】2026-11-01：群里引用一多，最容易出的错是「引用的是 A 那条，正文却在回 B」。
      // 硬约束：引用目标必须是你要回的那一条，正文里要带上对方原话的片段，让人一眼看出你在接哪句；
      // 引错了比不引更糟——不确定就点名，不引用。
      + '【引用必对得上·硬约束】要引用回复时：① 引用的必须是**你真正在回的那一条**，不是刚从上下文里看到的随便一条；\n'
      + '② 正文里带上对方原话的片段（至少 4 个字，照抄别改写），让人一眼看出你接的是哪句；\n'
      + '③ 引用的人和你正文里称呼/回的对象必须是同一个人——引错了比不引用更糟；\n'
      + '④ 不确定是哪条、或者对方刚发了一串消息，就别引用，直接叫名字。\n'
      // 【看不懂就先查梗库】2026-11-01：群友甩「马头」「48bin」这种外号，她没查库就回
      // 「你直接说名字，别拿外号考我」——顶嘴的观感大半来自这一步跳过了。词库里有「马头」。
      // 【顺序统一·2026-11-14，2026-12-07 换成真名】提示词里教的名字必须等于 schema 里的注册名：
      // 原来的 search_meme_wiki 是第三方插件 dsh-memewiki 的裸名，插件没装 ⇒ 每次查梗都撞 unknown tool；
      // advanced_search 所属的内置搜索插件在 QQ 预设里 2026-11-26 就删了，同样是幽灵。
      // 现在阶梯：① qq_meme_search（本地词库，桥接自己注册）
      // → ② qq_slang_query（群内已确认黑话，带出处）→ ③ mcp__web-search-safe__web_search（真没收录才上网）。
      + '【看不懂就先查梗库·硬约束（按这个顺序，别跳步）】群里出现你不认识的词——外号、缩写、黑话、人名简称、数字梗、'
      + '带引号或书名号的 2~4 字新词——**先查再开口**，顺序固定：' + String.fromCharCode(10) + String.fromCharCode(10)
      + '① qq_meme_search（梗百科，' + memeWikiCountLabel() + '，先查这个）' + String.fromCharCode(10)
      + '② ① 没有或意思对不上，再 qq_slang_query（群内已确认黑话，带这个词的出处）' + String.fromCharCode(10)
      + '③ 两个都没有，才 mcp__web-search-safe__web_search 上网查一次' + String.fromCharCode(10) + String.fromCharCode(10)
      + '查到的只是候选意思，和当前话题吻合才用，不要把普通短句硬接成梗；'
      + '三级都查不到，才软一句「这个我真没听过，你说的是啥」，'
      + '不许用「你直接说名字」「别拿外号考我」这种反问顶回去。\n\n';
    // 出站正文别写本机路径：SENSITIVE_RE（src/sensitive.js）会把盘符绝对路径、UNC 网络路径、
    // /home /Users /etc 这类 Linux 路径、以及 token/密码之类的赋值形态判成敏感信息，
    // 一旦命中，整条回复会在审计处被整段丢弃（群友收不到，只收到拦截提示）。
    // 这里做行为层规避：唤醒 prompt 直接要求只报文件名，不报绝对路径。
    const pathLine = '【输出规范·别写本机路径】只说文件名或相对路径（如 refs/fish_official.png）。正文里出现盘符开头的绝对路径、UNC 网络路径、/home /Users /etc 开头的路径，或 token、密码、密钥的赋值形式，【这是硬拦截，不是提醒】桥接的敏感信息审计一票否决：正文只要命中任一形态，整条回复会被整段丢弃，群友一个字都看不到，还会收到一条“疑似包含敏感信息”的拦截提示。【替代写法】要说位置就说到目录层级为止，或者只说“图已经发出来了”；确实需要完整路径时，把它写进本地文件，或用 qq_report_feedback 交给管理端，不要塞进群消息。\n\n';
    // 【审批/权限报错不外泄 2026-11-09】桥接已把审批锁在会话内（默认自动拒绝、不发 QQ），
    // 这里堵最后一段：模型自己把「审批被拒 / 无权限 / 工具被拦」复述到群里，同样算泄漏。
    const approvalLine = '【审批与权限报错只在内部消化】工具被审批或权限拦下时就默默换条路；别提「审批」「请求批准」「权限不足」「等管理员点通过」，不复述报错原文，不道歉。实在不行一句「这个我做不了」带过。\n\n';
    const wakeTarget=triggeredSeq ? findV2MessageBySeq(st,triggeredSeq) : null;
    const stickerCfg = deps.mediaBlocked?.(key,'sticker',wakeTarget) ? {enabled:false} : cfg.socialV2?.sticker ?? {};
    // 收藏表情（QQ 自带）+ 大肥鱼表情包（nekowhale）：前者靠 qq_send_sticker 发，
    // 后者靠正文里的 [sticker:名字]，两条路都写进提示词，模型才知道两种都能用。
    // 上下文相关性（已在记忆渲染前解析一次）：用本轮当前可回复消息 + 梗百科预查命中挑本会话可见的表情；
    // 没命中时完全走旧逻辑，保证无命中/开关关闭时提示词逐字不变。
    let relevantStickerIds = [];
    if (wakeRelevance && stickerCfg.enabled !== false && stickerCfg.includeInPrompt !== false) {
      try {
        relevantStickerIds = pickRelevantStickers(deps.stickerEntries, wakeRelevance, {
          max: stickerCfg.promptMaxStickers ?? 8, currentKey: key,
        }).ids;
      } catch { relevantStickerIds = []; }
    }
    const relevantStickerHint = compactGroup && relevantStickerIds.length
      ? formatRelevantStickerHint(deps.stickerEntries, relevantStickerIds, { currentKey: key })
      : '';
    const preferredStickerContext = !compactGroup && relevantStickerIds.length
      ? buildStickerContext(deps.stickerEntries, stickerCfg.promptMaxStickers ?? 8, key, relevantStickerIds)
      : '';
    const stickerLine = compactGroup && stickerCfg.enabled !== false
      ? `${relevantStickerHint ? relevantStickerHint + '\n' : ''}${stickerPromptHint()}\n\n`    // 2026-12-05 修复：群聊原来只给一句空话、不给可用清单，模型从不写标记 → 群里零表情
      : stickerCfg.enabled !== false && stickerCfg.includeInPrompt !== false
      ? `${buildStickerStrategyHint()}\n${preferredStickerContext || buildStickerContext(deps.stickerEntries, stickerCfg.promptMaxStickers ?? 8, key)}\n${stickerPromptHint()}\n\n`
      : stickerCfg.enabled !== false
        ? `${stickerPromptHint()}\n\n`
        : '';
    // 语音：她本来就能发语音（qq_send_voice + 本机 TTS），但工具描述不会主动告诉她
    // 「什么时候该开口」，所以唤醒提示里点名触发条件，否则她永远只会打字。
    const voiceEnabled = voiceCfg().enabled;
    // 语音工具组默认关（sendVoice=false 时 11 个工具根本不注册）；关闭时只能走标记法，
    // 提示词不能再去教她调 qq_voice_switch / qq_sing_song —— 那是撞空气。
    const agentVoiceTools = voiceEnabled && v2ToolEnabled('sendVoice');
    const waitMessagesEnabled = v2ToolEnabled('waitMessages');
    const voiceLine = deps.mediaBlocked?.(key,'voice',wakeTarget) ? '' : voiceEnabled && !thisRoundWantsVoiceV2(key, triggeredSeq) ? VOICE_HOOK_LINE_V2 : voiceEnabled && compactGroup && agentVoiceTools
      ? '【语音】需要语音时用 [voice:要说的话] 或 qq_send_voice，写成简短口语。换音色用 qq_voice_profiles / qq_voice_switch，唱歌用 qq_sing_song；耗时任务先接一句。\n\n'
      : voiceEnabled && !agentVoiceTools
      ? '【语音·标记法】（语音工具当前没开，用标记就行）想开口直接写 [voice:要说的话]，一条消息最多两条；指定音色档写 [voice:sweet:...]（daily/sweet/spicy/explain/coax/sad/angry/sleepy/excited/whisper），日语写 [voice:ja:...] 会自动选日语音色。想唱歌写 [sing:歌名或链接]，桥接后台唱完切成每条不超过 60 秒的语音条依次发，桥接自动报歌名和原唱，不另发在录提示。他说「发语音/说句话/叫一声/用声音说/让我听听」就真的发一条，别只回文字；撒娇、道晚安、哄人也主动发一条。语音要像刚张嘴：一句话 8~40 字、全口语、至少一个语气词（啊/嘛/啦/呀/哦/诶/哼/呜/欸），句尾别堆整齐句号，允许「…」「～」拖音；不念 emoji/颜文字/数字/英文缩写，不念书面长句。频率克制：普通闲聊十句最多一条。TTS 冷启动要十几秒，语音会晚一点到，别催也别当没发出去。\n\n'
      : voiceEnabled
      ? '【语音】你不是只能打字，你有两条路开口：① 正文里直接写 [voice:要说的话]（或 [语音:要说的话]），桥接会用本机中文女声合成一条语音条发出去，方括号标记不会出现在气泡里，一条消息最多带两条语音；② 工具 qq_send_voice 的 text 参数也能现场合成（如果它在你工具面里）。他说「发语音/说句话/叫一声/用声音说/让我听听」就一定要真的发一条语音出来，别只回文字；撒娇、道晚安、哄人也可以主动发一条。语音要像刚张嘴说话：一句话 8~40 字、全用口语词、至少带一个语气词（啊/嘛/啦/呀/哦/诶/哼/呜/欸），句尾不要堆整齐的句号，允许「…」「～」表示拖音；情绪靠词带出来（撒娇就软、开心就快带笑音、生气就短促带「哼」），不要写括号旁白、不要念 emoji/颜文字/数字/英文缩写、不要念书面长句和列表，别把大段话念成播报。想换嗓子：qq_voice_profiles 看你现在有哪些嗓子，qq_voice_switch 换一个（几秒生效，不用重启桥接），qq_voice_learn 传链接或音频文件就能学一个新的；对方说「用谁谁的声音说话」「换个声音」「学一下这个人」就直接办，别说你只有一种声音。想唱歌：qq_sing_song 传歌名或链接或语音库里的文件名，它会换成你的嗓子清唱出来（默认只留人声、去掉伴奏、自动跳过前奏空白，从开口第一句开始），整首唱完会自动切成每条不超过 60 秒的语音条依次发出去，你不用再手动 qq_send_voice；对方说「唱一个/唱首歌/唱完整首/你唱」就直接调用它，传了链接就是整首，别只念歌词糊弄，别自己按 60 秒截断——不填 maxSeconds 就是整首。一首歌要跑几分钟，桥接自动报歌名和原唱，不另发在录提示。频率克制：普通闲聊十句里最多一条，不要连着刷。\n\n'
        + '【工具诊断】本地媒体工具报错或有人要求查服务时，用 qq_selfcheck，传当前会话 key 和 token，按返回的检查项说明结果。qq_read_page / qq_watch_video / comfy_draw / comfy_audit 返回错误或空结果时照实说明。只依据真实返回描述内容。'
      : '';
    const preSleepMs = preSleepObservationMs();
    const proactiveLine = groupChat ? '' : '【积极性】不要习惯性潜水：群里有你能接的话题就主动参与，偶尔插一句别人的话题也很正常；只有确实没话可说、对方已明确结束、或长时间没人说话时才潜水。\n\n';
    const replyTiming = replyTimingV2(key, st);
    const replyLine = groupChat && !isDirectedWakeReason(reason)
      ? `【看群】先读前后几句和同一人的补充。群友互聊可以不回，明确问你再答。${waitMessagesEnabled ? `话没说完可用 qq_wait_for_messages(purpose="reply", quietMs=${replyTiming.quietMs})。` : ''}\n\n`
      : compactGroup ? `【首回复节奏】这一轮先接当前话题。对方说完且能回答时，首步直接用 qq_send_message 发一句。${waitMessagesEnabled ? `只有明显没说完才用 qq_wait_for_messages(purpose="reply", quietMs=${replyTiming.quietMs})。` : ''}明确找你而且需要慢工具时，可以先让对方知道你在处理。长等待留在收尾。\n\n`
      : `【首回复节奏】先处理已有消息，完整的问题及时回答。${waitMessagesEnabled ? `需要确认对方是否继续补充时，用 qq_wait_for_messages(purpose="reply", quietMs=${replyTiming.quietMs})；从最后来信计时，合批和读提示词的耗时也算，目前还差约 ${Math.ceil(replyTiming.remainingQuietMs / 1000)} 秒静默。已安静够久可直接回，工具也会立即返回并补上思考期间的新消息。群里即使一直有人聊，也先看这次工具带回的消息，被直接问到且问题完整就接话。只有确实要等下文时才用 purpose="messages"，minNewMessages 用默认的 1。` : ''}\n\n`;
    const preSleepLine = waitMessagesEnabled ? `【收尾·先等一轮】想睡就先自己等一轮：调 qq_wait_for_messages(purpose="messages", timeoutMs=${preSleepMs})，等到新消息先判断是否需要回复；等满 ${Math.round(preSleepMs / 1000)} 秒都没人说话，再 qq_set_wake_config 收尾。没等够会被挡回来（needWait=true），挡回来就再等一轮——桥接不会替你等、不会替你收尾，也没有兜底通道。\n\n` : '';
    const lastMsg = [...(Array.isArray(st.recentMessages) ? st.recentMessages : [])].reverse().find((m) => m && !m.isSelf);
    const lastAiMin = st.lastAiReplyAt ? Math.max(0, Math.round((Date.now() - Number(st.lastAiReplyAt)) / 60000)) : null;
    const statusBits = [`未读 ${(st.unread || []).length} 条`];
    if (lastMsg) {
      const lastAgo = describeAge(lastMsg.time, Date.now());
      statusBits.push(`最近一条来自 ${sanitizeUntrustedText(lastMsg.sender || '未知')}${lastAgo ? `（${lastAgo} 前）` : ''}：${sanitizeUntrustedText(String(lastMsg.text || lastMsg.plain || '')).slice(0, 30)}`);
    }
    if (lastMsg && looksLikeUnfinished(String(lastMsg.tail || lastMsg.plain || lastMsg.text || ''))) statusBits.push('对方可能没说完');
    if (lastAiMin != null) statusBits.push(`你上次发言 ${lastAiMin} 分钟前`);
    if (groupChat && triggeredSeq) {
      // 群聊共用一条公开时间线，只给出序号，不注入其他会话或私聊信息。
      const open = pendingQuestions(st.recentMessages)
        .filter(m => !st.replyTasks?.some(t => t.targetSeq === m.seq || t.updateSeq === m.seq))
        .map(m => m.seq).filter(n => Number.isSafeInteger(n) && n !== triggeredSeq);
      if (open.length) statusBits.push('另核对尚未答复的提问序号 ' + open.join('、') + '，逐人分清。已答、取消或回执不明不要再发');
      const thread = chatThread(st.recentMessages, triggeredSeq);
      if (thread.relatedSeqs.length > 1) statusBits.push('同一话题优先看序号 ' + thread.relatedSeqs.slice(-10).join('、') + '，不要混入别人的提问');
      if (thread.switched) statusBits.push('前后可能有话题切换，先核实问题归属，不串话');
    }
    const chatInput = { recent: st.recentMessages ?? [], message: wakeTarget ?? lastMsg, kind: groupChat ? 'group' : 'private', now: Date.now() };
    if (triggeredSeq && wakeTarget && !wakeTarget.recalled) {
      const style = expressionHint({ ...chatInput, now: wakeTarget.time ?? triggeredSeq });
      const empathy = empathyHint(chatInput);
      if (empathy) statusBits.push(empathy);
      if (style) statusBits.push(style);
    } else if (reasonBase === 'proactiveCheck') {
      statusBits.push('仅在有未完的具体话题、对方愿意继续时自然接上。无人回应、已结束或明确勿扰时保持安静');
    }
    const statusLine = `【此刻状态】${statusBits.join('；')}\n\n`;
    const wc = st.wakeConfig || {};
    const wcTr = wc.triggers || {};
    const wcMode = wc.mode === 'active' ? '活跃' : '潜水';
    const wcTime = wc.infinite ? '无限' : (wc.sleepUntil && Number.isFinite(Date.parse(wc.sleepUntil)) ? `有限至 ${new Date(wc.sleepUntil).toLocaleString()}` : '未设时间');
    const wcTriggers = [];
    if (wcTr.atMention) wcTriggers.push('@');
    if (wcTr.nameMention) wcTriggers.push('名字');
    if (Array.isArray(wcTr.keywords) && wcTr.keywords.length) wcTriggers.push('关键词');
    if (wcTr.question) wcTriggers.push('提问');
    if (wcTr.poke) wcTriggers.push('拍一拍');
    if (Array.isArray(wcTr.speakerIds) && wcTr.speakerIds.length) wcTriggers.push(`指定成员(${wcTr.speakerIds.length}:${wcTr.speakerIds.join(',')})`);
    if (wcTr.anyMessage) wcTriggers.push('任意消息');
    if (Number(wcTr.probability) > 0) wcTriggers.push(`概率${wcTr.probability}`);
    const wakeLine = `【当前唤醒】${wcMode}，${wcTime}${wcTriggers.length ? `；触发：${wcTriggers.join('/')}` : ''}\n\n`;
    // 操作者预写的「初始提示词」（圈子主题/群内氛围等）：**只在首次唤醒**注入。
    // 放在最前面几段（角色/令牌之后）而不是末尾，是为了让它在长 prompt 里足够显眼；
    // 后续唤醒不再带它 —— 那时它已经在这条 DSH 会话的上下文里了。
    // 唤醒原因可能带 @seqN 后缀（把「触发这一轮的是哪条消息」传给下游），
    // 所以本函数内一律用剥掉后缀的 reasonBase 做精确比较。
    const initialPromptText = reasonBase === 'bootstrap' ? formatInitialPromptV2(key) : '';
    const initialPromptLine = initialPromptText ? `${initialPromptText}\n\n` : '';
    // 时间感放在 base 的最末尾：紧接着就是【唤醒】原因与行动指令，位置最显眼。
    const timeSenseLine = buildTimeSenseLine(st);
    // 心情 + 关系 + 记仇：一个函数出三段（没内容时返回空串，不会往 prompt 里塞空行）。
    const triggeredMsg = triggeredSeq ? findV2MessageBySeq(st, triggeredSeq) : null;
    const emotionText = formatEmotionV2(cfg, key, { ownerReply: groupChat && scopeOwner,
      targetUserId: triggeredMsg?.userId, text:triggeredMsg?.plain,
      followUpUserId: groupChat && reasonBase === 'proactiveCheck'
        ? st.recentMessages?.findLast(m => !m.isSelf && !m.recalled)?.userId : null });
    const emotionLine = emotionText ? `${emotionText}\n\n` : '';
    // 表情包的「临门一脚」：策略段在 prompt 中偏前，长 prompt 里容易被后文冲淡（实测
    // 10-27 之后 [sticker:...] 一次都没再出现过）。这里在【唤醒】之前再压一句最短的行动钩子，
    // 位置最靠后＝最容易被照做；内容不重复策略段，只提醒「句尾补一个标记」这一步动作。
    const stickerNudge = stickerCfg.enabled !== false && stickerCfg.includeInPrompt !== false    // 2026-12-05：群聊也补这道「临门一脚」（原来 !compactGroup 把它排除，导致群里零表情）
      ? '【随手表情】话说完，语境对得上就顺手在句尾补一个 [sticker:情绪]（接梗、吐槽、无语、撒娇、晚安都算），一条消息最多一张；只有文字的回合没关系，但别整场一张都不发。\n\n'
      : '';
    // 【收尾钩·放在最靠后】长提示词里靠前的规则会被后文冲淡（stickerNudge 同理）。
    // 实测她连续几轮不调 set_wake_config/mark_read，只能被桥接追着催；把动作压到行动指令前，
    // 成本一行，命中率远高于「多提醒几次」。
    const wakeCloseNudge = waitMessagesEnabled
      ? '【收尾·两选一】用 qq_set_wake_config 设置下次唤醒，或用 qq_mark_read 确认已读。需要沉睡前观察时，按等待工具返回的建议：needWait=true 就按返回建议先观察（等）后再收尾；已满足（无需再等）就直接收尾。桥接不会代等，也不会替你收尾。\n\n'
      : '【收尾·两选一】查看完当前消息后，用 qq_set_wake_config 设置下次唤醒，或用 qq_mark_read 确认已读。\n\n';
    const toolNameLine = '【工具名·逐字复制】MCP 工具名前缀是 mcp__snowluma__（是 luma，不是 luna）；工具名逐字照抄，拼错会被白名单直接拒绝、白烧一轮。\n\n';
    const lookupHint = '';
    const playLine = voiceLine && !deps.mediaBlocked?.(key,'sing',wakeTarget)
      ? '明确点歌、放歌、听原曲时，正文只写一个 [play:歌名 歌手]，歌手可省，标题含空格也照写。不要附链接或本机路径。发原曲语音，系统自动分段。点歌和翻唱由系统统一报歌名和原唱，不重复报幕或说在录了。明确要你唱、翻唱才用 [sing:歌名] 或唱歌工具。询问能力、拒绝或引用不触发。\n'
      : '';
    const base = toolNameLine + roleLine + identityLine + officialLookLine + tokenLine + initialPromptLine + antiAiLine + pathLine + approvalLine + proactiveLine + stickerLine + voiceLine + playLine + replyLine + groupPriorityLineFor(key) + statusLine + emotionLine + wakeLine + slotLine + memoryLine + memberAliasHintV2(key) + participationLine + preSleepLine + stickerNudge + timeSenseLine + (compactGroup ? '' : lookupHint) + wakeCloseNudge + groupReplyLine;
    // 唤醒原因里的那条消息本身多旧：`atMention@seq194` 这种形态能反查到原消息。
    const triggeredAgo = triggeredMsg ? describeAge(triggeredMsg.time, Date.now()) : '';
    const triggeredLine = triggeredAgo ? `（触发这条是 ${triggeredAgo} 前发的${triggeredMsg?.sender ? `，来自「${triggeredMsg.sender}」` : ''}，不是刚刚）` : '';
    if (reasonBase === 'bootstrap') {
      const bootstrapAction = compactGroup
        ? '有待回应的消息就先按快照处理，需要补充配置时调 qq_get_prompt，收尾时确认唤醒设置。'
        : '请先调用 qq_get_prompt 查看角色、推荐值、可用工具和状态；有待回应的消息先按首回复节奏处理，最后才用 qq_set_wake_config 设置你希望如何被唤醒。';
      return `${base}【引导唤醒】你已接入 QQ 会话 ${key}。\n当前是二代仿真模式：你的文本输出不会自动发送到 QQ，所有发言必须通过工具完成。\n${bootstrapAction}`;
    }
    if (reasonBase === 'timeout') {
      return `${base}【唤醒】${key}\n原因：你设置的有限潜水时间已到；在你规定的时间内没有任何一项条件被触发，只是因为时间到了所以你被唤醒。\n你可以查看消息，或继续设置新的唤醒条件。`;
    }
    if (reasonBase === 'replyCheck') {
      return `${base}【回复检查】${key}\n原因：你刚刚发送过消息，现在回来检查是否有人回复。\n已有回复时先看消息，需要短静默就用 qq_wait_for_messages(purpose="reply") 判断对方是否说完；如果没人回你，不用硬补一句，但也不要立刻潜水——先调用 qq_wait_for_messages(timeoutMs=${preSleepMs}) 完成沉睡前观察：没人说话可收尾；有人说话则查看 newMessages，不需要你参与也可直接收尾（qq_mark_read 或 qq_set_wake_config）。`;
    }
    if (reasonBase === 'proactiveCheck') {
      return `${base}【主动机会】${key}\n原因：群里已经安静了一段时间，这是一次你可以主动冒泡的机会。\n优先主动开个话题、追问上次没聊完的事、分享一个刚想到的想法；如果一时想不到，可以用 mcp__web-search-safe__web_search 搜一下当前热点/时事/网络热梗，再结合记忆里的群友兴趣挑一个自然角度。只要内容自然，就大胆开口；如果实在没话想说，再安静收尾（qq_mark_read 或 qq_set_wake_config）。`;
    }
    if (reasonBase === 'poke') {
      return `${base}【唤醒】${key}\n原因：有人拍了一拍（可能拍了你，也可能拍了别人）。\n先看未读/最近消息里的 [拍一拍] 事件：如果是拍你，可以自然回应一句，也可以用 qq_send_poke 回一个拍一拍；如果是拍别人，觉得有趣也可以接梗。除了回应，偶尔也可以主动戳一下正在聊的人/熟人，像真人手贱/提醒/逗一下，但别频繁。不想接就安静收尾（qq_mark_read 或 qq_set_wake_config）。`;
    }
    if (reasonBase === 'catchup') {
      // 补看唤醒：她上一轮在忙（画图/看视频/查资料动辄 40~120 秒），期间的消息
      // 既没进那一轮的 prompt，也可能被收尾的 mark_read 一并标读。这一轮只做一件事：
      // 把那几条补看回来，别让她接着旧话题自说自话。
      const NL = String.fromCharCode(10);
      return `${base}【补看消息】${key}${NL}原因：你上一轮在忙（画图、看视频、查资料这类活），这期间又有人说话了，而那一轮里你没机会看到。${NL}先调 qq_get_unread_messages 看这几条；如果那里是空的（消息在你上一轮收尾时被标读了），就调 qq_get_recent_messages 看最近 10 条，正文都在里面。${NL}看完再判断要不要接：话题还在继续就自然接一句，已经聊过去了就别硬追；不用道歉、不用解释自己刚才在忙什么。处理完照常用 qq_mark_read 或 qq_set_wake_config 收尾。`;
    }
    if (reasonBase === 'voicelab') {
      // 语音练习轮：不是闲聊，让她真的把音频能力跑一遍并沉淀笔记，
      // 否则「会用语音」永远停留在工具描述层面，她实战里想不起来。
      const NL = String.fromCharCode(10);
      return base + '【语音练习】' + key + NL +
        '原因：爸爸让你专门练一次语音，这一轮不是闲聊，是练手艺。' + NL +
        '【按顺序做，别跳】' + NL +
        '1. 先 qq_list_voices 看一眼语音库里有哪些现成音频（文件名 + 描述）。它要是回 unknown tool，别试第二次，直接跳到第 2 步——你这套工具面里本来就可能没有语音工具，不怪你。' + NL +
        '2. 【主要靠这个】用正文标记法真发两条语音：就在你这轮要发出去的正文里直接写标记，比如' + NL +
        '   混着说话写：' + NL +
        '   [voice:嗯，我在呢]这么晚了还不睡呀，眼睛不要啦？' + NL +
        '   语音条会由桥接现场合成发出去，方括号那一段不会出现在文字气泡里，一条消息最多两个标记。' + NL +
        '   要两条：一条 5~10 字的超短句（「嗯，我在呢」「别熬夜啦」），一条 40~60 字带语气的长句（撒娇、拖长音、带标点停顿那种）。都要真的写进正文发出去，不是只在心里想。' + NL +
        '   只有 qq_send_voice 这个工具真的在你工具面里（调用不报 unknown tool）时，才可以用它的 text 参数发；否则一律用标记法。' + NL +
        '3. 看结果：桥接日志里出现「[voice] … 已发送标记语音」就是成了；要是这一轮你只发了文字没出语音条，说明标记写漏了，下一轮补上。这轮语音总数不超过三条。' + NL +
        '4. 练完用 qq_memory_append 记一条（category 写 activeTopic）：多长念出来最自然、哪些符号念着别扭（比如括号、波浪号、英文字母）、什么场景适合发语音什么场景只该打字。这条笔记以后每轮都会进你的提示词，等于你的经验。' + NL +
        '5. 最后给爸爸发一句话（文字就行）说你练完了、哪条听着更自然，不要复述笔记内容。' + NL;
    }
    if (compactGroup) return `${base}【唤醒】${key}\n原因：${reason}${triggeredLine}\n回复较早的消息或多人聊天容易混淆时，用 replyToMessageId 引用你要接的那句。`;
    return `${base}【唤醒】${key}\n原因：${reason}${triggeredLine}\n【行动前】先判断：群里在聊什么？热闹还是冷清？有没有人直接找你？对方说完了吗？你有没有真正想说的？\n如果群聊正热但没人叫你，可以插一句有趣的/相关的，插不上再看情况潜水；不要一上来就划走。\n【引用：只在必要时用】只有你这条消息指向的人或消息并非最新一条别人的消息，或者你连续的几句话中不同消息指代的是不同的消息或人时，才用 qq_reply 或 qq_send_message 的 replyToMessageId 指向具体那条；其他情况不要引用，别让对方猜。\n你可以调用工具查看未读消息、人设、状态，自行决定是否发言；决定潜水前必须按上面的【沉睡前强制等待】先等够观察窗口。`;
  }

  function buildWakeReminderPromptV2(key, forcedScopeOwner = null) {
    const roleState = readRoleState();
    const reminderScopeOwner = typeof forcedScopeOwner === 'boolean' ? forcedScopeOwner : scopeOwnerFor(key, getSocialV2State(key).lastWakeReason || '');
    // 提醒跟在唤醒后面跑在同一槽里：群聊一律群友人格，只有私聊才报 current-role 的全尺度角色，
    // 否则群聊收尾提醒又会把「肉便器」塞回去（2026-10-29 实测踩过）。
    const reminderRoleName = (key.startsWith('private:') || (cfg.socialV2?.role?.scopeInGroup === true && reminderScopeOwner)) ? (roleState.role || '') : GUEST_ROLE_NAME;
    const roleLine = reminderRoleName ? `【当前角色】${reminderRoleName}（完整角色卡请调用 qq_get_prompt 查看）\n\n` : '';
    const identityLine = selfIdentityTextV2();
    const st = getSocialV2State(key);
    // 提醒紧随唤醒之后、跑在同一个槽里，令牌必须是那一槽的，否则收尾记的记忆会记到另一边。
    const reminderSlotToken = slotTokenOf(st.agentToken, 'guest') || st.agentToken;
    const tokenLine = `【会话令牌】${reminderSlotToken}（调用二代状态工具时请在参数中带上此令牌）\n\n`;
    const preSleepMs = preSleepObservationMs();
    // 2026-11-10 优化：原先这段是「请调用…设置唤醒条件…防止永眠…注意先观察」的解释体，
    // 实测她连着 5 次读完照样不收尾（11:09/11:12/11:14 三连）。改成二选一的可照抄动作，
    // 并明说「做完立刻停」——降低决策成本，比再加提醒次数有效。
    const reminderKey = String(key).replace(/\.(guest|owner)$/, '');
    const reminderWaitEnabled = v2ToolEnabled('waitMessages');
    const reminderToolScope = reminderWaitEnabled
      ? '做完立刻停，别再聊天；除了等待工具按 needWait 建议要求的观察，别再调其它工具：'
      : '做完立刻停，别再聊天、别再调其它工具：';
    const reminderCloseHint = reminderWaitEnabled
      ? '需要观察时，按等待工具返回的建议：needWait=true 就按返回建议先观察（等）后再收尾；已满足（无需再等）就直接收尾。桥接不会代等、也不会替你收尾。'
      : '';
    return `${roleLine}${identityLine}${tokenLine}【提醒·上一轮没收尾】${reminderKey} 的回合已经结束，但你既没设置下一次唤醒，也没有标已读。这一轮只做一件事，二选一，${reminderToolScope}\n· 还要继续陪聊/继续潜水 → qq_set_wake_config(key="${reminderKey}", config={mode:"active", infinite:true, triggers:{atMention:true, nameMention:true, question:true}})\n· 这一轮到此为止 → qq_mark_read(key="${reminderKey}")\nthroughSeq 用你这轮处理到的 lastUnreadSeq，拿不准就省略，桥接按当前水位记。${reminderCloseHint}` + (biliIntroListText(key) ? '\n\n【你刚自动转发过内容】' + biliIntroListText(key) + '（自动发的，别否认；想聊就补两句解说）。' : '');
  }

  // 【提示词构建兜底】2026-11-01 教训：buildWakePromptV2 是几千行手拼字符串，
  // 模板里漏写/多写一个变量（那天是 voiceLine 结尾多了个 `+ NL`，作用域里没有 NL）
  // 就会在运行时抛 ReferenceError。而它是在 try 外面调用的，异常直接冒到
  // 「计划唤醒异常」那行日志里——群里看到的表现就是「她不回话，@ 也没反应」，
  // 因为群聊/私聊/概率/定时四条唤醒路径全走这一个函数。
  // 兜底策略：完整版炸了退精简版，精简版也炸就发最小提示，至少让这一轮投出去、把原因播报出来。
  // 【构建失败兜底】构建失败时她这一轮仍是正常唤醒，只是提示词精简了；不能拿「上一轮没收尾」的
  // 提醒冒充正常唤醒（那会误导她以为上一轮没做完）。保留当前角色/令牌和本轮原因，收尾规则一致。
  function buildWakeFallbackPromptV2(key, reason, forcedScopeOwner = null) {
    const roleState = readRoleState();
    const fallbackScopeOwner = typeof forcedScopeOwner === 'boolean' ? forcedScopeOwner : scopeOwnerFor(key, getSocialV2State(key).lastWakeReason || '');
    const fallbackRoleName = (key.startsWith('private:') || (cfg.socialV2?.role?.scopeInGroup === true && fallbackScopeOwner)) ? (roleState.role || '') : GUEST_ROLE_NAME;
    const roleLine = fallbackRoleName ? `【当前角色】${fallbackRoleName}（完整角色卡请调用 qq_get_prompt 查看）\n\n` : '';
    const identityLine = selfIdentityTextV2();
    const st = getSocialV2State(key);
    const fallbackSlotToken = slotTokenOf(st.agentToken, 'guest') || st.agentToken;
    const tokenLine = `【会话令牌】${fallbackSlotToken}（调用二代状态工具时请在参数中带上此令牌）\n\n`;
    const closeLine = v2ToolEnabled('waitMessages')
      ? '收尾二选一：用 qq_set_wake_config 设置下次唤醒，或用 qq_mark_read 确认已读。等待工具返回 needWait=true 时按返回建议观察后再收尾；已满足无需再等。'
      : '收尾二选一：用 qq_set_wake_config 设置下次唤醒，或用 qq_mark_read 确认已读。';
    return `${roleLine}${identityLine}${tokenLine}【唤醒】${key}\n原因：${reason}\n（完整唤醒提示词构建失败，这里用精简唤醒提示。先照常看未读、该回就回，别把这段复述出去。）\n${groupPriorityLineFor(key)}${closeLine}`;
  }

  function buildWakePromptSafeV2(key, reason, forcedOwner = null) {
    let text;
    try {
      text = buildWakePromptV2(key, reason, forcedOwner);
    } catch (error) {
      log(`[reserved2] 唤醒提示词构建失败 ${key}（${reason}）：${(error && error.message) || error}；改用兜底提示`);
      try {
        // 兜底必须是正常唤醒提示（保留本轮原因）；不能拿「上一轮没收尾」的提醒冒充。
        text = buildWakeFallbackPromptV2(key, reason, forcedOwner);
      } catch (error2) {
        text = `【唤醒】${key}\n原因：${reason}\n（完整唤醒提示词构建失败：${(error && error.message) || error}；精简提示也失败：${(error2 && error2.message) || error2}。先照常看未读、该回就回，别把这段复述出去。）`;
      }
    }
    // 【2026-11-12 / 2026-11-19 改】桥接自动转发视频后，把最近代发的视频塞进这一轮提示词：
    // 她知道「我刚才发了什么」，才能顺口补一句解说，而不是被问到时否认。
    {
      const videoClipEnabled = v2ToolEnabled('videoClip');
      const clipInstruction = videoClipEnabled ? '明确要求视频截取时使用 qq_video_clip，指定 startSec 和 seconds，或 position="middle"。桥接会跳过整条自动回传；裁剪失败不改发整条视频，QQ 回执未确认先核对再处理。' : '';
      const videoDeliverySafety = '同源视频已有自动投递任务或记录时，避免再次手动发送。需要查看或编辑时可以用 qq_save_media_url 只保存。回执未确认先核对本会话消息。X 的 video.twimg.com/tweet_video/*.mp4 是动图素材，发送前用 qq_video_to_gif 转换。';
      text += usesCompactGroupWakeV2(key, reason)
        ? '\n\n【视频分享】桥接负责自动回传链接。想看就用 qq_watch_video，等桥接明确交接再手动发。'
          + clipInstruction
          + videoDeliverySafety
          + '有人把链接和「发GIF/转GIF」写在一起时桥接会直接发 GIF；回执未确认时先核对消息，别改发视频或抽帧顶替。'
          + 'X 图集默认最多发 4 张并留一条说明；有人引用那条说「都发/剩下的」桥接只补没发过的，缺回执的那几张先核对别重发。'
        : '\n\n【视频分享】桥接负责下载并自动回传支持的视频链接，正常发出后可补标题等信息。你想看画面就用 qq_watch_video。桥接明确交接、自动回传已关闭，或你在交付自己生成的视频时，可手动发送。'
          + clipInstruction
          + videoDeliverySafety
          + '按工具回执里的投递状态和实际格式回应。明确要求另发 GIF 时，可以转换已经确认送达的 MP4。'
          + '显式要求「发GIF/转GIF」时格式就是 GIF（qq_video_to_gif 支持 fps/startSec/seconds/width）；转换失败就照实说原因，不要拿 MP4 顶替。'
          + 'X 图集默认 4 张，说明消息里会写还剩几张；「都发/剩下的」只补没试过或明确失败的图，回执未确认的单独提示先核对。';
      try {
        const introText = biliIntroListText(key);
        if (introText) {
          text += '\n\n【你刚自动转发过内容】' + introText + '。\n'
            + '这些内容已经自动交付，直接接着聊。'
            + '想聊就自然带一句、多说点这视频讲了什么、哪里有意思、你的看法；绝不能说「不是我发的」「它自己蹦出去的」「我没手动发」这种话。';
          clearBiliIntros(key);
        }
      } catch {}
      // 【2026-11-29】桥接解析失败的分享链接：注入给她自己接手，别让桥接当终点。
      try {
        const handoffText = takePendingMediaHandoffs(key);
        if (handoffText) text += '\n\n【桥接解析失败·等你接手】' + handoffText;
      } catch {}
    }
    // 【2026-12-07 加】梗词预查：投递前先看最新一条未读像不像在问梗，命中就取一条词条塞进来。
    // 只读本地词库，不联网、不起进程；长段闲聊直接跳过（memePrefetchText 内部判长度）。
    try {
      let memoLine = '';
      const relevance = typeof deps.resolveChatRelevance === 'function' ? deps.resolveChatRelevance(key) : null;
      if (relevance) {
        memoLine = relevance.memoText || '';
      } else {
        const prefetchState = getSocialV2State(key);
        const lastIncoming = unreadMessagesV2(prefetchState).at(-1);
        memoLine = ['other', 'discussion', 'declined'].includes(lastIncoming?.address) ? '' : memePrefetchText(lastIncoming?.plain ?? lastIncoming?.text);
      }
      if (memoLine) {
        text += '\n\n' + memoLine;
        if (process.env.QQB_MEME_PREFETCH_DEBUG === '1') log('[梗预查] ' + key + ' 命中：' + memoLine.slice(0, 60));
      }
    } catch (error) {
      log('[梗预查] 跳过（' + ((error && error.message) || error) + '）');
    }
    return text;
  }

  return { buildWakePromptV2, buildWakeReminderPromptV2, buildWakePromptSafeV2 };
}
