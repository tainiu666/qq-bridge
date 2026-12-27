# 本地模型与 LoRA 目录说明

本文件只说明当前的事实来源和刷新方式，不保存某台机器上的模型数量、容量或绝对路径快照。

## 事实来源

- ComfyUI 实际读取的模型根目录由本机 ComfyUI 配置决定。
- LoRA 的角色、底座、触发词和推荐权重以 `tools/lora_sync.py`、`tools/lora_organize.py` 生成的索引，以及 `comfy_catalog(kind="lora")` 返回为准。
- 参考图库索引以 `refs/wardrobe_index.json`、`refs/pose_tags.json` 和 `tools/refs.py` 查询结果为准。
- 运行期不要根据旧文档中的数量判断模型是否存在。

## 刷新模型和 LoRA 索引

```powershell
$PY tools/lora_sync.py --civitai
$PY tools/lora_organize.py --apply
$PY tools/refs_watch.py --once
```

LoRA 目录变更后先同步，再整理。不要把模型文件、缓存、索引产物或本机绝对路径提交到仓库。

## 选择底模

- 光辉二次元文生图默认使用 `waiIllustriousSDXL_v170`，具体文件名由工具选择。
- 千问图生图和写实编辑默认使用 `qwen21`。
- LoRA 必须与底座匹配，提交前由 `guard_lora_base` 和 `guard_graph_loras` 检查。
- 角色触发词以当前目录和运行期目录查询结果为准，缺少角色词时不要拿通用外观词替代。

详细参数见 [SDXL 画图](DRAW-SDXL.md)、[千问写实](DRAW-QWEN21.md) 和 [参考图库](DRAW-REFS.md)。
