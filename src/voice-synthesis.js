import { createHash } from 'node:crypto';
import { VOICE_MARK_PROFILES } from './voice-marks.js';
import { resolveFfmpeg } from './ffmpeg-path.js';

const VOICE_PROFILE_NUMERIC = ['speed_factor', 'temperature', 'top_k', 'top_p', 'repetition_penalty'];

/**
 * 把 socialV2.voice.profiles 里选中的情绪档应用到合成 plan。
 * 纯函数：返回 { name, voice }（voice 只是候选嗓子名，是否换嗓子由调用方结合文件与语言决定）。
 * 档位优先级：显式 [voice:<档位>:...] 标记 > 自动判断（情绪/语气/文本长度）> 缺省 daily。
 */
export function applyVoiceProfile(plan, profs, opts = {}, plain = '') {
  if (!plan || typeof plan !== 'object' || Array.isArray(plan)) return null;
  if (!plan.synth || typeof plan.synth !== 'object' || Array.isArray(plan.synth)) return null;
  if (!profs || typeof profs !== 'object' || Array.isArray(profs)) return null;
  const meta = plan.meta && typeof plan.meta === 'object' ? plan.meta : (plan.meta = {});
  const moodStr = String(meta.mood || '');
  const intentStr = String(meta.intent || '');
  const text = String(plain || '');
  const spicyHits = (text.match(/[啊嗯呀嘛啦哟呜…♡~～]/g) || []).length;
  // [voice:sweet:...] 这类标记显式指定音色档时优先于自动判断（2026-12-08）。
  const wantProfile = String(opts.profileOverride || '').trim();
  const useForced = VOICE_MARK_PROFILES.includes(wantProfile);
  let name = useForced ? wantProfile : 'daily';
  if (!useForced) {
    if (/soft|ja-soft|gentle|coquettish/.test(intentStr) || /sweet|love|affection/.test(moodStr)) name = 'sweet';
    // 收紧：普通撒娇也会带一堆「啊呀嘛…」，不能都算骚话档（temp 1.22/cut0 用错地方会更假）。
    if (/horny|lust/.test(moodStr) || (spicyHits >= 4 && text.length <= 30)) name = 'spicy';
    if (name === 'daily' && text.length >= 60) name = 'explain';
  }
  const prof = Object.prototype.hasOwnProperty.call(profs, name) ? profs[name] : null;
  if (!prof || typeof prof !== 'object' || Array.isArray(prof)) return null;
  for (const k of VOICE_PROFILE_NUMERIC) {
    const v = Number(prof[k]);
    if (Number.isFinite(v) && v > 0) plan.synth[k] = v;
  }
  if (/^cut[0-5]$/.test(String(prof.text_split_method || ''))) plan.synth.text_split_method = String(prof.text_split_method);
  meta.profile = name;
  return { name, voice: typeof prof.voice === 'string' ? prof.voice.trim() : '' };
}

export function createVoiceSynthesis(deps) {
  const {
    ttsCfg, path, ROOT, voiceCfg, fs, detectSpeechLang, log, reviewVoiceAudio, ttsReviewCfg, spawn,
    process, transcribeFile, textCoverage, asciiRefPath, speakerSimilarityEres, speakerSimilarity,
    mosScore, resolveReplyAudienceV2, emotionVoiceBiasV2, getStyle, resolveVoicePlan,
    COMMON_VOICE_PHRASES, probeReference, setVoiceIdleMinutes, ensureCloneService, fetch,
    touchVoiceService, trimVoiceSilence, applyVoicePost, appendActivity,
  } = deps;

  async function synthesizeVoiceForV2(text, opts = {}) {
    const tc = ttsCfg();
    // 2026-11-27 修：voiceSendChecks 里用 DEFAULT_VOICE_REF 判「是不是默认嗓子」，
    // 但这只是别的函数里的局部常量，本作用域没有 → 每次发送都抛 ReferenceError 被吞，
    // 非默认嗓子（炫神等）全被误判成克隆失败、静默回退 edge 通用音色。
    const DEFAULT_VOICE_REF = 'state/voices/cute77/ref.wav';
    // 本次合成是否发生了「克隆失败 → edge 兜底」；有值就跟返回值一起交给调用方。
    let degraded = null;
    if (!tc.enabled) throw new Error('语音合成已关闭（socialV2.voice.tts.enabled=false）');
    const plain = String(text == null ? '' : text).replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (!plain) throw new Error('text 不能为空');
    if (plain.length > tc.maxChars) throw new Error('语音文本最多 ' + tc.maxChars + ' 字（现在 ' + plain.length + ' 字），说话要短');
    const libDir = path.resolve(ROOT, voiceCfg().dir);
    const outDir = path.join(libDir, 'tts');
    fs.mkdirSync(outDir, { recursive: true });
    // 用哪国语言念：配置写成 auto（或留空且文本明显是日语）就现场判
    const autoLang = detectSpeechLang(plain);
    let textLang = (tc.cloneTextLang === 'auto' || (autoLang === 'ja' && tc.cloneTextLang === 'zh'))
      ? (autoLang || 'zh')
      : tc.cloneTextLang;
    // [voice:ja:...] 这类标记指定的语种优先于配置（2026-12-08）。
    if (['zh', 'ja', 'en'].includes(String(opts.langOverride || '').trim())) textLang = String(opts.langOverride).trim();
    // 语音工具组关闭时，模型仍能用 [voice:ja:...] 标记发声，但没有 qq_voice_switch
    // 可以调用。显式指定日语时自动选带日语参考音的音色，避免表面上说「日语嗓子来了」
    // 实际仍拿中文 cute77 去念。只对这一条合成生效，不改全局音色切换状态。
    if (textLang === 'ja' && String(opts.langOverride || '').trim() === 'ja') {
      try {
        const currentDir = path.dirname(path.resolve(ROOT, tc.cloneRef || ''));
        const currentMeta = JSON.parse(fs.readFileSync(path.join(currentDir, 'ref.json'), 'utf8'));
        if (String(currentMeta?.promptLang || currentMeta?.lang || '').toLowerCase() !== 'ja') {
          const voiceRoot = path.join(ROOT, 'state', 'voices');
          const names = fs.readdirSync(voiceRoot, { withFileTypes: true })
            .filter((entry) => entry.isDirectory())
            .map((entry) => entry.name)
            .sort((a, b) => (a === '日语娘' ? -1 : b === '日语娘' ? 1 : a.localeCompare(b)));
          for (const name of names) {
            const ref = path.join(voiceRoot, name, 'ref.wav');
            if (!fs.existsSync(ref)) continue;
            let meta = {};
            try { meta = JSON.parse(fs.readFileSync(path.join(voiceRoot, name, 'ref.json'), 'utf8')); } catch {}
            if (String(meta?.promptLang || meta?.lang || '').toLowerCase() !== 'ja') continue;
            tc.cloneRef = path.relative(ROOT, ref).split(path.sep).join('/');
            tc.clonePrompt = '';
            tc.clonePromptLang = 'ja';
            tc.__promptLangFromVoice = true;
            log('[tts] [voice:ja] 自动选用日语音色：' + name);
            break;
          }
        }
      } catch (error) {
        log('[tts] [voice:ja] 自动选日语音色失败，沿用当前音色：' + String(error?.message ?? error).slice(0, 120));
      }
    }
    // 合成后自检：不合格的音频一律不发（成因与判据见 voice-review.js 顶部注释）。
    const reviewOne = (file) => reviewVoiceAudio(file, { text: plain, lang: textLang, ffmpegPath: voiceCfg().ffmpegPath, cfg: ttsReviewCfg() });
    // 发送前复核（2026-11-27）：① ASR 回读覆盖率 ② 声纹比对。任一不合格都不发。
    // 声学自检只能证明「有声音、不空」，证明不了「念全了」和「还是这个人的嗓子」。
    // 日语回读走 whisper（funasr 只装中文，日语喂进去只会吐空）：
    // 不接这条，日语嗓子的内容检查等于没有。
    const transcribeJa = async (file) => {
      const out = file + '.ja.json';
      await new Promise((res, rej) => {
        const p = spawn(process.env.VOICE_CLONE_PY || 'F:/tts/gsv/Scripts/python.exe',
          ['scripts/ja-asr.py', file, path.join(ROOT, 'state/whisper-small'), out],
          { windowsHide: true, cwd: ROOT });
        p.on('error', rej);
        p.on('close', (code) => (code === 0 ? res(null) : rej(new Error('ja-asr 退出码 ' + code))));
      });
      try { return JSON.parse(fs.readFileSync(out, 'utf8')); } finally { try { fs.unlinkSync(out); } catch {} }
    };
    const voiceSendChecks = async (file, reviewed) => {
      const rvCfg = ttsReviewCfg();
      const out = { ok: true, checks: [] };
      // 【2026-12-08】自检分级：默认嗓子 + 语速正常时，声纹与 MOS 各要起一个 python 加载模型，
      // 是发送延迟的大头。此时视为可信只做轻检；非默认嗓子、语速可疑、或显式
      // reviewMode: 'full' 时照旧全跑 —— 宁可慢，也不能把「不是她的嗓子」放过去。
      const hotDefaultVoice = path.resolve(ROOT, String(tc.cloneRef || '')) === path.resolve(ROOT, 'state/voices/cute77/ref.wav');
      const hotCps = (() => {
        const c = Number(reviewed?.metrics?.chars) || 0;
        const s = Number(reviewed?.metrics?.speech) || 0;
        return c > 0 && s > 0 ? c / s : 0;
      })();
      const hotNormalSpeed = hotCps === 0 || (hotCps >= 2 && hotCps <= 6.2);
      const deepCheck = rvCfg.reviewMode === 'full' || !hotDefaultVoice || !hotNormalSpeed;
      if (!deepCheck) out.checks.push({ name: '深度复核', value: null, skipped: '默认嗓子且语速正常（reviewMode=auto）' });
      // 默认 auto：只有语速异常（太快=丢字，太慢=被裁狠了/结巴）才跑 ASR。
      // 每条都跑会让冷启动的转写卡在发送链上几十秒，聊天里等不起。
      const asrChars = Number(reviewed?.metrics?.chars) || 0;
      const asrSpeech = Number(reviewed?.metrics?.speech) || 0;
      const cps = asrChars > 0 && asrSpeech > 0 ? asrChars / asrSpeech : 0;
      // 非默认嗓子一律跑回读：新学的嗓子最容易念错字/串音，而语速看着正常时 auto 会跳过，
      // 等于内容没人验（2026-11-27 炫神那次就是这样放过去的）。
      const isDefaultVoice = path.resolve(ROOT, String(tc.cloneRef || '')) === path.resolve(ROOT, DEFAULT_VOICE_REF);
      const suspicious = !isDefaultVoice || cps > 6.2 || (cps > 0 && cps < 2);
      const asrMode = rvCfg.asrCoverage === true ? 'always' : (rvCfg.asrCoverage === false ? 'off' : 'auto');
      if (asrMode === 'off' || (asrMode === 'auto' && !suspicious)) {
        out.checks.push({ name: '回读覆盖率', value: null, skipped: asrMode === 'off' ? '未开启' : '语速正常 ' + (cps ? cps.toFixed(1) : '?') + ' 字/秒' });
      } else {
        try {
          const tmp16 = path.join(path.dirname(file), 'review16k-' + path.basename(file, path.extname(file)) + '.wav');
          await new Promise((res, rej) => {
            const p = spawn(resolveFfmpeg({ ffmpegPath: voiceCfg().ffmpegPath ?? null }), ['-y', '-hide_banner', '-loglevel', 'error', '-i', file, '-ac', '1', '-ar', '16000', tmp16], { windowsHide: true });
            p.on('error', rej);
            p.on('close', (code) => (code === 0 ? res(null) : rej(new Error('ffmpeg 退出码 ' + code))));
          });
          let heard = '';
          try {
            const res = textLang === 'ja'
              ? await transcribeJa(tmp16)
              : await transcribeFile(ROOT, tmp16, { lang: 'zh', timeoutMs: Number(rvCfg.asrTimeoutMs) || 180000 });
            // 转写服务两种返回形态：asmr.js 的 {text,segments} 与 voice-clone 的 {out:[{t}]}。
            const segs = Array.isArray(res?.segments) ? res.segments : (Array.isArray(res?.out) ? res.out : null);
            heard = String(res?.text || '') || (segs ? segs.map((x) => String(x?.t || '')).join('') : '');
          } finally {
            try { fs.unlinkSync(tmp16); } catch {}
          }
          if (heard) {
            const cov = textCoverage(heard, plain);
            // 短句/情绪句的字符集比对太脆：6 个字听错 1 个就只剩 83%，"啊…主人…"这类更差，
            // 于是正常合成被当"没念全"拦下来（2026-11-28 娇喘被拦就是这条）。
            // 判据改成两选一：覆盖率达标，或字数对得上（字数对得上说明没吞句、没重复，只是字听错）。
            const countChars = (s) => String(s || '').replace(/[^\p{L}\p{N}]/gu, '').length;
            const tgtChars = countChars(plain);
            const gotChars = countChars(heard);
            const lenRatio = tgtChars > 0 ? gotChars / tgtChars : 1;
            const baseMin = Number(rvCfg.asrMinCoverage) > 0 ? Number(rvCfg.asrMinCoverage) : 0.7;
            const minCov = tgtChars < 12 ? Math.min(baseMin, 0.5) : baseMin;
            const covPass = cov >= minCov || (lenRatio >= 0.8 && lenRatio <= 1.3);
            out.checks.push({ name: '回读覆盖率', value: Math.round(cov * 100) / 100 });
            if (!covPass) return { ok: false, reason: '回读覆盖率 ' + Math.round(cov * 100) + '%（下限 ' + Math.round(minCov * 100) + '%，字数 ' + gotChars + '/' + tgtChars + '），这句没念全：' + heard.slice(0, 24) };
          } else {
            out.checks.push({ name: '回读覆盖率', value: null, skipped: '转写为空' });
          }
        } catch (error) {
          out.checks.push({ name: '回读覆盖率', value: null, skipped: String(error?.message ?? error).slice(0, 80) });
        }
      }
      if (rvCfg.speakerCheck !== false && tc.cloneRef && deepCheck) {
        try {
          // 2026-11-28：ERes2NetV2 做主判（同人 0.75+ / 换人 0.22），CAM++ 只做后备。
          const speakerRef = asciiRefPath(ROOT, path.resolve(ROOT, tc.cloneRef));
          let sim = speakerSimilarityEres(speakerRef, [file], { root: ROOT, pythonPath: 'F:/tts/gsv/Scripts/python.exe' });
          let model = 'eres2net';
          if (!sim.ok || !sim.scores.length) {
            const fallback = speakerSimilarity(speakerRef, [file], { root: ROOT });
            if (fallback.ok && fallback.scores.length) { sim = fallback; model = 'campplus'; }
          }
          if (sim.ok && sim.scores.length) {
            const s = Number(sim.scores[0].score);
            const defMin = model === 'eres2net' ? 0.5 : 0.35;
            const minSim = Number(rvCfg.minSpeakerSim) > 0 ? Number(rvCfg.minSpeakerSim) : defMin;
            out.checks.push({ name: '声纹相似度', value: Math.round(s * 1000) / 1000 });
            if (s < minSim) return { ok: false, reason: '声纹相似度 ' + s.toFixed(3) + '（下限 ' + minSim + '），合成的不是这个嗓子的声音' };
          } else {
            out.checks.push({ name: '声纹相似度', value: null, skipped: String(sim.reason || '').slice(0, 80) });
          }
        } catch (error) {
          out.checks.push({ name: '声纹相似度', value: null, skipped: String(error?.message ?? error).slice(0, 80) });
        }
      }
      // 2026-11-28：DNSMOS 兜底闸。它抓不到「音色发机器人」，但能抓带宽损失、爆音、糊成一团这类硬缺陷。
      if (rvCfg.mosCheck !== false && deepCheck) {
        try {
          const mos = mosScore(file, { root: ROOT });
          if (mos.ok) {
            out.checks.push({ name: '自然度MOS', value: mos.ovrl });
            const minMos = Number(rvCfg.minMos) > 0 ? Number(rvCfg.minMos) : 2.7;
            if (Number(mos.ovrl) < minMos) return { ok: false, reason: '自然度 MOS ' + mos.ovrl + '（下限 ' + minMos + '），这条听起来是坏的' };
          } else {
            out.checks.push({ name: '自然度MOS', value: null, skipped: String(mos.reason || '').slice(0, 80) });
          }
        } catch (error) {
          out.checks.push({ name: '自然度MOS', value: null, skipped: String(error?.message ?? error).slice(0, 80) });
        }
      }
      return out;
    };
    // 心情偏置：同一句话，高兴和生气该念得不一样 —— 纯关键词规则永远到不了这一层。
    // 只有调用方给了会话 key 才生效（群聊/私聊都能给），否则完全退回老行为。
    const targetUserId = opts.audience?.userId ?? resolveReplyAudienceV2(opts.convKey, opts).userId;
    const moodBias = opts?.convKey
      ? emotionVoiceBiasV2(opts.convKey, { targetUserId })
      : null;
    // 调参也算进缓存指纹，否则改了参数还命中旧的合成结果
    // 附加参考音只在**语种一致**时使用：aux 是拿日语素材切出来的，喂给中文合成会让
    // 模型把日语韵尾掺进中文（实测同一句话出现「别这样看人家わいんだら」这种混语）。
    // 所以 zh 文本 + ja 参考音的常见组合下一律不带 aux；念日语时才把 aux 挂上。
    // 这个判定必须放在缓存指纹**之前**：不用的 aux 不能进指纹，否则改一个不参与合成的
    // 文件也会让缓存整片失效（同义反复的重新合成，白烧时间）。
    // 2026-11-28：原来 zh 文本 + ja 参考音一律不带 aux，理由是怕日语韵尾掺进中文。
    // 实测（中文骚话 × 日语娘 ref+aux1+aux2）假名 0 个、念得更准、音高波动 45.7→54.2、气息 25%→30%，
    // 所以改成：嗓子自己在 ref.json 里声明过 promptLang 的，就信任它的参考音链路，把 aux 挂上。
    const auxLangOk = String(textLang || '') === String(tc.clonePromptLang || '') || tc.__promptLangFromVoice === true;
    // ref.txt 是参考音的「原话」，优先级高于 config.clonePrompt：两者不一致时以 ref.txt 为准。
    // 否则换了参考音却没改配置里的旧句子，GPT-SoVITS 会拿错文本对齐，听感就是「不像原主」。
    // 必须放在缓存指纹之前：prompt 是 stamp 的一部分，改了要重新合成。
    try {
      if (tc.cloneRef) {
        const refTxtPath = path.join(path.dirname(path.resolve(ROOT, tc.cloneRef)), 'ref.txt');
        const refTxt = fs.readFileSync(refTxtPath, 'utf8').trim();
        if (refTxt && refTxt !== tc.clonePrompt) {
          if (tc.clonePrompt) log('[tts] ref.txt 与 clonePrompt 不一致，改用 ref.txt');
          tc.clonePrompt = refTxt;
        }
      }
    } catch {}
    // 附加参考音（aux1~3.wav）必须进缓存指纹：它们是在合成时才读进 GPT-SoVITS 的，
    // 不在 stamp 里就会出现「换了 aux 文件、听起来却一模一样」——命中旧缓存，改动完全无效。
    // 用 size+mtime 做指纹：内容一变就换 key，比读整个文件便宜。
    const auxSignature = (() => {
      if (!auxLangOk) return 'noaux';
      try {
        const dir = path.dirname(path.resolve(ROOT, tc.cloneRef));
        return ['aux1.wav', 'aux2.wav', 'aux3.wav'].map((n) => {
          try { const s = fs.statSync(path.join(dir, n)); return n + ':' + s.size + ':' + Math.round(s.mtimeMs); } catch { return n + ':-'; }
        }).join(',');
      } catch { return ''; }
    })();
    // 语气档案只读一次：needBreath / needWet / styleParams / 缓存指纹全用它。
    // 原来这里读两次、合成时又读一次（每次读 41KB JSON），而且改 styles.json 的同名参数
    // 不会让缓存失效 —— 现在把实际 params 序列化进指纹，改一个数字就会重新合成。
    const styleInfo = (() => {
      if (!tc.cloneStyle) return null;
      try { return getStyle(ROOT, tc.cloneStyle); } catch { return null; }
    })();
    const styleParams = styleInfo && styleInfo.params ? styleInfo.params : null;
    const styleSig = styleInfo
      ? JSON.stringify({ id: styleInfo.id, params: styleInfo.params || null })
      : '';
    // 呼吸/水声只由显式配置控制：语气档案只负责合成参数，永远不能偷偷打开音频层。
    // 原来 style.breath/style.wet 可以直接触发后处理，是杂音和“乱叠东西”的入口。
    const needBreath = tc.cloneBreath === true;
    const needBright = tc.cloneBright === true;
    const needWet = tc.cloneWet === true;
    // 2026-11-09 修复：指纹原来只含 cloneRef 的**路径字符串**。把参考音换掉（同名覆盖）
    // 或改了同目录的 ref.txt，指纹完全不变 → 永远命中旧缓存，表现为「换了嗓子/改了参考文本，
    // 听起来一模一样」。补上参考音文件本身的 size:mtime，内容一变指纹就变。
    const refSig = (() => {
      try {
        if (!tc.cloneRef) return 'noref';
        const s = fs.statSync(path.resolve(ROOT, tc.cloneRef));
        return s.size + ':' + Math.round(s.mtimeMs);
      } catch { return 'noref'; }
    })();
    // plan 是最终合成参数的唯一来源；planSig 进指纹，改意图/情绪/style 都会重新合成。
    const plan = resolveVoicePlan({ text: plain, textLang, styleParams, moodBias, topP: tc.cloneTopP, variation: 0, topKBase: tc.cloneTopK, splitPref: tc.cloneTextSplit });
    // 情绪档（2026-11-28）：按文本与情绪选一套参数，别让日常播报和骚话共用同一组温吞数值。
    // 优先级：嗓子自带 ref.json.synth（在下面覆盖） > 情绪档 > 全局默认。
    try {
      const profs = voiceCfg().profiles || null;
      const applied = applyVoiceProfile(plan, profs, opts, plain);
      if (applied) {
        // 档位绑定嗓子：sweet 用 cute77-sweet、spicy 用 cute77-soft。
        // 必须在下面读 ref.json 之前改 tc.cloneRef，这样语速对齐/promptLang/参考文本都按新嗓子走。
        // 显式日语标记已经选定日语参考音，情绪档只能改采样参数，不能把它换回中文嗓子。
        if (applied.voice && !(textLang === 'ja' && String(opts.langOverride || '').trim() === 'ja')) {
          const vRel = 'state/voices/' + applied.voice + '/ref.wav';
          const vAbs = path.resolve(ROOT, vRel);
          if (fs.existsSync(vAbs) && path.resolve(ROOT, String(tc.cloneRef || '')) !== vAbs) {
            log('[tts] 情绪档换嗓子：' + applied.voice);
            tc.cloneRef = vRel;
            tc.clonePrompt = '';
          }
        }
        log('[tts] 情绪档 ' + applied.name + '（temp ' + plan.synth.temperature + ' topK ' + plan.synth.top_k + ' split ' + plan.synth.text_split_method + '）');
      }
    } catch {}
    // 语速对齐：ref.json（学嗓子写入）记录了「参考音语速 / 合成语速」，按比例调 speed_factor，
    // 让说话的节奏也贴近参考音。没有 ref.json 的老嗓子保持原样。
    try {
      if (tc.cloneRef) {
        const refMeta = JSON.parse(fs.readFileSync(path.join(path.dirname(path.resolve(ROOT, tc.cloneRef)), 'ref.json'), 'utf8'));
        // 每条嗓子自己的合成参数（ref.json.synth）：嗓子要「有劲」就把温度/topK 顶上去，
        // 全局那套是给 kobo 调的，套在别人身上容易温吞。
        // 嗓子自己的参考音语种：日语嗓子的 prompt_lang 必须是 ja，否则音色被中文韵母带偏。
        if (refMeta && /^[a-z]{2}$/.test(String(refMeta.promptLang || ''))) {
          tc.clonePromptLang = String(refMeta.promptLang);
          tc.__promptLangFromVoice = true;
          log('[tts] 参考音语种按嗓子走：' + tc.clonePromptLang);
        }
        const _ov = refMeta && refMeta.synth;
        if (_ov && typeof _ov === 'object') {
          for (const _k of ['speed_factor', 'temperature', 'top_k', 'top_p', 'repetition_penalty']) {
            const _v = Number(_ov[_k]);
            if (_v > 0) plan.synth[_k] = _v;
          }
          if (/^cut[0-5]$/.test(String(_ov.text_split_method || ''))) plan.synth.text_split_method = String(_ov.text_split_method);
          log('[tts] 用嗓子自带参数：speed ' + plan.synth.speed_factor + ' temp ' + plan.synth.temperature + ' topK ' + plan.synth.top_k + ' split ' + plan.synth.text_split_method);
        }
        const rawScale = Number(refMeta && refMeta.speedScale);
        if (rawScale > 0) {
          const scale = Math.max(0.8, Math.min(1.25, rawScale));
          plan.synth.speed_factor = Math.max(0.7, Math.min(1.6, Number(plan.synth.speed_factor) * scale));
          plan.meta.speedScale = scale;
          log('[tts] 语速对齐 ×' + scale + '（参考音 ' + (refMeta.refCps || '?') + ' 字/秒，合成基准 ' + (refMeta.genCps || '?') + ' 字/秒）');
          const wantSplit = String((refMeta && refMeta.textSplit) || '');
          if (/^cut[0-5]$/.test(wantSplit)) {
            plan.synth.text_split_method = wantSplit;
            plan.meta.textSplit = wantSplit;
            log('[tts] 切句按嗓子走：' + wantSplit + '（这条嗓子的长句只有这个切法不丢字）');
          }
        }
      }
    } catch {}
    // 常用短句忽略情绪签名（2026-12-08）：短句不随情绪变，让它们永远命中同一份缓存，
    // 否则每换一次情绪档就把「嗯」「好呀」整个重合成一遍，白烧几十秒。
    const moodSig = (!moodBias || COMMON_VOICE_PHRASES.includes(plain))
      ? '-'
      : moodBias.mode + ':' + moodBias.band + '@' + (moodBias.grudgeHeat || 0) + '/' + (moodBias.warmth || 0) + '/' + (moodBias.chill || 0) + '/' + (moodBias.targetUserId || '-');
    const planSig = JSON.stringify({ synth: plan.synth, intent: plan.meta.intent, mood: plan.meta.mood || null });
    const edgeVoice = textLang === 'ja' ? tc.edgeJaVoice : tc.voice;
    const stamp = createHash('sha1').update(plain + '|' + textLang + '|' + tc.engine + '|' + edgeVoice + '|' + tc.edgeRate + '|' + tc.pitch + '|' + tc.voiceMatch + '|' + tc.rate + '|' + tc.volume + '|' + tc.cloneRef + '|' + refSig + '|' + tc.cloneTopK + '|' + tc.cloneTopP + '|' + tc.cloneTemperature + '|' + tc.cloneSpeed + '|' + tc.cloneRepPenalty + '|' + tc.clonePromptLang + '|' + tc.cloneUrl + '|' + tc.clonePrompt + '|' + tc.cloneStyle + '|' + styleSig + '|' + planSig + '|' + auxSignature + '|' + (needBreath ? 'breath' + tc.cloneBreathGain : 'nobreath') + '|' + (needWet ? 'wet' + tc.wetProbability + '_' + tc.wetGain : 'nowet') + '|' + (needBright ? 'bright' + (tc.cloneBrightGain == null ? 1.5 : tc.cloneBrightGain) : 'nobright') + '|breathclean1|postv2' + '|' + moodSig).digest('hex').slice(0, 16);
    const ext = tc.engine === 'clone' ? '.wav' : '.mp3';
    let rel = 'tts/' + stamp + ext;
    let outPath = path.join(outDir, stamp + ext);
    try {
      const st0 = fs.statSync(outPath);
      if (st0.size > 2000) {
        // 【2026-12-08】缓存命中不再跑完整 reviewOne：stamp 里含全部参数与参考音指纹，
        // 能落盘就说明当时已经过闸；再分析一遍只会让「重复说同一句」白等十几秒。
        // 只做一次 ffmpeg 时长达标检查（约 200ms），防止文件被外部截断后当成品发出去。
        const cachedProbe = probeReference(outPath, { ffmpegPath: voiceCfg().ffmpegPath });
        if (cachedProbe.ok && Number(cachedProbe.duration) >= 0.4) return { path: outPath, rel: rel, cached: true, moodBias, degraded: null };
        log('[tts] 缓存音频时长异常（' + (cachedProbe.ok ? cachedProbe.duration + 's' : cachedProbe.reason) + '），删掉重新合成：' + rel);
        try { fs.unlinkSync(outPath); } catch {}
      }
    } catch {}
    if (tc.engine === 'clone') {
      const refAbs = path.resolve(ROOT, tc.cloneRef);
      if (!tc.cloneRef || !fs.existsSync(refAbs)) throw new Error('克隆引擎缺少参考音：socialV2.voice.tts.cloneRef=' + tc.cloneRef);
      // 参考音同目录放 ref.txt（参考音说的原话）就不用再在配置里手写 prompt_text
      if (!tc.clonePrompt) { try { const t0 = fs.readFileSync(path.join(path.dirname(refAbs), 'ref.txt'), 'utf8').trim(); if (t0) tc.clonePrompt = t0; } catch {} }
      try {
        setVoiceIdleMinutes(tc.idleStopMinutes);
        await ensureCloneService(tc, { onlyIfRunning: opts.prewarm === true });
        // 同目录 aux1.wav / aux2.wav 自动当附加参考音：GPT-SoVITS 最多吃 3 段，
        // 同一个人不同语气喂进去，音色比单段稳得多，这两段配额以前一直空着。
        const auxList = [];
        // 语种判定在上面的缓存指纹那一步就算过了（同一件事只判一次），这里直接复用：
        // zh 文本配 ja 参考音时不挂 aux，避免日语韵尾渗进中文。
        if (auxLangOk) {
          try {
            const refDir = path.dirname(refAbs);
            for (const an of ['aux1.wav', 'aux2.wav', 'aux3.wav']) {
              const ap = path.join(refDir, an);
              if (fs.existsSync(ap) && fs.statSync(ap).size > 10000) auxList.push(asciiRefPath(ROOT, ap));
              if (auxList.length >= 2) break;
            }
          } catch {}
        }
        // 旧 voiceEmotionParams 已迁移到 src/voice-plan.js（纯函数、可单测），这里不再保留双份逻辑。
        const ev = plan.synth;
        if (moodBias) log('[语音] 情绪 ' + moodBias.mode + '/' + moodBias.band + '｜听者 ' + (moodBias.targetUserId || '未知') + '｜记仇 ' + moodBias.grudgeHeat + ' 亲热 ' + moodBias.warmth + ' 膈应 ' + moodBias.chill);
        log('[voice-plan] intent=' + plan.meta.intent + ' mood=' + (plan.meta.mood ? plan.meta.mood.mode + '/' + plan.meta.mood.band : '-') + ' speed=' + ev.speed_factor + ' temp=' + ev.temperature + ' topK=' + ev.top_k + ' rep=' + ev.repetition_penalty + ' split=' + ev.text_split_method);
        const cloneBody = {
          text: plain,
          text_lang: textLang,
          ref_audio_path: asciiRefPath(ROOT, refAbs),
          prompt_text: tc.clonePrompt,
          prompt_lang: tc.clonePromptLang,
          // 不传这些，api_v2 就走 top_k=15 / temperature=1，采样抖、音色细节被抹平
          top_k: ev.top_k,
          top_p: ev.top_p,
          temperature: ev.temperature,
          speed_factor: ev.speed_factor,
          repetition_penalty: ev.repetition_penalty,
          media_type: 'wav',
          text_split_method: ev.text_split_method,
          streaming_mode: false
        };
        if (auxList.length) cloneBody.aux_ref_audio_paths = auxList;
        const resp = await fetch(tc.cloneUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(cloneBody),
          signal: AbortSignal.timeout(tc.cloneTimeoutMs)
        });
        if (!resp.ok) { const t = await resp.text().catch(function () { return ''; }); throw new Error('HTTP ' + resp.status + ' ' + String(t).slice(0, 200)); }
        const buf = Buffer.from(await resp.arrayBuffer());
        if (buf.length < 2000) throw new Error('合成结果过小（' + buf.length + ' 字节）');
        fs.writeFileSync(outPath, buf);
        // 每次成功合成刷新心跳，gsv-idle.mjs 据此判断空闲时长
        touchVoiceService('synth-ok');
        // 模型会随机在开头塞 0.8~25 秒空白（实测 29.9 秒里 25.5 秒是静音），先裁边再审核：
        // 只是被空白包住的原音能救回来，真丢字的仍然判废。
        const trimmed = trimVoiceSilence(outPath, { ffmpegPath: voiceCfg().ffmpegPath });
        if (trimmed.trimmed) log('[tts] 裁掉首尾空白：' + Math.round((trimmed.beforeBytes || 0) / 1024) + 'KB → ' + Math.round((trimmed.afterBytes || 0) / 1024) + 'KB');
        // 补呼吸：把真素材里剪下来的气流样本塞进停顿处，写回同一个文件。
        // 放在这里而不是调用方：缓存命中与否都该是「已经补过气」的成品。
        // 呼吸/水声/响度一次后处理完成；默认两者都关，原音直出。
        if (needBreath || needWet || needBright) await applyVoicePost(outPath, tc, { breath: needBreath, wet: needWet, bright: needBright });
        let reviewed = await reviewOne(outPath);
        if (!reviewed.ok) {
          const rvCfg = ttsReviewCfg();
          const maxRetry = Math.max(1, Math.min(3, Number(rvCfg.retries) || 2));
          const originalSplit = String(cloneBody.text_split_method || 'cut5');
          // 2026-11-28：失败不再只换断句，同时微调温度/topK/重复惩罚，
          // 否则同参数反复合成同一种烂音，三次重试等于没重试。
          const alts = ['cut2', 'cut5', 'cut3', 'cut0'].filter(function (m) { return m !== originalSplit; }).slice(0, maxRetry);
          const baseTemp = Number(cloneBody.temperature) || 1;
          const baseTopK = Number(cloneBody.top_k) || 20;
          const baseRep = Number(cloneBody.repetition_penalty) || 1.15;
          for (let vi = 0; vi < alts.length; vi += 1) {
            const alt = alts[vi];
            const vary = { temperature: Math.max(0.5, baseTemp - 0.06 * (vi + 1)), top_k: Math.max(5, Math.round(baseTopK * (1 - 0.12 * (vi + 1)))), repetition_penalty: Math.min(1.6, baseRep + 0.05 * (vi + 1)) };
            log('[tts] 自检未过（' + reviewed.verdict + '：' + reviewed.summary + '），换断句 ' + alt + ' 重合成');
            try {
              const resp2 = await fetch(tc.cloneUrl, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(Object.assign({}, cloneBody, vary, { text_split_method: alt })),
                signal: AbortSignal.timeout(tc.cloneTimeoutMs)
              });
              if (!resp2.ok) { log('[tts] 换断句重试 HTTP ' + resp2.status); continue; }
              const buf2 = Buffer.from(await resp2.arrayBuffer());
              if (buf2.length < 2000) { log('[tts] 换断句重试结果过小（' + buf2.length + ' 字节）'); continue; }
              fs.writeFileSync(outPath, buf2);
              trimVoiceSilence(outPath, { ffmpegPath: voiceCfg().ffmpegPath });
              if (needBreath || needWet || needBright) await applyVoicePost(outPath, tc, { breath: needBreath, wet: needWet, bright: needBright });
              reviewed = await reviewOne(outPath);
              if (reviewed.ok) { log('[tts] 换断句 ' + alt + ' 后自检通过（' + reviewed.verdict + ' ' + reviewed.score + ' 分）'); break; }
            } catch (error) {
              log('[tts] 换断句重试失败：' + (error?.message || error));
            }
          }
        }
        if (!reviewed.ok) {
          try { fs.unlinkSync(outPath); } catch {}
          log('[tts] 自检未通过，这条语音不发：' + reviewed.verdict + '（' + reviewed.summary + '）');
          try { appendActivity('[voice] 自检拦下一条语音：' + reviewed.verdict); } catch {}
          const blocked = new Error('语音自检未通过（' + reviewed.verdict + '：' + reviewed.summary + '），已拦下不发送');
          blocked.reviewBlocked = true;
          throw blocked;
        }
        log('[tts] 自检通过 ' + reviewed.verdict + ' ' + reviewed.score + ' 分｜' + reviewed.summary);
        const sendChecks = await voiceSendChecks(outPath, reviewed);
        if (!sendChecks.ok) {
          try { fs.unlinkSync(outPath); } catch {}
          log('[tts] 发送前复核未过，这条不发：' + sendChecks.reason);
          try { appendActivity('[voice] 复核拦下：' + sendChecks.reason); } catch {}
          const blockedSend = new Error('语音复核未通过（' + sendChecks.reason + '），已拦下不发送');
          blockedSend.reviewBlocked = true;
          throw blockedSend;
        }
        const checkLine = (sendChecks.checks || []).map((c) => c.name + ' ' + (c.value == null ? '跳过(' + (c.skipped || '') + ')' : c.value)).join('｜');
        if (checkLine) log('[tts] 复核：' + checkLine);
        try {
          const oldsC = fs.readdirSync(outDir).filter(function (n) { return n.endsWith('.wav'); }).map(function (n) { return { n: n, t: fs.statSync(path.join(outDir, n)).mtimeMs }; }).sort(function (a, b) { return b.t - a.t; });
          for (const o of oldsC.slice(tc.keep)) { try { fs.unlinkSync(path.join(outDir, o.n)); } catch {} }
        } catch {}
        log('[tts] 克隆语音 ' + rel + '（' + plain.length + ' 字，参考 ' + path.basename(refAbs) + '，语速 ' + ev.speed_factor + ' 温度 ' + ev.temperature + ' 断句 ' + ev.text_split_method + '，aux ' + auxList.length + ' 段' + (auxList.length ? '' : (auxLangOk ? '' : '（语种不一致已跳过）')) + '｜' + Math.round(buf.length / 1024) + 'KB）');
        // 克隆成功就清掉降级痕迹：自检报的是「现在健不健康」，不是历史账本。
        deps.lastTtsDegrade = null;
        return { path: outPath, rel: rel, cached: false, moodBias };
      } catch (e) {
        // 自检拦下的音频绝不能落到 edge 兜底：那会换成另一个人的嗓子，比不发更糟。
        if (e && e.reviewBlocked) throw e;
        if (opts.prewarm || !tc.cloneFallback) throw e;
        log('[tts] 克隆失败，回退 edge：' + (e && e.message ? e.message : e));
        // 降级必须留痕：日志一行没人看，但自检和每轮语音返回里都要能看见。
        deps.lastTtsDegrade = { at: Date.now(), reason: String(e && e.message ? e.message : e).slice(0, 200) };
        degraded = deps.lastTtsDegrade;
        tc.engine = 'edge';
        const stamp2 = createHash('sha1').update(plain + '|edge|' + textLang + '|' + edgeVoice + '|' + tc.edgeRate + '|' + tc.pitch).digest('hex').slice(0, 16);
        rel = 'tts/' + stamp2 + '.mp3';
        outPath = path.join(outDir, stamp2 + '.mp3');
      }
    }

    if (tc.engine === 'edge') {
      const pyPath = tc.python;
      if (!fs.existsSync(pyPath)) throw new Error('找不到 edge-tts 用的 Python：' + pyPath + '（装法：python -m pip install edge-tts）');
      await new Promise(function (resolve, reject) {
        const ps = spawn(pyPath, ['-m', 'edge_tts', '--voice', edgeVoice, '--rate', tc.edgeRate, '--pitch', tc.pitch, '--text', plain, '--write-media', outPath], { windowsHide: true });
        let out = '';
        let err = '';
        ps.stdout.on('data', function (d) { out += d; });
        ps.stderr.on('data', function (d) { err += d; });
        ps.on('error', reject);
        ps.on('close', function (code) {
          if (code === 0) resolve(out);
          else reject(new Error('edge-tts 退出码 ' + code + '：' + String(err || out).slice(0, 300)));
        });
      });
      const stE = fs.statSync(outPath);
      if (!stE.size || stE.size < 1000) throw new Error('edge-tts 合成结果为空（检查网络是否能连微软 TTS）');
      const rvEdge = await reviewOne(outPath);
      if (!rvEdge.ok) {
        try { fs.unlinkSync(outPath); } catch {}
        const blockedEdge = new Error('语音自检未通过（edge ' + rvEdge.verdict + '：' + rvEdge.summary + '），已拦下不发送');
        blockedEdge.reviewBlocked = true;
        throw blockedEdge;
      }
      try {
        const oldsE = fs.readdirSync(outDir).filter(function (n) { return n.endsWith('.mp3'); }).map(function (n) { return { n: n, t: fs.statSync(path.join(outDir, n)).mtimeMs }; }).sort(function (a, b) { return b.t - a.t; });
        for (const o of oldsE.slice(tc.keep)) { try { fs.unlinkSync(path.join(outDir, o.n)); } catch {} }
      } catch {}
      log('[tts] 合成语音 ' + rel + '（' + plain.length + ' 字，' + edgeVoice + '）');
      return degraded ? { path: outPath, rel: rel, cached: false, degraded } : { path: outPath, rel: rel, cached: false };
    }

    const txtPath = path.join(outDir, stamp + '.txt');
    fs.writeFileSync(txtPath, plain, 'utf8');
    const scriptPath = path.resolve(ROOT, tc.script);
    if (!fs.existsSync(scriptPath)) throw new Error('找不到合成脚本 ' + tc.script);
    const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, '-TextFile', txtPath, '-Out', outPath, '-VoiceMatch', tc.voiceMatch, '-Rate', String(tc.rate), '-Volume', String(tc.volume)];
    const ff = voiceCfg().ffmpegPath;
    if (ff) args.push('-Ffmpeg', ff);
    await new Promise(function (resolve, reject) {
      // TTS 系统语音回退脚本用的是 WinRT（Windows.Media.SpeechSynthesis），
      // 只在 Windows PowerShell 5.1 里可用；pwsh 7 没有 WinRT 类型，所以这里保留 5.1。
      // 主链路是克隆（15080）/ edge-tts，都走 pwsh 7 或 python，不到这一步。
      const ps = spawn('powershell.exe', args, { windowsHide: true });
      let out = '';
      let err = '';
      ps.stdout.on('data', function (d) { out += d; });
      ps.stderr.on('data', function (d) { err += d; });
      ps.on('error', reject);
      ps.on('close', function (code) {
        if (code === 0) resolve(out);
        else reject(new Error('合成脚本退出码 ' + code + '：' + String(err || out).slice(0, 300)));
      });
    });
    try { fs.unlinkSync(txtPath); } catch {}
    const st = fs.statSync(outPath);
    if (!st.size || st.size < 1000) throw new Error('合成结果为空，检查 Windows 中文语音是否安装');
    const rvSapi = await reviewOne(outPath);
    if (!rvSapi.ok) {
      try { fs.unlinkSync(outPath); } catch {}
      const blockedSapi = new Error('语音自检未通过（sapi ' + rvSapi.verdict + '：' + rvSapi.summary + '），已拦下不发送');
      blockedSapi.reviewBlocked = true;
      throw blockedSapi;
    }
    try {
      const olds = fs.readdirSync(outDir).filter(function (n) { return n.endsWith('.mp3'); }).map(function (n) { return { n: n, t: fs.statSync(path.join(outDir, n)).mtimeMs }; }).sort(function (a, b) { return b.t - a.t; });
      for (const o of olds.slice(tc.keep)) { try { fs.unlinkSync(path.join(outDir, o.n)); } catch {} }
    } catch {}
    log('[tts] 合成语音 ' + rel + '（' + plain.length + ' 字）');
    return { path: outPath, rel: rel, cached: false };
  }

  return { synthesizeVoiceForV2 };
}
