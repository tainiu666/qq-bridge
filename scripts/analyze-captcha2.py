import numpy as np
from PIL import Image, ImageDraw

bg = Image.open(r'E:\qq-bridge\state\browse-shots\piece-2.jpg').convert('RGB')
pc = Image.open(r'E:\qq-bridge\state\browse-shots\piece-3.png').convert('RGBA')
b = np.array(bg).astype(np.int16)
p = np.array(pc)
alpha = p[:, :, 3]

# 取样洞内像素
print('sample(300,100)', b[100, 300], 'sample(430,100)', b[100, 430])
print('sample(320,150)', b[150, 320], 'sample(450,150)', b[150, 450])

# 判断空洞颜色是否接近均匀灰
def region_stats(x0,y0,x1,y1):
    reg = b[y0:y1, x0:x1].reshape(-1,3)
    return reg.mean(axis=0).round(1), reg.std(axis=0).round(1)
print('left heart box', region_stats(280,70,370,150))
print('right heart box', region_stats(410,70,500,150))

# 以 piece alpha 的软边为权重，计算「洞=灰」匹配：掩码内非灰程度越低越好
mask = (alpha > 128).astype(np.float32)
ph, pw = mask.shape
H, W = b.shape[:2]
# 灰判定：三通道接近且落在中间灰区间
mx = b.max(axis=2); mn = b.min(axis=2)
flatgray = ((mx - mn) < 18) & (mn > 70) & (mx < 190)
fg = flatgray.astype(np.float32)
res = []
for dy in range(0, H-ph+1):
    for dx in range(0, W-pw+1):
        patch = fg[dy:dy+ph, dx:dx+pw]
        inside = float((patch*mask).sum()/mask.sum())
        outside = float(((1-patch)*(1-mask)).sum()/(1-mask).sum())
        score = inside - outside   # 掩码内应当是灰、掩码外不应是灰
        res.append((score, dx, dy, inside, outside))
res.sort(reverse=True)
print('\n[形状+灰洞匹配] top12:')
for r in res[:12]:
    print('  score=%.3f dx=%d dy=%d in=%.2f out=%.2f' % r)

# 两个洞的候选，各自取局部最优，比较 IoU
def iou(dx, dy):
    patch = flatgray[dy:dy+ph, dx:dx+pw]
    inter = float(((patch>0)&(mask>0.5)).sum())
    uni = float(((patch>0)|(mask>0.5)).sum())
    return inter/uni if uni else 0
seen=[]
for r in res:
    if any(abs(r[1]-s[0])<60 and abs(r[2]-s[1])<60 for s in seen): continue
    seen.append((r[1], r[2]))
    print('候选 dx=%d dy=%d score=%.3f IoU=%.3f' % (r[1], r[2], r[0], iou(r[1], r[2])))
    if len(seen)>=4: break

# 画对照图：把 piece 贴到最佳位置
best = res[0]
canvas = bg.copy()
piece_rgba = pc
canvas.paste(piece_rgba, (best[1], best[2]), piece_rgba)
d = ImageDraw.Draw(canvas)
for r in res[:1]:
    d.rectangle([r[1], r[2], r[1]+pw, r[2]+ph], outline=(255,0,0), width=2)
canvas.save(r'E:\qq-bridge\state\browse-shots\match-best.png')
print('saved match-best.png', best)

# 也画两块候选
c2 = bg.copy()
d2 = ImageDraw.Draw(c2)
colors = [(255,0,0),(0,255,0),(0,128,255),(255,0,255)]
for i,(dx,dy) in enumerate(seen[:4]):
    d2.rectangle([dx, dy, dx+pw, dy+ph], outline=colors[i], width=2)
    d2.text((dx+3, dy+3), str(i), fill=colors[i])
c2.save(r'E:\qq-bridge\state\browse-shots\match-cands.png')
print('saved match-cands.png', seen[:4])
