# -*- coding: utf-8 -*-
"""把 ai-pose-gallery-zh 的中文语义层并进 refs/wardrobe_index.json

数据来源（已 curl 到工作区临时文件）：
  refs/zh_source/pose_catalog.csv   ← skills/pose-reference-all/references/catalog.csv  (1439 条姿势)
  refs/zh_source/costume_zh.json  ← data/costume-zh.json                              (1440 套服装)
  refs/zh_source/portrait_zh.json ← data/portrait-zh.json                             (1466 位人像)

给每条 item 补：
  nm   中文名（姿势名称 / 服装名称 / 人像标题）
  cls  分类（侧坐・女孩坐 / 春季穿搭 / 正脸参考 …）
  sys  体系（全身单人・标准系 …，仅姿势）
  ang  角度中文（正面/斜侧/侧面/俯视/仰视，仅姿势）
  tg   标签数组（仅服装）
  en   英文关键词（仅服装）
  hair 发长（仅人像）
  sty  发型名称（仅人像）
  srch 小写检索串（三个库都生成，供 refs.py -q 用）
"""
import csv, json, sys, io

sys.stdout.reconfigure(encoding='utf-8')
ROOT = 'E:/qq-bridge/refs/wardrobe_index.json'

# ---------- 1. 姿势 ----------
pose = {}
with open('E:/qq-bridge/refs/zh_source/pose_catalog.csv', encoding='utf-8-sig', newline='') as f:
    for row in csv.DictReader(f):
        pose[row['id']] = (row['姿势名称'], row['分类'], row['体系'], row['角度'])

# ---------- 2. 服装 ----------
costume = {}
for it in json.load(open('E:/qq-bridge/refs/zh_source/costume_zh.json', encoding='utf-8')):
    costume[it['id']] = (it.get('服装名称', ''), it.get('分类', ''),
                         it.get('标签') or [], it.get('关键词', ''))

# ---------- 3. 人像 ----------
portrait = {}
for it in json.load(open('E:/qq-bridge/refs/zh_source/portrait_zh.json', encoding='utf-8')):
    portrait[it['id']] = (it.get('标题', ''), it.get('发长', ''),
                          it.get('发型名称', ''), it.get('分区', ''))

# ---------- 4. 合并 ----------
doc = json.load(open(ROOT, encoding='utf-8'))
hit = {'pose': 0, 'costume': 0, 'portrait': 0, 'miss': 0}
miss_names = []

for it in doc['items']:
    n, k = it['n'], it['k']
    if n in pose:
        nm, cls, sys_, ang = pose[n]
        it.update(nm=nm, cls=cls, sys=sys_, ang=ang,
                  srch=f"{n} {nm} {cls} {sys_} {ang}".lower())
        hit['pose'] += 1
    elif n in costume:
        nm, cls, tg, en = costume[n]
        it.update(nm=nm, cls=cls, tg=tg, en=en,
                  srch=f"{n} {nm} {cls} {' '.join(tg)} {en}".lower())
        hit['costume'] += 1
    elif n in portrait:
        nm, hair, sty, sec = portrait[n]
        it.update(nm=nm, cls=sec, hair=hair, sty=sty,
                  srch=f"{n} {nm} {sec} {hair} {sty}".lower())
        hit['portrait'] += 1
    else:
        hit['miss'] += 1
        if len(miss_names) < 12:
            miss_names.append(f'{k}:{n}')

doc['zh_source'] = 'anhao/ai-pose-gallery-zh (MIT 代码 / 图片版权归 ギア @giaaibusi)'
json.dump(doc, open(ROOT, 'w', encoding='utf-8'), ensure_ascii=False)
print('合并结果:', hit)
print('漏掉样本:', miss_names)
print('索引大小:', round(len(open(ROOT, encoding='utf-8').read()) / 1024), 'KB')

# ---------- 5. 抽查 ----------
for want in ('full_single_P026_front', 'pair60_P001_front', 'AUT-0029'):
    for it in doc['items']:
        if it['n'] == want:
            print(f"  {want:24s} → {it.get('nm','?')}  [{it.get('cls','?')}]")
            break
