import { createNativePipe } from './native-pipe.js';

// Keep one bounded request per process. Never queue a page behind another read.
export function createHtmlExtractor(baseline, {
  mode = process.env.QQB_HTML_MODE, open = () => createNativePipe({ idleMs: 30000, timeoutMs: 1000 }),
  now = Date.now
} = {}) {
  let pipe, busy = false, retryAt = 0;
  const counts = { native: 0, compared: 0, mismatches: 0, failures: 0, bypassed: 0 };
  async function extract(html) {
    const eligible = (mode === 'native' || mode === 'shadow') && !busy && now() >= retryAt &&
      typeof html === 'string' && html.length <= 2 ** 21;
    const bytes = eligible ? Buffer.byteLength(html) : 0;
    if (bytes < 256 * 1024 || bytes > 2 ** 21 || !html.isWellFormed()) {
      counts.bypassed++;
      return baseline(html);
    }
    busy = true;
    let candidate;
    try {
      if (!pipe || pipe.stopped) {
        pipe = open();
        const hello = await pipe.request(Buffer.alloc(0), 0);
        if (!hello.equals(Buffer.from('qq-perf/1'))) throw Error('Unexpected native protocol');
      }
      candidate = await pipe.convert(html);
    } catch {
      pipe?.close();
      pipe = undefined;
      retryAt = now() + 60000;
      counts.failures++;
    } finally {
      busy = false;
    }
    if (candidate === undefined) return baseline(html);
    if (mode === 'shadow') {
      const result = baseline(html);
      counts.compared++;
      if (result !== candidate) counts.mismatches++;
      return result;
    }
    counts.native++;
    return candidate;
  }
  const activeMode = mode === 'native' || mode === 'shadow' ? mode : 'js';
  return { extract, stats: () => ({ mode: activeMode, ...counts }), close: () => pipe?.close() };
}
