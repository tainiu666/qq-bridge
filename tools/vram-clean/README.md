# VRAM Clean · 显存管家

8 GB 卡玩 3A 前，把桌面那堆东西吃掉的显存收回来。

- 图形界面：双击桌面 **显存管家**（或本目录 `显存管家.vbs`），无黑框，开箱即用
- 命令行：`vram-clean.ps1`（同目录 `清理显存.cmd` 是纯 ASCII 的菜单版入口）

---

## 一、图形界面（推荐）

![界面](shot.png)

顶部是实时显存条（3 秒刷新，超 60% 转黄、超 85% 转红）。中间是所有进程的显存占用，
左边打勾，下面按钮执行。日志区显示每一步做了什么。

| 按钮 | 干什么 | 代价 |
|---|---|---|
| **关闭勾选的程序** | 关掉你勾上的那些（保留名单里的自动跳过） | 无，重开即可 |
| **关闭全部可关** | 一次性关掉清单里所有"可关"程序，会先弹确认 | 无 |
| **卸载模型缓存** | 请求 ComfyUI（127.0.0.1:8188）卸模型、清缓存 | 无，下次跑图自动重载 |
| **重启桌面合成器** | 结束 dwm.exe 让系统重建，桌面那 300~500 MB 常驻显存掉下来 | 屏幕黑闪 1~2 秒 |
| **彻底清空显存** | 禁用再启用显卡适配器，把驱动持有的显存块整块丢掉 | 黑屏 3~5 秒，浏览器/QQ 会掉一次 GPU 上下文后自愈 |
| **刷新** | 重新读一遍进程表 | 无 |
| **加入保留 / 移出保留** | 勾上某程序 → 加入保留，以后任何"关闭"动作都不动它 | 写 `vram-keep.txt` |
| **打开名单** | 记事本打开 `vram-keep.txt` | 无 |

**"彻底清空"要管理员权限**：界面会弹窗问你要不要用管理员身份重开自己，点是就行。
其余功能普通权限就能用。

进程表里的颜色含义：蓝色 `可关` / 紫色 `在保留名单里` / 灰色 `系统 / 驱动，不关`（复选框是灰的，点不动）。
底部灰色那行（比如 `NVIDIA Overlay 上报 3,729 MB`）是驱动计数器抽风，比整卡已用还大，
工具会识别出来标成"驱动计数异常，已跳过"，不计入可回收量。

---

## 二、命令行

```powershell
.\vram-clean.ps1                      # 只读报告，不动任何东西
.\vram-clean.ps1 -Pick                # 列清单，输编号挑着关
.\vram-clean.ps1 -CloseSafe           # 只打印计划（安全）
.\vram-clean.ps1 -CloseSafe -Force    # 真的全关
.\vram-clean.ps1 -Close chrome,qq     # 指定关
.\vram-clean.ps1 -Free                # 只让 ComfyUI 卸模型
.\vram-clean.ps1 -RestartDwm          # 重启桌面合成器
.\vram-clean.ps1 -Purge -Elevate      # 重置显示适配器（会自己提权）
.\vram-clean.ps1 -Watch 30            # 盯 30 秒，2 秒一条
.\vram-clean.ps1 -Purge -Force -Run "D:\Games\xxx\xxx.exe"   # 清完直接开游戏
.\vram-clean.ps1 -KeepAdd chrome,qq   # 加进保留名单
.\vram-clean.ps1 -List                # 看黑白名单
```

---

## 三、实测数据（RTX 3070 Laptop 8 GB，驱动 617.42）

| 操作 | 前 | 后 | 释放 |
|---|---|---|---|
| 基线（开着浏览器/QQ/壁纸引擎） | ~2500 MB | — | — |
| `-RestartDwm` | 2558 MB | 2082 MB | **476 MB** |
| `-Purge -Force` | 1921 MB | 247 MB | **1674 MB** |
| 之后按需重分配 | — | 633~770 MB | — |

基线里是谁在吃：`dwm` 1.2 GB、`explorer` 300 MB、`QQ` 200 MB、`chrome` 200 MB、
`wallpaper64` 163 MB、`steamwebhelper` 152 MB、`NVIDIA Overlay` 130~550 MB。

**结论**：8 GB 卡桌面常驻 2~3 GB 是 Windows 的正常状态，不是泄漏。
单关程序只能捞回几百 MB；要真的"清空"，只有重置适配器一条路（`-Purge`）。
进游戏前跑一次 `-Purge -Force -Run "游戏路径"` 最省事。

---

## 四、原理

- 显存查询：`nvidia-smi --query-gpu=memory.used,memory.total`（没有 nvidia-smi 时退化到 WMI）
- 逐进程显存：性能计数器 `\GPU Process Memory(*)\Dedicated Usage`，实例名里的 `pid_NNNN` 就是进程
- 重置适配器：`Disable-PnpDevice` → 3 秒 → `Enable-PnpDevice`，
  另外起一个 20 秒后强制重新启用的兜底进程，防止中途出错把屏幕留在黑屏
- 关程序：先 `CloseMainWindow`（等同点右上角 X），6 秒没退才 `Stop-Process -Force`
- 永远不会被关的：`dwm` `csrss` `winlogon` `lsass` `svchost` `explorer` `nvcontainer`
  `nvdisplay.container` `nvspcaps64` 以及当前宿主 `DeepSeek Harness` / `powershell`（写死在 `vram-lib.ps1` 的 `$Blocked`）

## 五、保留名单 `vram-keep.txt`

一行一个进程名（不分大小写，`#` 开头是注释）。写进去的进程任何关闭动作都不碰，
界面里标成紫色"在保留名单里"。改完点"刷新"生效，不用重启工具。

---

## 六、文件

| 文件 | 作用 |
|---|---|
| `显存管家.vbs` | 图形界面启动器（无控制台窗口） |
| `vram-gui.ps1` | 图形界面（WPF，.NET 自带，不装任何东西） |
| `vram-lib.ps1` | 逻辑层：查询 + 关闭 + 重置，CLI 和 GUI 共用同一套 |
| `vram-clean.ps1` | 命令行入口 |
| `清理显存.cmd` | 纯 ASCII 菜单版入口（双击也行） |
| `vram-keep.txt` | 保留名单 |

## 七、说明

- 需要 PowerShell 5.1（Win10/11 自带）和 .NET Framework 4.x，没有第三方依赖
- `.ps1` 存成 UTF-8 **带 BOM**；改文件时别用会吃掉 BOM 的编辑器，否则 PowerShell 5.1 会按 GBK 读成乱码并报语法错
- 重置适配器偶尔会让某个全屏游戏黑一下，正在玩的游戏先退掉再点"彻底清空"
