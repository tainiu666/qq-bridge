import path from 'node:path';
import fs from 'node:fs';
import { spawn } from 'node:child_process';

/** 读音频平均电平（dBFS）。volumedetect 把结果打在 stderr 上；解析不到返回 NaN。 */
function meanVolumeDb(file, FFMPEG) {
  return new Promise((resolve) => {
    const child = spawn(FFMPEG, ['-hide_banner', '-i', file, '-af', 'volumedetect', '-f', 'null', '-'], { windowsHide: true });
    let err = '';
    child.stderr.on('data', (b) => { err += String(b); });
    child.on('close', () => {
      const m = err.match(/mean_volume:\s*(-?\d+(?:\.\d+)?)\s*dB/);
      resolve(m ? Number(m[1]) : NaN);
    });
    child.on('error', () => resolve(NaN));
  });
}

export async function mixSong({ work, produced, inst, sidechain, run, FFMPEG, onLog }) {
  const polished = path.join(work, 'vocal-polish.wav');
  // adeclick 压掉 SVC 采样突变（自检里那 0.3% 的「爆音/咔哒」就是它），
  // 其余是去齿音 → 轻压缩 → 一点点房间感 → 限幅。
  // 2026-11-23 加强：去齿音更狠一点（i 0.35→0.45）、挖掉 320Hz 的闷、加一层轻降噪压 SVC 底噪。
  const vChain = 'adeclick,afftdn=nr=6:nf=-55,highpass=f=70,deesser=i=0.45,equalizer=f=320:width_type=o:width=1.2:g=-1.2,acompressor=threshold=0.12:ratio=2:attack=12:release=220,aecho=0.7:0.6:28:0.12,alimiter=limit=0.97';
  try {
    await run(FFMPEG, ['-y', '-hide_banner', '-loglevel', 'error', '-i', produced, '-af', vChain, '-ar', '44100', '-ac', '2', polished]);
  } catch (error) {
    onLog('[sing] 人声精修失败（用原轨）：' + String(error?.message ?? error).slice(0, 100));
    fs.copyFileSync(produced, polished);
  }
  produced = polished;
  if (inst) {
    const mixed = path.join(work, 'mixed.wav');
    try {
      // 混音规则：伴奏保持原电平（那是原曲已经混好的配乐，不该被压），把人声提到伴奏上方 1dB。
      // 早先按「伴奏压到人声 -4dB」做过，结果音乐被砍 16dB，听上去像清唱加了个远处的收音机。
      const [vDb, iDb] = await Promise.all([meanVolumeDb(polished, FFMPEG), meanVolumeDb(inst, FFMPEG)]);
      const vocalGain = Number.isFinite(vDb) && Number.isFinite(iDb) ? Math.max(-12, Math.min(18, (iDb + 1) - vDb)) : 6;
      // 侧链压缩：拿人声当 key 去压伴奏，唱到哪伴就退一点，咬字不会被糊住。
      // normalize=0 保持绝对电平，避免 amix 默认把两轨各砍 6dB。
      const useSidechain = sidechain !== false;
      const mixChain = useSidechain
        ? '[0:a]volume=' + vocalGain.toFixed(2) + 'dB,asplit=2[lead][key];[1:a][key]sidechaincompress=threshold=0.05:ratio=3.5:attack=6:release=220[duck];[lead][duck]amix=inputs=2:normalize=0:duration=longest,alimiter=limit=0.97:level=0:latency=1[out]'
        : '[0:a]volume=' + vocalGain.toFixed(2) + 'dB[lead];[lead][1:a]amix=inputs=2:normalize=0:duration=first,alimiter=limit=0.97:level=0:latency=1[out]';
      await run(FFMPEG, ['-y', '-hide_banner', '-loglevel', 'error', '-i', polished, '-i', inst,
        '-filter_complex', mixChain,
        '-map', '[out]', '-ar', '44100', '-ac', '2', mixed]);
      produced = mixed;
      onLog('[sing] 混回伴奏（人声 ' + vDb.toFixed(1) + 'dB → 提到 ' + (vDb + vocalGain).toFixed(1) + 'dB，伴奏 ' + iDb.toFixed(1) + 'dB 原样保留' + (useSidechain ? '，侧链压缩开' : '') + '）');
    } catch (error) {
      onLog('[sing] 混伴奏失败（只发人声）：' + String(error?.message ?? error).slice(0, 120));
    }
  }
  return produced;
}
