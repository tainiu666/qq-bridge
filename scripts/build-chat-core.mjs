// Compile locally. Only swap the artifact after validating the complete module.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';

const root = fileURLToPath(new URL('../native/chat-core/', import.meta.url));
const dir = path.join(root, 'target');
mkdirSync(dir, { recursive: true });
const tmp = path.join(dir, 'chat-' + process.pid + '.wasm');
try {
  const args = ['--edition=2021', '--crate-type=cdylib', '--target=wasm32-unknown-unknown',
    '-Copt-level=3', '-Cstrip=symbols', '-Cpanic=abort', '-Clink-arg=--max-memory=67108864',
    'src/lib.rs', '-o', tmp];
  if (process.env.QQB_WASM_SYSROOT) args.push('--sysroot', path.resolve(process.env.QQB_WASM_SYSROOT));
  const build = spawnSync('rustc', args, { cwd: root, windowsHide: true, stdio: 'inherit' });
  if (build.error) throw build.error;
  if (build.status !== 0) throw Error('Rust chat build failed');
  const core = new WebAssembly.Instance(new WebAssembly.Module(readFileSync(tmp))).exports;
  if (core.chat_version() !== 1 || !core.reserve(3)) throw Error('Chat ABI mismatch');
  const ptr = core.reserve(3);
  new Float64Array(core.memory.buffer, ptr, 3).set([0, 42, 42]);
  if (core.execute(3) !== 1 || new Float64Array(core.memory.buffer, ptr, 1)[0] !== 1) throw Error('Chat lookup failed');
  renameSync(tmp, path.join(dir, 'chat.wasm'));
} finally { rmSync(tmp, { force: true }); }
