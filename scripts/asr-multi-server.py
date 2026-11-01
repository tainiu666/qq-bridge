# 多语种常驻转写服务（SenseVoiceSmall + VAD）：一句话一条 JSON，带时间轴 / 语种 / 情感 / 事件。
#
# 为什么单独一个服务，不改 voice-asr-server.py：
#   那个服务跑的是 paraformer-zh，学嗓子链路死依赖它的「中文 + 分句」输出格式；
#   日语、情感、非语言事件（笑声/呼吸/哭腔）它给不了。
#
# 输出协议（stdin 一行一个请求 JSON，stdout 一行一个结果 JSON）：
#   {"audio":"<绝对路径>","lang":"ja","itn":true}
#     → {"ok":true,"lang":"ja","emotion":"NEUTRAL","event":"Speech","segments":[{"s":0.12,"e":2.3,"t":"...","emo":"..."}],"text":"..."}
#   {"ping":1} → {"ok":true,"pong":true}
#   {"exit":1} → 退出
#
# lang 可传 auto / zh / ja / en / ko / yue；auto 让 SenseVoice 自己判。
import json
import os
import sys

try:
    sys.stdin.reconfigure(encoding='utf-8')
    sys.stdout.reconfigure(encoding='utf-8')
    sys.stderr.reconfigure(encoding='utf-8')
except Exception:  # noqa: BLE001
    pass

os.environ.setdefault('MODELSCOPE_CACHE', 'F:/tts/ms-cache')

DEV = sys.argv[1] if len(sys.argv) > 1 else 'cuda'

# SenseVoice 的输出是一串特殊 token 前缀 + 正文：
#   <|ja|><|EMO_UNKNOWN|><|Speech|><|withitn|>本文
# 依赖 funasr 的 rich_transcription_postprocess 是行不通的（远端 model.py 常拉不下来），
# 所以标签自己拆。
LANG_TAGS = {'zh', 'en', 'ja', 'ko', 'yue'}
EMO_TAGS = {'HAPPY', 'SAD', 'ANGRY', 'NEUTRAL', 'FEARFUL', 'DISGUSTED', 'SURPRISED', 'EMO_UNKNOWN', 'EMO_UNSPECIFIED'}
EVENT_TAGS = {'Speech', 'BGM', 'Applause', 'Laughter', 'Cry', 'Sneeze', 'Cough', 'Breath', 'Singing'}


def split_tags(raw):
    """把 '<|ja|><|HAPPY|><|Speech|><|withitn|>正文' 拆成 (lang, emo, event, text)。"""
    text = str(raw or '')
    lang, emo, event = '', 'EMO_UNKNOWN', 'Speech'
    while True:
        s = text.find('<|')
        if s != 0:
            break
        e = text.find('|>', s)
        if e < 0:
            break
        tag = text[s + 2:e]
        text = text[e + 2:]
        low = tag.lower()
        if low in LANG_TAGS:
            lang = low
        elif tag in EMO_TAGS:
            emo = tag
        elif tag in EVENT_TAGS or low in {'speech'}:
            event = tag
        # withitn / woitn 这类开关标签直接丢掉
    return lang, emo, event, text.strip()


def load(dev):
    from funasr import AutoModel
    sv = AutoModel(model='iic/SenseVoiceSmall', trust_remote_code=True, device=dev, disable_update=True)
    vad = AutoModel(model='fsmn-vad', device=dev, disable_update=True)
    return sv, vad


sv_model = None
vad_model = None
try:
    sv_model, vad_model = load(DEV)
except Exception as e:  # noqa: BLE001
    print('CUDA_REQUIRED ' + str(e)[:200], flush=True)
    sys.exit(2)

print('READY ' + DEV + ' sensevoice', flush=True)


def chunks(audio):
    """VAD 切句：返回 [[start_ms, end_ms], ...]，切不出来就整段当一句。"""
    try:
        res = vad_model.generate(input=audio, batch_size_s=300, disable_pbar=True)
        for it in res or []:
            spans = it.get('value') or []
            if spans:
                return spans
    except Exception as e:  # noqa: BLE001
        print('[vad-warn] ' + str(e)[:160], file=sys.stderr, flush=True)
    return None


def recognize(audio, lang, itn):
    want = lang if lang and lang != 'auto' else 'auto'
    spans = chunks(audio)
    segs = []
    if spans:
        for span in spans:
            st, en = float(span[0]) / 1000.0, float(span[1]) / 1000.0
            if en - st < 0.15:
                continue
            try:
                res = sv_model.generate(
                    input=audio, cache={}, language=want, use_itn=bool(itn),
                    batch_size_s=60, merge_vad=False, merge_length_s=15,
                    disable_pbar=True,
                    # 关键：只识别这一段
                    start=float(span[0]), end=float(span[1]),
                )
            except TypeError:
                # 老版本 funasr 不认 start/end，只能整段跑（时间轴退化成 VAD 区间 + 全量文本）
                res = sv_model.generate(input=audio, language=want, use_itn=bool(itn), disable_pbar=True)
            for it in res or []:
                lg, emo, ev, txt = split_tags(it.get('text'))
                if not txt:
                    continue
                segs.append({'s': round(st, 2), 'e': round(en, 2), 't': txt, 'emo': emo, 'event': ev, 'lang': lg or want})
            if segs and segs[-1].get('t'):
                # 每段都要输出：继续下一段
                pass
    if not segs:
        res = sv_model.generate(input=audio, language=want, use_itn=bool(itn), batch_size_s=60, disable_pbar=True)
        for it in res or []:
            lg, emo, ev, txt = split_tags(it.get('text'))
            if txt:
                segs.append({'s': 0.0, 'e': 0.0, 't': txt, 'emo': emo, 'event': ev, 'lang': lg or want})
    text = ''.join(s['t'] for s in segs).strip()
    lang_out = next((s['lang'] for s in segs if s.get('lang')), want)
    emo_out = next((s['emo'] for s in segs if s.get('emo') and s['emo'] != 'EMO_UNKNOWN'), 'EMO_UNKNOWN')
    ev_out = next((s['event'] for s in segs if s.get('event') and s['event'] != 'Speech'), 'Speech')
    return {'ok': True, 'lang': lang_out, 'emotion': emo_out, 'event': ev_out, 'segments': segs, 'text': text}


for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    try:
        req = json.loads(line)
    except Exception:  # noqa: BLE001
        print(json.dumps({'ok': False, 'error': 'BAD_JSON'}), flush=True)
        continue
    if req.get('exit'):
        break
    if req.get('ping'):
        print(json.dumps({'ok': True, 'pong': True}), flush=True)
        continue
    audio = str(req.get('audio') or '').strip()
    if not audio or not os.path.isfile(audio):
        print(json.dumps({'ok': False, 'error': 'NO_FILE', 'audio': audio}), flush=True)
        continue
    try:
        out = recognize(audio, str(req.get('lang') or 'auto'), req.get('itn') is not False)
        print(json.dumps(out, ensure_ascii=False), flush=True)
    except Exception as e:  # noqa: BLE001
        print(json.dumps({'ok': False, 'error': type(e).__name__ + ': ' + str(e)[:300]}, ensure_ascii=False), flush=True)
