import { offlinePython } from './offline-python.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = new URL('../', import.meta.url);
const read = path => readFileSync(new URL(path, root), 'utf8');

test('绘图、预筛和后台启动不创建额外的 Windows 控制台', () => {
  const mcp = read('src/mcp-comfy.js');
  assert.equal((mcp.match(/execFile\([^\n]+\{\s*windowsHide: true/g) || []).length, 2);
  for (const file of ['scripts/start-lifecycle.mjs','scripts/restart-all.mjs']) {
    assert.match(read(file), /windowsHide: true, stdio[^\n]+detached: process.platform !== 'win32'/);
  }
  assert.doesNotMatch(read('restart.bat'), /^start .*cmd /im);
  assert.match(read('restart.bat'), /wscript\.exe .*run-hidden\.vbs/);
  assert.match(read('scripts/run-hidden.vbs'), /sh\.Run cmd, 0, False/);
  assert.match(read('tools/qa.py'), /creationflags"\] = subprocess.CREATE_NEW_PROCESS_GROUP \| subprocess.CREATE_NO_WINDOW/);
});

test('后台 Python 调用显式禁用控制台，Windows 实测两级进程都没有可见窗口', () => {
  const probe = String.raw`
import ast, pathlib, sys
sys.path.insert(0,'tools')
for file in ('tools/qa.py','tools/qa_worker.py','tools/comfy_flow.py','tools/draw_score.py',
             'tools/refs_watch.py','tools/lora_watch.py','scripts/voice-postprocess.py',
             'scripts/wet-clip.py','scripts/wet-inject.py','scripts/breath-inject.py'):
    tree=ast.parse(pathlib.Path(file).read_text(encoding='utf-8-sig'))
    calls=[n for n in ast.walk(tree) if isinstance(n,ast.Call) and ast.unparse(n.func)=='subprocess.run']
    assert calls,file
    for call in calls:
        assert any(k.arg=='creationflags' and 'CREATE_NO_WINDOW' in ast.unparse(k.value) for k in call.keywords),file
if sys.platform=='win32':
    import qa
    code="""import ctypes
get=ctypes.windll.kernel32.GetConsoleWindow
get.restype=ctypes.c_void_p
visible=ctypes.windll.user32.IsWindowVisible
visible.argtypes=[ctypes.c_void_p]
print(int(bool(visible(get()))))"""
    exec(code)
    status,out,err=qa.run([sys.executable,'-c',code],timeout=10)
    assert status==0,err
    print(out.strip())
`;
  const r = spawnSync(offlinePython(), ['-B','-c',probe], {
    windowsHide:true, encoding:'utf8', timeout:20000, cwd:fileURLToPath(root)
  });
  assert.equal(r.status,0,r.stderr || r.error?.message);
  if (process.platform === 'win32') assert.deepEqual(r.stdout.trim().split(/\r?\n/),['0','0']);
});
