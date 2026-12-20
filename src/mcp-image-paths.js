import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { safeFetchBuffer, looksLikeImageBuffer } from './safe-fetch.js';

const REPO = fileURLToPath(new URL('../', import.meta.url));
const ALLOWED_RELATIVE_DIRS = [
  'refs',
  'refs/out',
  'refs/pick',
  'refs/depth',
  'refs/anime',
];
const ALLOWED_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp']);
const MAX_IMAGE_BYTES = 32 * 1024 * 1024;
const WEB_PORTS = [80, 443, 8080, 8443];
const REPO_REAL = fs.realpathSync(REPO);

function isWithin(parent, candidate) {
  const relative = path.relative(parent, candidate);
  return relative === '' || (!path.isAbsolute(relative)
    && relative !== '..'
    && !relative.startsWith('..' + path.sep));
}

function allowedRoots() {
  const roots = ALLOWED_RELATIVE_DIRS.map((relative) => ({
    path: path.join(REPO, relative),
    external: false,
  }));
  roots.push({ path: path.join(os.tmpdir(), 'qq-ref-images'), external: true });
  return roots.flatMap(({ path: root, external }) => {
    try {
      const real = fs.realpathSync(root);
      return (external || isWithin(REPO_REAL, real)) ? [real] : [];
    } catch { return []; }
  });
}

function hasSupportedImageSignature(file) {
  const header = Buffer.alloc(12);
  const fd = fs.openSync(file, 'r');
  let bytesRead;
  try { bytesRead = fs.readSync(fd, header, 0, header.length, 0); }
  finally { fs.closeSync(fd); }
  return (bytesRead >= 8 && header[0] === 0x89 && header.toString('ascii', 1, 4) === 'PNG')
    || (bytesRead >= 3 && header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff)
    || (bytesRead >= 6 && ['GIF87a', 'GIF89a'].includes(header.toString('ascii', 0, 6)))
    || (bytesRead >= 12 && header.toString('ascii', 0, 4) === 'RIFF' && header.toString('ascii', 8, 12) === 'WEBP')
    || (bytesRead >= 2 && header.toString('ascii', 0, 2) === 'BM');
}

export function resolveMcpImagePath(value) {
  const candidate = path.resolve(REPO, String(value ?? '').trim());
  const real = fs.realpathSync(candidate);
  const stat = fs.statSync(real);
  const extension = path.extname(real).toLowerCase();
  const isQqSavedImage = path.dirname(real) === path.join(os.tmpdir(), 'qq-ref-images')
    && /^ref-\d+-[a-f0-9]{8}\.(png|jpe?g|webp|gif)$/i.test(path.basename(real));
  if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_IMAGE_BYTES
      || !ALLOWED_EXTENSIONS.has(extension)
      || !(isQqSavedImage || allowedRoots().some((root) => isWithin(root, real)))
      || !hasSupportedImageSignature(real)) {
    throw new Error('图片路径必须指向允许素材目录中的 PNG/JPEG/GIF/WebP/BMP 图片且不超过 32MB。');
  }
  return real;
}

function uniqueOutputName(prefix, extension) {
  return `${prefix}-${Date.now()}-${randomUUID().slice(0, 8)}${extension}`;
}

export function resolveMcpImageOutput(value, defaultDirectory, prefix) {
  const directory = path.join(REPO, defaultDirectory);
  const allowedDirectory = path.join(REPO, defaultDirectory === 'refs/out' ? 'refs/out' : 'refs/pick');
  if (path.resolve(directory) !== allowedDirectory) throw new Error('输出目录配置无效。');
  fs.mkdirSync(directory, { recursive: true });
  const realDirectory = fs.realpathSync(directory);
  if (!isWithin(REPO_REAL, realDirectory)) {
    throw new Error('输出目录必须位于工作区内。');
  }
  const target = value
    ? path.resolve(REPO, String(value).trim())
    : path.join(realDirectory, uniqueOutputName(prefix, '.jpg'));
  if (fs.realpathSync(path.dirname(target)) !== realDirectory) {
    throw new Error('输出路径必须是 refs/out 或 refs/pick 下尚不存在的 JPEG 文件。');
  }
  const parent = fs.realpathSync(path.dirname(target));
  const extension = path.extname(target).toLowerCase();
  let targetExists = false;
  try { fs.lstatSync(target); targetExists = true; }
  catch (error) { if (error?.code !== 'ENOENT') throw error; }
  if (!['.jpg', '.jpeg'].includes(extension)
      || !isWithin(realDirectory, parent)
      || parent !== realDirectory
      || targetExists) {
    throw new Error('输出路径必须是 refs/out 或 refs/pick 下尚不存在的 JPEG 文件。');
  }
  return { absolute: path.join(parent, path.basename(target)), display: path.relative(REPO, target) };
}

export async function stageMcpImageUrl(rawUrl) {
  const fetched = await safeFetchBuffer(rawUrl, 12 * 1024 * 1024, { allowPorts: WEB_PORTS });
  const image = fetched?.buffer;
  if (!Buffer.isBuffer(image) || !looksLikeImageBuffer(image)) {
    throw new Error('参考链接没有返回有效的 PNG/JPEG/GIF/WebP 图片。');
  }
  const pickDir = path.join(REPO, 'refs', 'pick');
  fs.mkdirSync(pickDir, { recursive: true });
  const realPickDir = fs.realpathSync(pickDir);
  if (!isWithin(REPO_REAL, realPickDir) || !isWithin(fs.realpathSync(path.join(REPO, 'refs')), realPickDir)) {
    throw new Error('参考图暂存目录不在 refs 目录内。');
  }
  const signature = image.subarray(0, 12);
  const extension = signature[0] === 0x89 ? '.png'
    : (signature[0] === 0xff ? '.jpg'
      : (signature.toString('ascii', 0, 3) === 'GIF' ? '.gif' : '.webp'));
  const file = path.join(realPickDir, uniqueOutputName('.mcp-reference', extension));
  fs.writeFileSync(file, image, { flag: 'wx', mode: 0o600 });
  return file;
}

export function removeMcpTemporaryImage(file) {
  try { fs.unlinkSync(file); } catch {}
}

export const MCP_IMAGE_LIMITS = Object.freeze({ maxImageBytes: MAX_IMAGE_BYTES });
