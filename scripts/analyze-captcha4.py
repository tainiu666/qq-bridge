import numpy as np
from PIL import Image

bg = Image.open(r'E:\qq-bridge\state\browse-shots\piece-2.jpg').convert('RGB')
pc = Image.open(r'E:\qq-bridge\state\browse-shots\piece-3.png').convert('RGBA')
b = np.array(bg).astype(np.float32)
p = np.array(pc).astype(np.float32)
alpha = (p[:, :, 3] > 200).astype(np.float32)
lum = b.mean(axis=2)

# 局部背景亮度 = 大半径均值（box blur），阴影 = 比局部背景明显暗
from PIL import ImageFilter
blur = np.array(bg.convert('L').filter(ImageFilter.GaussianBlur(25))).astype(np.float32)
shadow = np.clip((blur - lum - 12) / 40.0, 0, 1)

ph, pw = alpha.shape
H, W = lum.shape
# 粗扫：1/3 下采样
f = 3
def down(a, f, fn=np.max):
    h, w = a.shape
    h2, w2 = h // f * f, w // f * f
    return fn(a[:h2, :w2].reshape(h2 // f, f, w2 // f, f), axis=(1, 3))
S = down(shadow, f)
A = down(alpha, f, np.mean)
sh, sw = S.shape
ph2, pw2 = A.shape
scores = []
for dy in range(sh - ph2 + 1):
    for dx in range(sw - pw2 + 1):
        patch = S[dy:dy + ph2, dx:dx + pw2]
        inside = float((patch * A).sum())
        cov = float(A.sum())
        # 惩罚：阴影落在拼图掩码外的量
        outside = float((patch * (1 - A)).sum())
        iou_like = inside / (cov + outside + 1e-6)
        scores.append((iou_like, dx * f, dy * f))
scores.sort(reverse=True)
print('top coarse:')
for s in scores[:10]:
    print('  %.3f dx=%d dy=%d' % s)
