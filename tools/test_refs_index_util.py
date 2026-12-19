# -*- coding: utf-8 -*-
import os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from refs_index_util import search_text

item = {'n': 'full_single_P001_front', 'k': 'pose_full', 'c': '全身单人', 'v': 'front', 'vc': '正面', 'pal': [['red', 1, '红色']], 'tag': '红色'}
blob = search_text(item)
assert '全身单人' in blob, blob
assert '红色' in blob, blob
assert 'full_single_p001_front' in blob, blob
cached = dict(item, srch='自定义 检索 串')
assert search_text(cached) == '自定义 检索 串'
assert search_text({'nm': '侧坐・女孩坐', 'cls': '姿势', 'srch': ''}).find('侧坐') >= 0
print('refs search_text fallback ok')
