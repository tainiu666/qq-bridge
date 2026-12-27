// Offline probe. Keep JS authoritative even on malformed output or worker loss.
import { htmlToText } from '../src/web-read.js';
import path from 'node:path';
import { createNativePipe, executable as installed } from '../src/native-pipe.js';

// Benchmarks can target an isolated cargo build without replacing the live worker.
export const executable = process.env.CARGO_TARGET_DIR
  ? path.resolve(process.env.CARGO_TARGET_DIR, 'release', path.basename(installed)) : installed;

export function createNativeProbe(options) {
  const { convert, request, close } = createNativePipe({ binary: executable, ...options });
  async function compare(html) {
    const baseline = htmlToText(html);
    try {
      const candidate = await convert(html);
      return { text: baseline, equal: baseline === candidate, available: true };
    } catch { return { text: baseline, equal: false, available: false }; }
  }
  return { convert, compare, request, close };
}
