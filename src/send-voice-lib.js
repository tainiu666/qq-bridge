// 语音发送共享库 —— 薄转发层（唯一实现在 voice-core.js）。
//
// 为什么保留这个文件：src/bridge.js 与若干测试都 import 它。让各模块**共用同一份**
// 音频解析与 ffprobe 探测逻辑，避免"两份实现各自演化"——那正是行为漂移的高发区。
// 独立工具（上级 voice-tool/ 里的 voice-gui.mjs 与 voice-cli.mjs）经
// `../qq-bridge/src/voice-core.js` 引同一份实现，同样不复制代码。
export * from './voice-core.js';
