import { spawn } from 'node:child_process';
import { resolveFfmpeg } from './voice-core.js';

const SIZE = 64 * 64 * 3;
const SIDE = 64;

// Compare the whole image at a fixed resolution. We do not crop, detect,
// recognize, or compare faces or other individual objects.
export async function decodeImageSample(buffer, timeoutMs = 2500) {
  const ffmpeg = resolveFfmpeg();
  if (!ffmpeg || !Buffer.isBuffer(buffer) || !buffer.length || buffer.length > 10 * 1024 * 1024) return null;
  return new Promise((resolve) => {
    const child = spawn(ffmpeg, [
      '-hide_banner', '-loglevel', 'error', '-threads', '1', '-max_pixels', '40000000', '-i', 'pipe:0',
      '-map', '0:v:0', '-an', '-vf', 'scale=64:64:flags=area', '-frames:v', '1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'
    ], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    let bytes = 0;
    const chunks = [];
    const timer = setTimeout(() => { child.kill(); resolve(null); }, timeoutMs);
    child.stdout.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes > SIZE) child.kill();
      else chunks.push(chunk);
    });
    child.stdin.on('error', () => {});
    child.on('error', () => { clearTimeout(timer); resolve(null); });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve(code === 0 && bytes === SIZE ? Buffer.concat(chunks) : null);
    });
    child.stdin.end(buffer);
  });
}

function compare(a, b) {
  let sum = 0;
  let large = 0;
  let min = 255;
  let max = 0;
  for (let i = 0; i < SIZE; i++) {
    const diff = Math.abs(a[i] - b[i]);
    sum += diff;
    if (diff > 26) large++;
    if (a[i] < min) min = a[i];
    if (a[i] > max) max = a[i];
  }
  return max - min >= 45 && sum / SIZE <= 7 && large / SIZE <= 0.035;
}

// Work around simple letterboxing added by a forwarded screenshot. Only a
// nearly uniform edge band can be removed, and the trim is deliberately small.
function withoutPadding(image, inset = 0) {
  const at = (x, y, c) => image[(y * SIDE + x) * 3 + c];
  const edgeCount = (map) => {
    const [x, y] = map(0, 0);
    const color = [0, 1, 2].map((c) => at(x, y, c));
    let depth = 0;
    for (; depth < 9; depth++) {
      let similar = 0;
      for (let i = 0; i < SIDE; i++) {
        const [x, y] = map(depth, i);
        if (color.every((value, c) => Math.abs(at(x, y, c) - value) <= 12)) similar++;
      }
      if (similar < 60) break;
    }
    // A band must have an observable inner boundary; don't trim an ordinary
    // largely uniform background that extends well into the image.
    if (depth < 2 || depth >= 9) return 0;
    let boundary = 0;
    for (let i = 0; i < SIDE; i++) {
      const [x, y] = map(depth + 1, i);
      if (color.some((value, c) => Math.abs(at(x, y, c) - value) > 24)) boundary++;
    }
    return boundary >= 28 ? depth : 0;
  };
  const top = edgeCount((n, i) => [i, n]), bottom = edgeCount((n, i) => [i, SIDE - 1 - n]);
  const left = edgeCount((n, i) => [n, i]), right = edgeCount((n, i) => [SIDE - 1 - n, i]);
  // Require a matching pair of bars rather than cropping one arbitrary edge.
  const band = (a, b) => a && b && Math.abs(a - b) <= 3 ? [a, b] : [0, 0];
  const [y0, y1] = band(top, bottom);
  const [x0, x1] = band(left, right);
  if (!(x0 || y0) || (SIDE - x0 - x1) * (SIDE - y0 - y1) < SIDE * SIDE * 0.72) return null;
  const resized = Buffer.allocUnsafe(SIZE);
  for (let y = 0; y < SIDE; y++) {
    for (let x = 0; x < SIDE; x++) {
      const dx0 = x0 ? inset : 0, dy0 = y0 ? inset : 0;
      const fx = x0 + dx0 + x * (SIDE - x0 - x1 - 1 - 2 * dx0) / (SIDE - 1);
      const fy = y0 + dy0 + y * (SIDE - y0 - y1 - 1 - 2 * dy0) / (SIDE - 1);
      const ix = Math.floor(fx), iy = Math.floor(fy);
      const nx = Math.min(ix + 1, SIDE - 1), ny = Math.min(iy + 1, SIDE - 1);
      const dx = fx - ix, dy = fy - iy;
      for (let c = 0; c < 3; c++) {
        resized[(y * SIDE + x) * 3 + c] = Math.round(
          (at(ix, iy, c) * (1 - dx) + at(nx, iy, c) * dx) * (1 - dy) +
          (at(ix, ny, c) * (1 - dx) + at(nx, ny, c) * dx) * dy
        );
      }
    }
  }
  return resized;
}

export function sameImageSample(a, b) {
  if (!(a?.length === SIZE && b?.length === SIZE)) return false;
  if (compare(a, b)) return true;
  const innerA = withoutPadding(a), innerB = withoutPadding(b);
  if ((innerA && compare(innerA, b)) || (innerB && compare(a, innerB)) ||
    (innerA && innerB && compare(innerA, innerB))) return true;
  // A resized JPEG may blend the first content row into the padding by
  // half a sample pixel. Retry this small inset only on detected bars.
  const insetA = innerA && withoutPadding(a, 0.5), insetB = innerB && withoutPadding(b, 0.5);
  return Boolean((insetA && compare(insetA, innerB || b)) || (insetB && compare(innerA || a, insetB)) ||
    (insetA && insetB && compare(insetA, insetB)));
}
