import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { safeFetchRawBuffer, safeFetchRawToFile } from './safe-fetch.js';

/** 把总字节数拆成不超过 maxChunks 的连续分片（纯函数，供离线回归）。 */
export function planRangeChunks(totalBytes, maxChunks = 4) {
  const total = Math.floor(Number(totalBytes) || 0);
  const chunks = Math.max(1, Math.min(8, Math.floor(Number(maxChunks) || 4)));
  if (total <= 0) return [];
  const per = Math.ceil(total / chunks);
  const parts = [];
  for (let start = 0; start < total; start += per) {
    const end = Math.min(total - 1, start + per - 1);
    parts.push({ start, end, bytes: end - start + 1 });
  }
  return parts;
}

/** 多连接 Range 并发下载到内存；任一 206 分片不等于预期长度就抛错，调用方回落单连接。 */
export async function safeFetchRangedBuffer(url, totalBytes, opts = {}) {
  const total = Math.floor(Number(totalBytes) || 0);
  const parts = planRangeChunks(total, opts.chunks || 4);
  if (!parts.length) throw new Error('缺少文件总大小');
  const timeoutMs = Math.max(1000, Math.min(600000, Number(opts.timeoutMs) || 90000));
  const buffers = await Promise.all(parts.map(async ({ start, end, bytes }) => {
    const fetched = await safeFetchRawBuffer(url, bytes, { ...opts, range: `bytes=${start}-${end}`, timeoutMs });
    const buf = fetched?.buffer ?? fetched;
    if (!Buffer.isBuffer(buf) || buf.length !== bytes) throw new Error(`分片长度不符：${start}-${end} 收到 ${buf?.length ?? 0}/${bytes}`);
    return buf;
  }));
  return { buffer: Buffer.concat(buffers), bytes: total, chunks: parts.length };
}

/** 多连接 Range 并发下载到磁盘：先写 part 再顺序拼接成目标文件，收尾清理分片。 */
export async function safeFetchRangedToFile(url, outFile, totalBytes, opts = {}) {
  const target = String(outFile || '').trim();
  if (!target) throw new Error('缺少落盘路径');
  const total = Math.floor(Number(totalBytes) || 0);
  const parts = planRangeChunks(total, opts.chunks || 4);
  if (!parts.length) throw new Error('缺少文件总大小');
  const timeoutMs = Math.max(1000, Math.min(600000, Number(opts.timeoutMs) || 90000));
  const partFiles = parts.map((_, i) => `${target}.range-${i}.part`);
  try {
    await Promise.all(parts.map(async ({ start, end, bytes }, i) => {
      const fetched = await safeFetchRawToFile(url, partFiles[i], bytes, { ...opts, range: `bytes=${start}-${end}`, timeoutMs });
      let size = 0;
      try { size = fs.statSync(partFiles[i]).size; } catch {}
      if (size !== bytes) throw new Error(`分片落盘长度不符：${start}-${end} 收到 ${size}/${bytes}`);
      if (Number(fetched?.bytes) && Number(fetched.bytes) !== bytes) throw new Error(`分片流长度不符：${start}-${end} ${fetched.bytes}/${bytes}`);
    }));
    for (let i = 0; i < partFiles.length; i++) {
      await pipeline(fs.createReadStream(partFiles[i]), fs.createWriteStream(target, { flags: i === 0 ? 'w' : 'a' }));
    }
    let outSize = 0;
    try { outSize = fs.statSync(target).size; } catch {}
    if (outSize !== total) throw new Error(`合并长度不符：${outSize}/${total}`);
    return { file: target, bytes: total, chunks: parts.length };
  } catch (error) {
    try { fs.unlinkSync(target); } catch {}
    throw error;
  } finally {
    for (const f of partFiles) { try { fs.unlinkSync(f); } catch {} }
  }
}
