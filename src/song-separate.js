import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

export async function separateSong({ cut, work, run, GSV_PY, onLog }) {
  let vocal = cut, inst = null;
  const sepc = path.join(work, 'sep');
  // htdemucs_ft 是微调版，人声轨迹更干净（气声/齿音粘连更少）；权重 84MB 首次现下，
  // 下不动或跑挂就退回 htdemucs，不能让整首歌唱挂掉。
  const sepModels = ['htdemucs_ft', 'htdemucs'];
  let sep = '';
  const gpuEnv = { ...process.env, CUDA_VISIBLE_DEVICES: '0', TORCH_HOME: process.env.TORCH_HOME || path.join(os.homedir(), '.cache', 'torch') };
  let sepOk = false;
  let usedModel = '';
  for (const model of sepModels) {
    const cand = path.join(sepc, model, 'cut', 'vocals.wav');
    onLog('[sing] 分离人声（demucs·' + model + '·cuda）');
    try {
      await run(GSV_PY, ['-m', 'demucs.separate', '--two-stems', 'vocals', '-n', model, '-j', '1', '-o', sepc, '-d', 'cuda', cut],
        { onLog, timeoutMs: 1800000, env: gpuEnv });
      if (fs.existsSync(cand) && fs.statSync(cand).size > 10000) {
        sepOk = true; usedModel = model; sep = cand;
        onLog('[sing] demucs 完成（' + model + '）');
        break;
      }
    } catch (e) {
      onLog('[sing] ' + model + ' 失败：' + String(e?.message ?? e).slice(0, 140));
    }
  }
  if (sepOk) {
    vocal = sep;
    const instRaw = path.join(sepc, usedModel, 'cut', 'no_vocals.wav');
    if (fs.existsSync(instRaw) && fs.statSync(instRaw).size > 10000) inst = instRaw;
    else onLog('[sing] 没拿到伴奏轨（no_vocals），成品将只有人声');
  } else onLog('[sing] 人声分离没出结果，直接用原音');
  return { vocal, inst };
}
