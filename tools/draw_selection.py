"""Compare candidates within one request. Identity and pose are advisory."""
import json
import time


def budget(args, server):
    from draw_jobs import load_jobs
    from draw_score import draft_budget, free_vram_mb
    jobs = load_jobs()
    recent = [(j['finished_at']-j['at'])/1000 for j in jobs[-100:]
              if j.get('engine') == 'hq2' and j.get('status') == 'done'
              and isinstance(j.get('finished_at'), int) and isinstance(j.get('at'), int)
              and not j.get('draft')]
    return draft_budget(args.draft_variants, args.deadline-time.monotonic(),
                        free_vram_mb(server), recent[-5:])


def _usable_identity_reference(report):
    """Return (score, backend) for a usable identity report; skip degraded fallbacks."""
    if not isinstance(report, dict):
        return None
    detector = report.get("detector")
    degraded = False
    if isinstance(detector, dict):
        # Current schema stores this under detector.face; older reports used detector directly.
        degraded = bool(detector.get("degraded"))
        face = detector.get("face")
        if isinstance(face, dict) and face.get("degraded"):
            degraded = True
    if degraded:
        return None
    value = report.get("identity")
    backend = report.get("backend")
    if type(value) not in (int, float) or not 0 <= value <= 1 or not backend:
        return None
    return value, backend


def evaluate(path, score, args):
    import draft_rank
    from qa import expected_faces
    people = expected_faces(path)
    row = draft_rank.evaluate(path, score, people=people, prompt=args.prompt)
    for key in ("path", "identity", "pose"):
        row.pop(key, None)
    row["seed"] = args.seed
    row["technical"] = score
    from art_quality import review_art
    row.update(review_art(path, getattr(args, "visual_target", "") or args.prompt, args.prompt, people))
    weights = []
    if args.rank_refs and people in (None, 1):
        import identity_check
        refs = []
        for ref in args.rank_refs:
            try:
                report = identity_check.evaluate(ref, path)
                usable = _usable_identity_reference(report)
                if usable is not None:
                    value, backend = usable
                    refs.append(dict(score=value, backend=backend))
            except Exception as exc:
                row["identity_error"] = str(exc)[:160]
        row["references"] = refs
        strong = [item["score"] for item in refs if item["backend"] != "classic_cv"]
        if strong:
            weights.append((.12, max(strong)))
    if args.pose_ref:
        import pose_local
        try:
            sim = pose_local.similarity(pose_local.detect(args.pose_ref), pose_local.detect(path))
            row["pose"] = sim
            if sim is not None:
                weights.append((.24, sim))
        except Exception as exc:
            row["pose_error"] = str(exc)[:160]
    row["base_total"] = row["total"]
    row["total"] = round(row["total"]*(1-sum(w for w,_ in weights)) +
                         sum(w*s*100 for w,s in weights), 3)
    return row


def ordered(variants):
    import draft_rank
    rows = [v["review"] for v in variants if v.get("review") is not None]
    if not rows:
        return []
    # A missing reference comparison must not give that candidate an advantage.
    if any("pose" in r and r.get("pose") is None or "pose_error" in r for r in rows) or any(
            "references" in r and not any(x["backend"] != "classic_cv" for x in r["references"])
            for r in rows):
        for row in rows:
            row["total"] = row["base_total"]
            row["partial_comparison"] = True
    # Mix only measurements available for every eligible candidate.
    pool = [r for r in rows if not r.get("reject")]
    for r in pool:
        r["total"] = r.setdefault("structural", r["total"])
    for field, fraction, low, span in (("aesthetic", .20, 3, 5), ("semantic", .25, .14, .24)):
        if not all(isinstance(r.get(field), (float, int)) for r in pool):
            continue
        for r in pool:
            value = max(0, min(100, 100*(r[field]-low)/span))
            r["total"] += fraction*(value-r["structural"])
    if all("penalty" in r.get("hands", {}) for r in pool):
        for r in pool:
            r["total"] -= min(5, max(0, r["hands"]["penalty"]*.5))
    for r in pool:
        r["total"] = round(max(0, r["total"]), 3)
    return [rows[i]["seed"] for i in draft_rank.rank(rows)]


def attempts(args, original, ranked):
    from draw_policy import draw_seeds
    # An internally selected seed does not imply the caller locked it.
    if original is None or original < 0:
        args.retry_on_quality_failure = True
    for step, count, seed in draw_seeds(args):
        if step > 1 and step <= len(ranked):
            seed = ranked[step-1]
        yield step, count, seed


def regions(raw, path):
    from PIL import Image
    with Image.open(path) as im:
        w,h = im.size
    rows = json.loads(raw)
    if not isinstance(rows,list) or not 1 <= len(rows) <= 4:
        raise ValueError("局修区域数量应为 1–4")
    for item in rows:
        if item["kind"] not in ("hand","face","clothes","background"):
            raise ValueError("未知局修类型")
        x,y,r,b = item["box"]
        if not all(type(v) is int for v in (x,y,r,b)) or not (0<=x<r<=w and 0<=y<b<=h):
            raise ValueError("局修区域超出成图范围")
    return rows
