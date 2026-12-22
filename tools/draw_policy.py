"""Shared policy for text-to-image and editing. Resolve style before sampling."""
import random
import re
import time
import json


STYLES = ("standard", "monochrome", "soft", "low_key")
_ILLUSTRATION = re.compile(
    r"二次元|动漫|动画风|日系|插画|赛璐[璐珞]|漫画|番剧|平涂(?!背景)|"
    r"\b(?:anime|2d|cel shad(?:ing|ed)|illustrat(?:ion|ed)|danbooru|manga|pixiv|"
    r"chibi|line ?art|cartoon|flat shading|flat colou?rs?(?! (?:background|backdrop)))\b")


def anime_intent(prompt):
    """Use the same positive style cues for Qwen conditioning, makeup and scoring."""
    text = re.sub(r"[-_\s]+", " ", (prompt or "").casefold())
    for match in _ILLUSTRATION.finditer(text):
        if not re.search(r"(?:\b(?:no|avoid|without|not) |不要|避免|去掉|非)$",
                         text[max(0, match.start()-10):match.start()]):
            return True
    return False


_MONO = r"monochrome|gr[ae]yscale|black and white|黑白|灰度|单色"
_MUTED = re.compile(_MONO + r"|低饱和|素描|线稿|水墨|淡彩|褪色|去色|灰调|粉彩|sepia|desaturat|muted|pastel|low[-_ ]saturation|sketch|lineart", re.I)
_STYLE = {
    "monochrome": rf"(?:{_MONO})(?: photo(?:graphy)?| portrait| illustration| drawing|摄影|照片|画像|画|肖像|漫画|插画|素描|风格|色调|滤镜|模式|图像?|风)?",
    "soft": r"soft focus(?: photography| portrait)?|柔焦(?:摄影|效果|风格|人像)?|朦胧(?:风格|感|风)",
    "low_key": r"low key(?: lighting| photography| portrait)?|(?:暗调|低调光|夜景)(?:摄影|人像|风格|布光)?",
}


def resolve_style(prompt, requested="auto"):
    if requested in STYLES:
        return requested
    # Only whole style tags, never negative prompts, LoRA defaults or measured pixels.
    text = re.sub(r"[-_]+", " ", prompt.casefold())
    tags = [re.sub(r":\s*\d+(?:\.\d+)?$", "", t.strip(" ()[]（）"))
            for t in re.split(r"[,，。；;\n]", text)]
    for tag in tags:
        tag = re.sub(r"^(?:请画|画|一幅|一张|全图|整体|采用|使用|风格[:：])+\s*", "", tag)
        for style, pattern in _STYLE.items():
            if re.fullmatch(pattern, tag):
                return style
    return "standard"


def retry_color(prompt, style, report):
    """Only adjust subsequent standard drafts with measured color loss."""
    return (style == "standard" and not _MUTED.search(prompt)
            and isinstance(report, dict) and report.get("meanSat", 100) < 25
            and any(d.get("code") == "palette" and d.get("issue") == "low_saturation"
                    for d in report.get("diagnostics", [])))


def color_prompt(base):
    return ("，保留原配色，自然饱满的色彩，避免画面发灰" if base == "qwen21"
            else ", full color, natural saturation, distinct colors")


_INTENT = re.compile(
    r"柔焦|朦胧|模糊|虚焦|失焦|剪影|高调|暗调|夜景|夜晚|逆光|过曝|低调光|留白|平涂|极简|雾|"
    r"soft focus|out of focus|blur|haze|fog|mist|silhouette|(?:high|low) key|overexpos|"
    r"backli(?:t|ght)|night|dark scene|flat colou?r|minimalis|negative space", re.I)
_CORRECTIONS = {
    "highlights": ("controlled highlights, visible texture in bright areas",
                   "保留原光向，收住高光，亮部仍能看见材质纹理"),
    "focus": ("main subject in focus, clear contours at the focal point",
              "对焦在原主体，焦点处轮廓清楚，保留背景原有虚实"),
}


def retry_adjustment(prompt, base, style, report):
    """One measured defect per retry. Do not infer a subject, style or composition."""
    if style != "standard" or not isinstance(report, dict) or report.get("verdict") == "PASS":
        return {}
    text = re.sub(r"[_-]", " ", prompt)
    flags = {d.get("code") for d in report.get("diagnostics", [])}
    if flags & {"empty", "hires", "matte", "low_key"} or _INTENT.search(text) or _MUTED.search(text):
        return {}
    if ("exposure" in flags and (report.get("flatHi", 0) > 22 or report.get("whiteBlow", 0) > 11)):
        issue = "highlights"
    elif "blur" in flags and "sharp" in flags and "noise" not in flags:
        issue = "focus"
    elif retry_color(prompt, style, report):
        issue = "color"
    else:
        return {}
    zh = base == "qwen21"
    suffix = color_prompt(base) if issue == "color" else ("，" if zh else ", ") + _CORRECTIONS[issue][zh]
    if suffix[1:].strip().casefold() in text.casefold():
        return {}
    return {"issue": issue, "suffix": suffix}


class RetryPrompt:
    """Keep the first prompt immutable. Revert a losing change instead of stacking tags."""
    def __init__(self, original, base, style, locked=False):
        self.original, self.base, self.style = original, base, style
        self.locked = locked
        self.adjustment = {}
        self.baseline = None

    def receipt(self):
        color = self.adjustment.get("issue") == "color"
        return {"retry_adjustment": self.adjustment or None, "color_retry": color,
                "color_suffix": self.adjustment["suffix"] if color else ""}

    def next_prompt(self, score, report):
        if self.adjustment:
            if score < self.baseline:
                self.adjustment = {}
                self.locked = True
        elif not self.locked:
            self.adjustment = retry_adjustment(self.original, self.base, self.style, report)
            self.baseline = score
        return self.original + self.adjustment.get("suffix", "")


def retry_fits(deadline, started):
    """Use the last attempt's wall time, including queue and checks."""
    now = time.monotonic()
    return deadline - now > now - started


def wait_for_images(read_history, pid, save_ids, deadline, *, strict_batch=False):
    """Poll only the accepted job. A dropped history response never resubmits it."""
    delay = 0.5
    while True:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise RuntimeError(f"等图超时 prompt_id={pid}，先核对队列和历史，勿重复提交。")
        try:
            history = read_history(f"/history/{pid}", timeout=min(10, remaining))
        except (OSError, RuntimeError, json.JSONDecodeError):
            time.sleep(min(2, max(0, deadline - time.monotonic())))
            continue
        entry = history.get(pid) or {}
        status = entry.get("status") or {}
        if status.get("status_str") == "error":
            raise RuntimeError("ComfyUI 执行失败：" + json.dumps(status, ensure_ascii=False)[:900])
        outputs = entry.get("outputs") or {}
        if strict_batch and any(len(outputs.get(k, {}).get("images") or []) != 1 for k in save_ids):
            if status.get("completed"):
                raise RuntimeError("试稿输出不完整，无法对应种子")
            time.sleep(min(delay, max(0, deadline - time.monotonic())))
            delay = min(delay * 2, 2)
            continue
        images = [img for key in save_ids for img in (outputs.get(key, {}).get("images") or [])]
        if images:
            return images, status
        if status.get("completed"):
            raise RuntimeError("ComfyUI 跑完了但没出图（SaveImage 没接上？）")
        time.sleep(min(delay, max(0, deadline - time.monotonic())))
        delay = min(delay * 2, 2)


def draw_seeds(args):
    seed = args.seed
    fixed = seed is not None and seed >= 0
    attempts = max(1, args.retry) if args.check and (not fixed or args.retry_on_quality_failure) else 1
    for i in range(attempts):
        if i or not fixed:
            prev = seed
            seed = random.randint(1, 2**31 - 1)
            if seed == prev:
                seed = seed % (2**31 - 1) + 1
        yield i + 1, attempts, seed


def history_timing(status, submitted_ms):
    # ComfyUI timestamps include model loading and saving. Not pure sampling time.
    times = {}
    for event in status.get("messages") or []:
        if not isinstance(event, (list, tuple)) or len(event) != 2 or not isinstance(event[1], dict):
            continue
        name, data = event
        if name in ("execution_start", "execution_success") and isinstance(data.get("timestamp"), int):
            times[name] = data["timestamp"]
    start, end = times.get("execution_start"), times.get("execution_success")
    if start is None or end is None or not submitted_ms <= start <= end:
        return {}
    return {"queueMs": start - submitted_ms, "executionMs": end - start}
