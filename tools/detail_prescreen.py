#!/usr/bin/env python
"""细节预筛：用 YOLO 检测脸和手，给结构关做自动预检。

能自动抓的：多脸、缺脸、多手、缺手，以及手在画面里的位置（对应九宫格哪块）。
抓不到的：指头数量（需要手部关键点模型，本机未装），仍靠 audit_sheet 切块人眼。

必须在 ComfyUI 的 venv 里跑（有 torch + ultralytics + cv2）：
  F:/Comfy-Desktop/ComfyUI-Installs/ComfyUI/ComfyUI/.venv/Scripts/python.exe
"""
import argparse, json, os, sys
from PIL import Image, ImageDraw
from ultralytics import YOLO

BBOX = 'F:/Comfy-Desktop/ComfyUI-Installs/ComfyUI/ComfyUI/models/ultralytics/bbox'


def det(model, img_path, conf):
    m = YOLO(os.path.join(BBOX, model))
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
    ap.add_argument('--json', action='store_true')
    a = ap.parse_args()

    im = Image.open(a.image).convert('RGB')
    W, H = im.size
    faces = dedupe(det('face_yolov8m.pt', a.image, a.conf))
    raw_hands = det('hand_yolov8n.pt', a.image, a.conf)
    hands = dedupe([h for h in raw_hands if h['conf'] >= a.hand_conf])
    weak = [h for h in raw_hands if h['conf'] < a.hand_conf]

    flags = []
    if len(faces) == 0:
        flags.append('未检测到脸：可能糊脸/背面/被裁，也可能是二次元脸 YOLO 认不出（模型偏真实人脸）')
    if len(faces) >= 2:
        flags.append('检测到 %d 张脸：确认是否多人，单人图出现多脸=重画' % len(faces))
    if len(hands) == 0:
        flags.append('未检测到手：被遮挡/出框属正常；若该有手则可能糊成一块')
    if len(hands) >= 3:
        flags.append('检测到 %d 只手（置信度≥%.2f 且已去重）：疑似多手，重画'
                     % (len(hands), a.hand_conf))
    if weak:
        flags.append('另有 %d 个低置信度疑似手框（%s）已忽略：这类多半是手臂/膝盖/交叠误检，'
                     '不据此判多手' % (len(weak), '、'.join('%.2f' % w['conf'] for w in weak)))

    report = {'image': a.image, 'size': [W, H],
              'faces': [{**f, 'cell': cell_of(f['box'], W, H)} for f in faces],
              'hands': [{**h, 'cell': cell_of(h['box'], W, H)} for h in hands],
              'hands_weak': [{**h, 'cell': cell_of(h['box'], W, H)} for h in weak],
              'flags': flags,
              'note': '指头数量需人眼（无手部关键点模型）；本预筛只抓脸/手数量与位置'}

    if a.out:
        d = ImageDraw.Draw(im)
        for f in faces:
            d.rectangle(f['box'], outline=(0, 255, 0), width=6)
        for h in hands:
            d.rectangle(h['box'], outline=(255, 0, 0), width=6)
        im.save(a.out, quality=92)
        report['annotated'] = a.out

    if a.json:
        print(json.dumps(report, ensure_ascii=False))
    else:
        print('FACES=%d HANDS=%d' % (len(faces), len(hands)))
        for f in flags:
            print('  ! ' + f)
        print('  (绿框=脸, 红框=手; 指头仍要人眼看)')


if __name__ == '__main__':
    main()
