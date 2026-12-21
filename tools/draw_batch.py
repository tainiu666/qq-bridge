"""Share conditioning while preserving independent, batch-size-one samplers."""
from copy import deepcopy
from threading import Thread


def expand(graph, save, seeds):
    decode = graph[save]["inputs"]["images"][0]
    sampler = graph[decode]["inputs"]["samples"][0]
    chain = (sampler, decode, save)
    if [graph[k]["class_type"] for k in chain] != ["KSampler", "VAEDecode", "SaveImage"]:
        raise ValueError("Unexpected draft graph")
    if graph[sampler]["inputs"]["seed"] != seeds[0]:
        raise ValueError("Draft seed mismatch")
    saves = [save]
    for i, seed in enumerate(seeds[1:], 1):
        k, d, out = (str(len(graph)+n) for n in (1, 2, 3))
        graph[k], graph[d], graph[out] = (deepcopy(graph[x]) for x in chain)
        graph[k]["inputs"]["seed"] = seed
        graph[d]["inputs"]["samples"] = [k, 0]
        graph[out]["inputs"]["images"] = [d, 0]
        graph[out]["inputs"]["filename_prefix"] += "_v%d" % (i+1)
        saves.append(out)
    return saves


def warm_cpu(plan):
    def load():
        try:
            import art_quality
            art_quality.backend()
            import pose_local
            pose_local._model()
            import mediapipe
            plan["cpu_ready"] = True
        except Exception:
            plan["cpu_ready"] = False  # Normal review retries its own imports.
    if plan["allow_overlap"]:
        worker = Thread(target=load, daemon=True)
        try:
            worker.start()
        except RuntimeError:
            plan["cpu_ready"] = False
            return None
        return worker
