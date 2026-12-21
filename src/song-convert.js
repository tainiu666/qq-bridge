import path from 'node:path';
import fs from 'node:fs';

export function songConverter({ work, svc, svcReady, svcSteps, cfgRate, run, onLog, stage, newestFile, recordTime }) {
  return async function convert(input, refPath, tag, semi, svcCfgRate = cfgRate) {
    const dir = path.join(work, 'out-' + tag);
    fs.mkdirSync(dir, { recursive: true });
    const { audio } = await stage('convert', { svcSteps, svcCfgRate, semi },
      [input, refPath, svcReady.script, svcReady.ckpt, svcReady.cfgFile],
      { audio: path.join(dir, 'cached.wav') }, async () => {
        const svcArgs = [svcReady.script, input, refPath, dir, '--checkpoint', svcReady.ckpt, '--config', svcReady.cfgFile,
          '--diffusion-steps', String(svcSteps), '--inference-cfg-rate', String(svcCfgRate)];
        if (semi) svcArgs.push('--semi-tone-shift', String(semi));
        const inferenceStart = performance.now();
        const res = await run(svc.python, svcArgs, {
          cwd: svc.dir,
          timeoutMs: 2400000,
          env: { ...process.env, CUDA_VISIBLE_DEVICES: '0', PYTORCH_CUDA_ALLOC_CONF: 'max_split_size_mb:512', PYTHONUNBUFFERED: '1' },
          onLog,
          forwardOutput: true
        });
        recordTime(performance.now() - inferenceStart);
        const file = newestFile(dir, '.wav');
        if (!file) throw new Error('唱转没产出文件（' + tag + '）：' + res.tail.slice(-4).join(' | '));
        return { audio: file };
      });
    return audio;
  };
}
