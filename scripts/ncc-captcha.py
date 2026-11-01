# 内容相关（加权 NCC）：缺口如果是「拼图内容被压暗」，原图里就能靠图案对上。
# 用边缘加权避免平坦区域退化解。
import sys
import numpy as np
from PIL import Image, ImageFilter

bg_p = sys.argv[1] if len(sys.argv) > 1 else 'state/browse-shots/g-bg.jpg'
pc_p = sys.argv[2] if len(sys.argv) > 2 else 'state/browse-shots/g-piece.png'

bg = Image.open(bg_p).convert('RGB')
pc = Image.open(pc_p).convert('RGBA')
print('bg', bg.size, 'piece', pc.size)

bw, bh = bg.size
pw, ph = pc.size
# 缩小拼图块到和背景同一比例的尺寸？背景 552x344 显示 340x212；拼图 110x110 显示 68x68。
# 两者 natural 与 display 比例一致（0.6159 vs 0.6182），直接按 natural 对齐即可。

def lum(img):
    a = np.asarray(img.convert('L'), dtype=np.float32)
    return a

L = lum(bg)
P = np.asarray(pc, dtype=np.float32)
alpha = P[:, :, 3]
mask = alpha > 200
print('mask px', int(mask.sum()))

Pl = np.asarray(Image.fromarray(P[:, :, :3].astype(np.uint8)).convert('L'), dtype=np.float32)

# 边缘权重：拼图块的梯度越强越可信
gx = np.abs(np.diff(Pl, axis=1, prepend=Pl[:, :1]))
gy = np.abs(np.diff(Pl, axis=0, prepend=Pl[:1, :]))
G = gx + gy
G = np.asarray(Image.fromarray(np.clip(G, 0, 255).astype(np.uint8)).filter(ImageFilter.GaussianBlur(2)), dtype=np.float32)
W = (1.0 + 3.0 * (G / max(1.0, G.max()))) * mask
Wsum = float(W.sum())

mi = mask
Pv = Pl[mi]
Wv = W[mi]
Pw = Pv * Wv
Pww = float((Pv * Pv * Wv).sum())
Pm = float(Pv.sum() * 0)  # placeholder

results = []
for v in range(0, bh - ph + 1, 1):
    for u in range(0, bw - pw + 1, 1):
        Yv = L[v:v + ph, u:u + pw][mi]
        # 加权 Pearson
        sw = Wsum
        sy = float((Yv * Wv).sum())
        syy = float((Yv * Yv * Wv).sum())
        sxy = float((Yv * Pw).sum())
        varY = syy - sy * sy / sw
        varP = Pww - (float(Pv.sum() * 0) + float((Pv * Wv).sum()) ** 2 / sw)
        if varY <= 1e-6 or varP <= 1e-6:
            continue
        cov = sxy - sy * float((Pv * Wv).sum()) / sw
        r = cov / (varY ** 0.5 * varP ** 0.5)
        results.append((r, u, v))

results.sort(reverse=True)
print('top 10 NCC:')
for r, u, v in results[:10]:
    print('  ncc=%.4f dx=%d dy=%d  -> css x=%.1f' % (r, u, v, 20 + u * 340.0 / bw))

neg = sorted(results)[:5]
print('bottom 5 (负相关，可能是「压暗=反相」):')
for r, u, v in neg:
    print('  ncc=%.4f dx=%d dy=%d' % (r, u, v))
