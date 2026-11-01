import numpy as np
from PIL import Image, ImageDraw

bg = Image.open(r'E:\qq-bridge\state\browse-shots\piece-2.jpg').convert('RGB')
pc = Image.open(r'E:\qq-bridge\state\browse-shots\piece-3.png').convert('RGBA')
b = np.array(bg).astype(np.float32)
p = np.array(pc).astype(np.float32)
alpha = p[:, :, 3]
mask = alpha > 200

print('scanline y=100, x=260..390')
for x in range(260, 392, 8):
    print(x, b[100, x].round(0))
print('scanline y=100, x=395..520')
for x in range(395, 520, 8):
    print(x, b[100, x].round(0))
print('piece row y=50 (alpha), x=0..110 step 6:')
print([(x, int(alpha[50, x]), int(p[50, x, 0])) for x in range(0, 110, 6)])

ph, pw = mask.shape
H, W = b.shape[:2]
# 假设：洞 = piece 内容被压暗。对每个位置做逐通道线性拟合 bg = a*piece + c，取残差最小
best = []
pm = p[:, :, :3]
for dy in range(0, H-ph+1, 1):
    for dx in range(0, W-pw+1, 1):
        patch = b[dy:dy+ph, dx:dx+pw]
        tot = 0.0
        for ch in range(3):
            xv = pm[:, :, ch][mask]
            yv = patch[:, :, ch][mask]
            if xv.std() < 1e-3:
                tot += float(np.abs(yv - xv).mean()); continue
            A = np.vstack([xv, np.ones_like(xv)]).T
            coef, *_ = np.linalg.lstsq(A, yv, rcond=None)
            pred = A @ coef
            tot += float(np.abs(yv - pred).mean())
        best.append((tot, dx, dy))
best.sort()
print('\n[线性拟合残差] top8 (越小越好):')
for r in best[:8]:
    print('  resid=%.2f dx=%d dy=%d' % r)
