# Rust 群聊计算内核

桥接在启动时读取 `native/chat-core/target/chat.wasm`。每个 Node 实例持有一份无外部导入的 WebAssembly 模块。Rust 只处理当前调用提供的整数序列，不持有跨群历史索引，不发消息，不连接 DSH。桥接继续负责会话隔离、权限、消息对象、已读状态写入、撤回、重试和回执结算。

| 方向 | 内核 | 调用点 |
|---|---|---|
| 群聊上下文 | context | 发送前筛选未展示、可补读的更新，按原队列顺序返回下标。由 JS 继续判定更新语义和是否拦截 |
| 群聊上下文 | threads | 对有效引用和话题链做双向图遍历，缺失节点不连通。换题与发言人判断沿用原策略 |
| 消息历史 | history | 首条与末条命中、引用与消息详情、快照批量查询、未读游标分页和本人发言。连续尾页仍直接切片 |
| 消息历史 | receipts | 合并已展示序号，计算不会越过未读缺口的水位。近端使用位图，远端保留完整安全整数 |
| 文本匹配 | keywords | 按关键词配置顺序命中，短 ASCII 关键词要求完整词边界，保留 UTF-16 子串语义 |
| 文本匹配 | topics | 对清洗后的文本匹配汉字二元组和英文数字词，跳过双停用字。Unicode 分类、大小写及补充话题正则仍由 JS 处理 |

## 构建及验证

构建产物位于忽略目录。换机器或更新 Rust 源码后需要重新构建。标准工具链通过 rustup 安装目标，独立工具链也可用 `QQB_WASM_SYSROOT` 指向匹配编译器版本的 wasm32 标准库根目录。

```powershell
rustup target add wasm32-unknown-unknown
node scripts/build-chat-core.mjs
$env:QQ_BRIDGE_TEST_LIVE='0'
$env:QQB_REQUIRE_RUST='1'
foreach ($mode in 'auto','native','shadow','js') {
  $env:QQB_CHAT_CORE=$mode
  node --test scripts/test-rust-chat-kernels.mjs scripts/test-rust-chat.mjs scripts/test-context-integration.mjs
  node scripts/bench-chat-core.mjs
}
```

以上命令仅用于单独的验证终端。最后一次循环将该终端的模式设成 js。正式启动时不设置此变量或显式选用 native。

## 启用与回退

- 默认使用 `QQB_CHAT_CORE=auto`。只有 `threads` 且调用方标记 `denseReferenceChain`（至少 64 条消息、至少一半带有效引用）时走 Rust 引用链闭包；其余调用直接走 JS。2026-12-27 本机合成 200 条密集链约 265 µs 对 JS 4104 µs，但稀疏/无引用/历史/关键词等小输入原生开销更大，因此不要把 `auto` 改成全量 `native`。批量历史查询超过 4 项时由 JS 的 `indexedHistoryBatch` 复用单次索引。
- `QQB_CHAT_CORE=native` 强制尝试所有内核，供对照测试。未构建、文件损坏、ABI 不匹配或执行异常时回到 JS。单次数据超过 262144 个数值、无法无损转换的消息 ID 或超过匹配预算的输入只回退本次调用。
- `QQB_CHAT_CORE=shadow` 同时运行两种实现，使用 JS 的结果。首次差异会禁用当前实例的 Rust 路径。
- `QQB_CHAT_CORE=js` 禁用 Rust。更改运行模式或替换产物后需要重启桥接。构建本身不会重载已运行实例。
- 管理端 `GET /api/status` 的 `chatCore.mode` 反映当前实例载入结果，`reason` 记录回退原因。六项 `operations` 分别计数 native、js（自动选择）、fallback、compared、mismatch。计数为零说明该实例尚无相应路径调用证据。统计不含群号和正文。

## 性能解释

`scripts/bench-chat-core.mjs` 测试 200 条合成消息的连续、稀疏、无引用场景，20 项与尾部 50 项批量查询，以及短关键词，输出三轮每次调用平均耗时的中位数（微秒）。反向长引用链是原反复扫描的高开销情形。短列表上的序列转换仍有成本，不能将长链加速比套用到所有群聊或 QQ 端到端耗时。
