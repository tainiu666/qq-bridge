// ffmpeg/ffprobe 路径解析的唯一实现。
//
// 候选顺序：显式参数 → 环境变量（默认 FFMPEG_PATH）→ <项目根>/tools/ffmpeg/ffmpeg(.exe) → PATH 里的 'ffmpeg'。
// 只返回确实存在的文件路径；都不存在时返回裸命令名 'ffmpeg' 交给 spawn 按 PATH 解析，
// 绝不回退到不存在的绝对路径（那只会让调用方拿到无信息量的启动失败）。
// 不保留任何机器特定的 ffmpeg 绝对路径。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const FFMPEG_PROJECT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'tools', 'ffmpeg');
export const FFMPEG_BIN_NAME = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
export const FFPROBE_BIN_NAME = process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe';
export const FFMPEG_PROJECT_EXE = path.join(FFMPEG_PROJECT_DIR, FFMPEG_BIN_NAME);
export const FFPROBE_PROJECT_EXE = path.join(FFMPEG_PROJECT_DIR, FFPROBE_BIN_NAME);
export const FFMPEG_DEFAULT_ENV = 'FFMPEG_PATH';

/**
 * 定位 ffmpeg。兼容三种调用方式：
 *   resolveFfmpeg({ ffmpegPath, explicit, envVar })
 *   resolveFfmpeg(explicitPath[, { envVar }])        // voice-quality / voice-review 旧位置参数
 *   resolveFfmpeg()                                  // 默认 FFMPEG_PATH → 项目自带 → PATH
 *
 * 优先级：显式参数优先于环境变量（config.json 的 ffmpegPath 比环境变量更具体）。
 */
export function resolveFfmpeg(input = {}, options = {}) {
  let explicitPath = null;
  let envVar = FFMPEG_DEFAULT_ENV;
  if (typeof input === 'string') {
    explicitPath = input;
  } else if (input && typeof input === 'object') {
    const first = input.ffmpegPath ?? input.explicit ?? null;
    if (first !== null && first !== undefined) explicitPath = String(first);
    if (input.envVar) envVar = String(input.envVar);
  }
  if (options && typeof options === 'object') {
    if (options.envVar) envVar = String(options.envVar);
    if (!explicitPath) {
      const first = options.ffmpegPath ?? options.explicit ?? null;
      if (first !== null && first !== undefined) explicitPath = String(first);
    }
  }
  const candidates = [
    explicitPath,
    envVar ? (options.env ?? process.env)[envVar] : null,
    FFMPEG_PROJECT_EXE
  ];
  for (const candidate of candidates) {
    if (!candidate) continue;
    const value = String(candidate);
    if (value === 'ffmpeg') return 'ffmpeg';
    try {
      if (fs.statSync(value).isFile()) return value;
    } catch {}
  }
  // 交给 spawn 按 PATH 找；绝不再回退到不存在的候选路径。
  return 'ffmpeg';
}

// 媒体工具和语音配置使用同一优先级，兼容旧版 voice 字段。
export function resolveMediaFfmpegPath(cfg, env = process.env) {
  return resolveFfmpeg(cfg?.socialV2?.voice?.ffmpegPath || cfg?.voice?.ffmpegPath, { env });
}
