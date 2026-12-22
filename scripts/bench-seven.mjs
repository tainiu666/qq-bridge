// Synthetic two-process workload. No connection to the bridge or external tools.
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { runBounded, createBudget } from '../src/resource-budget.js';

if (process.argv[2] === '--fixture' && process.send) {
  const payload = Buffer.alloc(8 * 1024 * 1024, 1);
  const report = () => process.send({ rss: process.memoryUsage.rss(), cpu: process.cpuUsage(), marker: payload[0] });
  const timer = setInterval(report, 25);
  process.once('disconnect', () => clearInterval(timer));
  report();
} else {
  const child = fork(new URL(import.meta.url), ['--fixture'], { windowsHide: true, execArgv: [] });
  let treePeak = 0, childCpu = 0, samples = 0;
  child.on('message', ({ rss, cpu }) => {
    childCpu = cpu.user + cpu.system;
    samples++;
    treePeak = Math.max(treePeak, process.memoryUsage.rss() + rss);
  });
  const first = once(child, 'message');
  const exited = once(child, 'exit');
  try {
    await Promise.race([first, exited.then(() => { throw Error('fixture exited early'); })]);
    for (const blocking of [false, true]) {
      const hist = monitorEventLoopDelay({ resolution: 2 });
      hist.enable();
      await sleep(10);
      treePeak = samples = 0;
      const childStart = childCpu;
      const pool = createBudget(4);
      const start = performance.now();
      const cpu = process.cpuUsage();
      const waits = [];
      const lock = new Int32Array(new SharedArrayBuffer(4));
      await Promise.all(Array.from({ length: 100 }, () => runBounded(pool, async () => {
        waits.push(performance.now() - start);
        if (blocking) Atomics.wait(lock, 0, 0, 3);
        else await sleep(3);
      }, { pending: 100 })));
      const elapsed = performance.now() - start;
      const used = process.cpuUsage(cpu);
      await sleep(40);
      hist.disable();
      console.log(JSON.stringify({ blocking, jobs: waits.length, wallMs: +elapsed.toFixed(2),
        queueP95Ms: +waits.toSorted((a,b) => a-b)[94].toFixed(2),
        loopP95Ms: hist.percentile(95) / 1e6, loopP99Ms: hist.percentile(99) / 1e6,
        loopMaxMs: hist.max / 1e6, parentCpuMs: (used.user + used.system) / 1000,
        jobsPerSecond: +(waits.length * 1000 / elapsed).toFixed(2),
        childCpuMs: (childCpu - childStart) / 1000, samples, sampledTreePeakBytes: treePeak, parentPeakBytes: process.resourceUsage().maxRSS * 1024 }));
    }
  } finally {
    if (child.connected) child.disconnect();
    await exited;
  }
}
