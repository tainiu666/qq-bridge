import sys
from PIL import Image, ImageChops
import numpy as np

bg = Image.open(r'E:\qq-bridge\state\browse-shots\piece-2.jpg').convert('RGB')
pc = Image.open(r'E:\qq-bridge\state\browse-shots\piece-3.png').convert('RGBA')
print('bg', bg.size, 'piece', pc.size)

a = np.array(pc)
alpha = a[:, :, 3]
print('alpha min/max/mean', alpha.min(), alpha.max(), round(float(alpha.mean()), 1))
ys, xs = np.where(alpha > 200)
print('alpha>200 bbox', xs.min(), ys.min(), xs.max(), ys.max(), 'count', len(xs))

bgarr = np.array(bg).astype(np.int16)
lum = bgarr.mean(axis=2)
print('bg lum min/max', lum.min(), lum.max())
# 暗区分布：找灰色空洞
grayish = (np.abs(bgarr[:,:,0]-bgarr[:,:,1])<10) & (np.abs(bgarr[:,:,1]-bgarr[:,:,2])<10)
print('grayish ratio', round(float(grayish.mean()),3))
vals, counts = np.unique(np.round(lum/10)*10, return_counts=True)
top = sorted(zip(counts, vals), reverse=True)[:8]
print('lum histogram top', [(int(v), int(c)) for c, v in top])

mask = (alpha > 200).astype(np.float32)
H, W = lum.shape
ph, pw = mask.shape
# 形状相关：用空洞亮度做匹配  得分 = 掩码内亮度均值 - 掩码外亮度均值（空洞应更暗）
best = []
for dy in range(0, H-ph+1, 1):
    for dx in range(0, W-pw+1, 1):
        patch = lum[dy:dy+ph, dx:dx+pw]
        inside = float((patch*mask).sum()/mask.sum())
        outside = float((patch*(1-mask)).sum()/(1-mask).sum())
        best.append((outside-inside, dx, dy, inside, outside))
best.sort(reverse=True)
print('\n[空洞暗度差] top10 (dy方向也扫):')
for b in best[:10]:
    print('  diff=%.1f dx=%d dy=%d in=%.0f out=%.0f' % b)
