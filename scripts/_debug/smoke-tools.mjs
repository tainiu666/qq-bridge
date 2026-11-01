import { spawn } from 'node:child_process';
const p = spawn('C:/Users/TaiNiu/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/node/bin/node.exe', ['E:/qq-bridge/src/mcp-snowluma-safe.js'], { stdio: ['pipe', 'pipe', 'inherit'] });
let buf = '';
const send = (o) => p.stdin.write(JSON.stringify(o) + '\n');
send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'smoke', version: '1' } } });
setTimeout(() => send({ jsonrpc: '2.0', method: 'notifications/initialized' }), 400);
setTimeout(() => send({ jsonrpc: '2.0', id: 2, method: 'tools/list' }), 700);
p.stdout.on('data', (d) => { buf += d.toString(); });
setTimeout(() => {
  const names = [...buf.matchAll(/"name":"(qq_[a-z_]+)"/g)].map((m) => m[1]);
  const uniq = [...new Set(names)];
  console.log('TOOLS', uniq.length, 'VOICE', uniq.filter((n) => n.startsWith('qq_voice')).join(','));
  p.kill();
  process.exit(0);
}, 2500);