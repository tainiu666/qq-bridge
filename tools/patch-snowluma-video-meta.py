# -*- coding: utf-8 -*-
"""给 SnowLuma 的 OneBot video 段补上 duration / width / height 透传。

为什么需要：
  SnowLuma 组视频消息时，loadThumb() 里 duration = element.duration || 1
  （抽帧失败时 width/height 还会退化成封面图尺寸）。而 OneBot 的 video 段
  fromSegment() 只映射 url 与 thumbUrl，三个字段被丢掉 —— 于是每条视频都以
  「1 秒」的元数据上传：手机 QQ 自己拉流解码首帧，照常显示；电脑 QQ 依赖服务端
  元数据画气泡与进度条，收到 1 秒的视频就画不出可用画面（气泡空白）。
  内部 element 的 video 类型本来就支持这三个字段，本补丁只补这一处映射。

用法：
  python tools/patch-snowluma-video-meta.py            # 打补丁（自动备份）
  python tools/patch-snowluma-video-meta.py --restore  # 还原
SnowLuma 升级后 index.mjs 会被覆盖，需要重新跑一次。
"""
import sys, os, shutil, datetime

TARGET = r'E:/SnowLuma/index.mjs'
if '--target' in sys.argv:
    TARGET = os.path.abspath(sys.argv[sys.argv.index('--target') + 1])
OLD = (
    '\t\t\t\tthumbUrl: data.thumb ? String(data.thumb) : void 0\n'
    '\t\t\t};'
)
NEW = (
    '\t\t\t\tthumbUrl: data.thumb ? String(data.thumb) : void 0,\n'
    '\t\t\t\t...(data.duration ? { duration: Number(data.duration) } : {}),\n'
    '\t\t\t\t...(data.width ? { width: Number(data.width) } : {}),\n'
    '\t\t\t\t...(data.height ? { height: Number(data.height) } : {})\n'
    '\t\t\t};'
)
MARK = 'data.duration ? { duration: Number(data.duration) }'

def main():
    if not os.path.exists(TARGET):
        print('找不到 ' + TARGET); return 1
    src = open(TARGET, 'r', encoding='utf-8').read()
    d = os.path.dirname(TARGET)
    if '--restore' in sys.argv:
        baks = sorted(f for f in os.listdir(d) if f.startswith('index.mjs.bak-videometa-'))
        if not baks:
            print('没有 videometa 备份可还原'); return 1
        shutil.copyfile(os.path.join(d, baks[-1]), TARGET)
        print('已还原: ' + baks[-1]); return 0
    if src.count(MARK) == 1:
        print('已经打过补丁了，无需重复'); return 0
    if src.count(OLD) != 1:
        print('目标片段找到 %d 处（应为 1），版本可能变了，请人工确认' % src.count(OLD)); return 2
    bak = TARGET + '.bak-videometa-' + datetime.datetime.now().strftime('%Y%m%d-%H%M%S')
    shutil.copyfile(TARGET, bak)
    open(TARGET, 'w', encoding='utf-8').write(src.replace(OLD, NEW))
    print('补丁完成，备份: ' + os.path.basename(bak)); return 0

if __name__ == '__main__':
    sys.exit(main())
