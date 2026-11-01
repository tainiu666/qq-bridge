from PIL import Image
bg = Image.open(r'E:\qq-bridge\state\browse-shots\piece-2.jpg')
pc = Image.open(r'E:\qq-bridge\state\browse-shots\piece-3.png')
bg.crop((255, 40, 395, 175)).resize((560, 540), Image.NEAREST).save(r'E:\qq-bridge\state\browse-shots\zoom-left.png')
bg.crop((390, 40, 530, 175)).resize((560, 540), Image.NEAREST).save(r'E:\qq-bridge\state\browse-shots\zoom-right.png')
# 把 piece 叠在这两个位置各出一张：alpha 合成
for name, box in (('try-left', (270, 55, 380, 165)), ('try-right', (400, 55, 510, 165))):
    canvas = bg.copy()
    canvas.paste(pc, (box[0], box[1]), pc)
    canvas.crop((240, 30, 545, 200)).resize((915, 510), Image.NEAREST).save(r'E:\qq-bridge\state\browse-shots\%s.png' % name)
print('ok')
