#!/usr/bin/env python
"""细节预筛：用 YOLO 检测脸和手，给结构关做自动预检。

能自动抓的：多脸、缺脸、多手、缺手，以及手在画面里的位置（对应九宫格哪块）。
抓不到的：指头数量（需要手部关键点模型，本机未装），仍靠 audit_sheet 切块人眼。

必须在 ComfyUI 的 venv 里跑（有 torch + ultralytics + cv2）：
  F:/Comfy-Desktop/ComfyUI-Installs/ComfyUI/ComfyUI/.venv/Scripts/python.exe

2026-12-20 常驻 worker 化：
  - 模型按文件名缓存到模块级，一个进程只加载一次；
  - 检测主流程抽成可 import 调用的 run()，CLI 与 qa_worker 共用同一套 JSON 结构；
  - 检测加锁串行，避免 HTTP 工作线程并发调 YOLO 出问题。
"""
import argparse, json, os, sys, threading

BBOX = (os.environ.get("QQB_QA_BBOX")
        or 'F:/Comfy-Desktop/ComfyUI-Installs/ComfyUI/ComfyUI/models/ultralytics/bbox')

# 模型缓存：按模型文件名存已加载的 YOLO 实例（同一进程只 load 一次）。
_MODELS = {}
# YOLO 的 load/predict 不是线程安全的；检测串行执行。
_LOCK = threading.RLock()


def load_model(model):
    """取已缓存的 YOLO 实例，第一次调用时才加载（ultralytics 延迟导入，离线单测不碰 torch）。"""
    with _LOCK:
        m = _MODELS.get(model)
        if m is None:
            from ultralytics import YOLO
            m = YOLO(os.path.join(BBOX, model))
            _MODELS[model] = m
        return m


def cached_models():
    """当前进程已缓存的模型名列表（给 /health 观测用）。"""
    with _LOCK:
        return list(_MODELS.keys())


def clear_models():
    """清空缓存（测试/换模型目录时用）。"""
    with _LOCK:
        _MODELS.clear()


def det(model, img_path, conf):
    with _LOCK:
        m = load_model(model)
        res = m.predict(img_path, conf=conf, verbose=False)
        out = []
        if res:
            r = res[0]
            if r.boxes is not None:
                for b in r.boxes:
                    x1, y1, x2, y2 = [float(v) for v in b.xyxy[0].tolist()]
                    out.append({'box': [round(x1), round(y1), round(x2), round(y2)],
                                'conf': round(float(b.conf[0]), 3)})
        return out


def iou(a, b):
    """两个框的交并比。"""
    ax1, ay1, ax2, ay2 = a
    bx1, by1, bx2, by2 = b
    ix1, iy1 = max(ax1, bx1), max(ay1, by1)
    ix2, iy2 = min(ax2, bx2), min(ay2, by2)
    iw, ih = max(0.0, ix2 - ix1), max(0.0, iy2 - iy1)
    inter = iw * ih
    if not inter:
        return 0.0
    ua = (ax2 - ax1) * (ay2 - ay1) + (bx2 - bx1) * (by2 - by1) - inter
    return inter / ua if ua else 0.0


def dedupe(boxes, thr=0.5):
    """同一只手常被重复框出来（双手交叠、手贴胸）；按 IoU 合并，留置信度高的。"""
    keep = []
    for b in sorted(boxes, key=lambda z: -z['conf']):
        if all(iou(b['box'], k['box']) < thr for k in keep):
            keep.append(b)
    return keep


def cell_of(box, W, H):
    cx = (box[0] + box[2]) / 2 / W
    cy = (box[1] + box[3]) / 2 / H
    return '%d%d' % (min(2, int(cx * 3)), min(2, int(cy * 3)))


def hand_policy(want_faces=None, want_hands=0):
    """返回 (手数上限, 是否明确多人)。

    显式 --hands 优先；否则明确多人用 人数×2，未知人数/单人保持 2。
    未知人数时绝不能用检测到的脸数来放宽上限。
    """
    try:
        explicit = int(want_hands or 0)
    except (TypeError, ValueError):
        explicit = 0
    multi = isinstance(want_faces, int) and not isinstance(want_faces, bool) and want_faces > 1
    if explicit > 0:
        return explicit, multi
    return (want_faces * 2 if multi else 2), multi


def build_flags(faces_count, hands_count, weak, hand_conf, want_faces=None, want_hands=0):
    """按与总检相同的人数/手数约定生成提示，不再越权写「重画」结论。"""
    flags = []
    if faces_count == 0:
        flags.append('未检测到脸：可能糊脸/背面/被裁，也可能是二次元脸 YOLO 认不出（模型偏真实人脸）')
    if faces_count >= 2:
        if want_faces is None:
            flags.append('检测到 %d 张脸：提示词没说人数，先确认是双人/合照还是多脸（不据此硬判多脸）' % faces_count)
        elif want_faces == 0:
            flags.append('检测到 %d 张脸：未设人数上限，仅提示，由人眼确认' % faces_count)
        elif faces_count > want_faces:
            flags.append('检测到 %d 张脸，多于约定人数 %d：疑似多脸（裁切/特写构图按总检只提示核实）'
                         % (faces_count, want_faces))
    hand_limit, multi_people = hand_policy(want_faces, want_hands)
    if hands_count == 0:
        flags.append('未检测到手：被遮挡/出框属正常；若该有手则可能糊成一块')
    if hands_count >= 3:
        base = '检测到 %d 只手（置信度≥%.2f 且已去重）' % (hands_count, hand_conf)
        if hands_count > hand_limit:
            flags.append(base + '：超过上限 %d，疑似多手' % hand_limit)
        elif multi_people and hands_count > 2:
            flags.append(base + '：超过 2 只但未超上限 %d，明确多人需人眼核实每只手归属' % hand_limit)
        else:
            flags.append(base + '：未超过约定上限 %d，仍需人眼核实归属/指头' % hand_limit)
    weak_confs = []
    for w in weak or []:
        try:
            weak_confs.append(float(w.get('conf') if isinstance(w, dict) else w))
        except (TypeError, ValueError):
            continue
    if weak_confs:
        flags.append('另有 %d 个低置信度疑似手框（%s）已忽略：这类多半是手臂/膝盖/交叠误检，'
                     '不据此判多手' % (len(weak_confs), '、'.join('%.2f' % v for v in weak_confs)))
    return flags


def run(image, out=None, conf=0.35, hand_conf=0.5, faces=None, hands=0):
    """检测主流程：返回与 CLI --json 完全相同的 report 字典（annotated 仅在 out 给出时存在）。"""
    from PIL import Image, ImageDraw
    im = Image.open(image).convert('RGB')
    W, H = im.size
    det_faces = dedupe(det('face_yolov8m.pt', image, conf))
    raw_hands = det('hand_yolov8n.pt', image, conf)
    det_hands = dedupe([h for h in raw_hands if h['conf'] >= hand_conf])
    weak = [h for h in raw_hands if h['conf'] < hand_conf]

    flags = build_flags(len(det_faces), len(det_hands), weak, hand_conf,
                        want_faces=faces, want_hands=hands)

    report = {'image': image, 'size': [W, H],
              'faces': [{**f, 'cell': cell_of(f['box'], W, H)} for f in det_faces],
              'hands': [{**h, 'cell': cell_of(h['box'], W, H)} for h in det_hands],
              'hands_weak': [{**h, 'cell': cell_of(h['box'], W, H)} for h in weak],
              'flags': flags,
              'note': '指头数量需人眼（无手部关键点模型）；本预筛只抓脸/手数量与位置'}

    if out:
        d = ImageDraw.Draw(im)
        for f in det_faces:
            d.rectangle(f['box'], outline=(0, 255, 0), width=6)
        for h in det_hands:
            d.rectangle(h['box'], outline=(255, 0, 0), width=6)
        im.save(out, quality=92)
        report['annotated'] = out
    return report


def main():
    for s in (sys.stdout, sys.stderr):
        try: s.reconfigure(encoding='utf-8')
        except Exception: pass
    ap = argparse.ArgumentParser()
    ap.add_argument('image')
    ap.add_argument('--out', help='标注图输出 jpg')
    ap.add_argument('--conf', type=float, default=0.35)
    ap.add_argument('--hand-conf', type=float, default=0.5,
                    help='手部专用置信度门槛。手模型在手臂/膝盖/交叠处会出 0.3-0.5 的假框，'
                         '低于此值只当作误检忽略，不据此判多手（2026-12-05 放宽）')
    ap.add_argument('--faces', type=int, default=None,
                    help='总检传入的明确人数：不填=未知（不按检测到的脸放宽手数上限）；0=不检查人数')
    ap.add_argument('--hands', type=int, default=0,
                    help='显式手数上限，优先于人数×2默认值；0=未指定')
    ap.add_argument('--json', action='store_true')
    a = ap.parse_args()

    report = run(a.image, out=a.out, conf=a.conf, hand_conf=a.hand_conf,
                 faces=a.faces, hands=a.hands)

    if a.json:
        print(json.dumps(report, ensure_ascii=False))
    else:
        print('FACES=%d HANDS=%d' % (len(report['faces']), len(report['hands'])))
        for f in report['flags']:
            print('  ! ' + f)
        print('  (绿框=脸, 红框=手; 指头仍要人眼看)')


if __name__ == '__main__':
    main()
