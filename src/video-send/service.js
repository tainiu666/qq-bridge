// 发视频板块统一入口：风控闸门 + 回执策略 + 发送器 + 风控状态持久化。
// bridge.js 只创建这一个服务，其它调用方（gallery / file-send-route / 控制台）继续走它导出的
// sendVideoToQQ / uploadVideoToQQ / sendVideoPreviewToQQ，不再各自拼策略。
import { createMediaRiskGate, classifyVideoDelivery, isQqEmptyReceipt } from './receipt.js';
import { createVideoSender } from './sender.js';

export function createVideoSendService(deps = {}) {
  const { cfg, STATE_DIR, path: pathMod, fs, log = () => {} } = deps;
  const riskStateFile = deps.riskStateFile
    ?? (STATE_DIR && pathMod ? pathMod.join(STATE_DIR, 'media-risk.json') : null);
  const readState = () => {
    if (!riskStateFile || !fs) return null;
    try { return JSON.parse(fs.readFileSync(riskStateFile, 'utf8')); } catch { return null; }
  };
  const writeState = (state) => {
    if (!riskStateFile || !fs) return;
    try {
      const tmp = riskStateFile + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(state));
      fs.renameSync(tmp, riskStateFile);
    } catch {}
  };
  const mediaRiskGate = deps.mediaRiskGate ?? createMediaRiskGate({
    cfg: typeof cfg === 'function' ? cfg : () => cfg,
    log,
    initial: readState(),
    onChange: writeState,
  });
  const sender = createVideoSender({ ...deps, mediaRiskGate });
  return {
    ...sender,
    mediaRiskGate,
    classifyVideoDelivery,
    isQqEmptyReceipt,
    riskSnapshot: () => mediaRiskGate.snapshot(),
    riskState: () => ({
      ...mediaRiskGate.snapshot(),
      paused: mediaRiskGate.isPaused(),
      remainingMs: mediaRiskGate.pauseRemaining(),
      now: Date.now(),
    }),
    clearRisk: () => {
      mediaRiskGate.clear();
      return {
        ...mediaRiskGate.snapshot(),
        paused: mediaRiskGate.isPaused(),
        remainingMs: mediaRiskGate.pauseRemaining(),
        now: Date.now(),
      };
    },
  };
}
