// 整条视频回传上限。GIF 片段、视频剪辑和去重窗口使用各自的策略。
export const VIDEO_LIMITS = Object.freeze({
  maxBytes: 200 * 1024 * 1024,
  maxDurationSec: 20 * 60,
});
