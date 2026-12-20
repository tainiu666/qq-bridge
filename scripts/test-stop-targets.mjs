// 纯策略定向测试（node --test scripts/test-stop-targets.mjs）
// 约定：只在 Windows 用子进程 pwsh -NoProfile 加载 stop-targets.ps1 与内存假对象；
// 不调用冻结的原停机脚本，不枚举真实进程，不读写任何配置/状态，不触碰真实资源。
// 探针请求文件只写入本单 .dispatch-tmp/，运行后立即删除。

import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const JOB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const POLICY = path.join(JOB_ROOT, 'scripts', 'stop-targets.ps1');
const TMP_DIR = path.join(JOB_ROOT, '.dispatch-tmp');
const IS_WINDOWS = process.platform === 'win32';

// 全部为合成路径与假 PID，与宿主真实状态无关。
const CTX = {
  Me: 4242,
  Root: 'C:\\apps\\qq-bridge',
  GuardLockPid: '7001',
  SnowEntry: 'D:\\SnowLuma\\index.mjs',
  SnowNode: 'D:\\SnowLuma\\node.exe',
  GsvEntry: 'F:\\tts\\GPT-SoVITS-main\\api_v2.py',
  GsvPython: 'F:\\tts\\gsv\\Scripts\\python.exe',
  ComfyRoot: 'F:\\Comfy-Desktop\\ComfyUI-Installs\\ComfyUI\\ComfyUI',
  ComfyPython: 'F:\\Comfy-Desktop\\ComfyUI-Installs\\ComfyUI\\ComfyUI\\.venv\\Scripts\\python.exe',
};

const ROOT = CTX.Root;
const GUARD = ROOT + '\\guard.mjs';
const BRIDGE = ROOT + '\\src\\bridge.js';
const ASR = ROOT + '\\scripts\\asr-multi-server.py';
const LORA = ROOT + '\\tools\\lora_watch.py';
const REFS = ROOT + '\\tools\\refs_watch.py';
const GSV_SCRIPT = ROOT + '\\scripts\\gsv-server.ps1';
const HIDER_SCRIPT = ROOT + '\\scripts\\hide-console-watch.ps1';
const START_BAT = ROOT + '\\start.bat';
const START_TTS = ROOT + '\\scripts\\start-tts.cmd';

function fakeProcess(overrides) {
  return {
    ProcessId: 9000,
    Name: 'node.exe',
    CommandLine: '',
    ExecutablePath: '',
    ...overrides,
  };
}

const orderCases = [];
function addOrder(id, process, expected) {
  orderCases.push({ id, process: fakeProcess(process), expected });
}

// --- 正例：node 守护 / 桥接 / SnowLuma ---
addOrder('node-guard-absolute', { CommandLine: 'node.exe "' + GUARD + '"' }, 0);
addOrder('node-guard-forward-slashes', { CommandLine: 'node.exe "' + GUARD.replaceAll('\\', '/') + '"' }, 0);
addOrder('node-guard-quoted-node-exe', { CommandLine: '"C:\\Program Files\\nodejs\\node.exe" "' + GUARD + '"', ExecutablePath: 'C:\\Program Files\\nodejs\\node.exe' }, 0);
addOrder('node-guard-after-flag', { CommandLine: 'node.exe --inspect "' + GUARD + '"' }, 0);
addOrder('node-guard-relative-lockpid', { ProcessId: 7001, CommandLine: 'node.exe guard.mjs --watch' }, 0);
addOrder('node-guard-dot-relative-lockpid', { ProcessId: 7001, CommandLine: 'node.exe ".\\guard.mjs"' }, 0);
addOrder('node-bridge', { CommandLine: 'node.exe ' + BRIDGE }, 1);
addOrder('node-bridge-quoted-exe', { CommandLine: '"C:\\Program Files\\nodejs\\node.exe" "' + BRIDGE + '" --port 3100' }, 1);
addOrder('node-bridge-forward-slashes', { CommandLine: 'node.exe ' + BRIDGE.replaceAll('\\', '/') }, 1);
addOrder('node-bridge-case-insensitive', { CommandLine: 'NODE.EXE ' + BRIDGE.toUpperCase() }, 1);
addOrder('node-snow-absolute-entry', { CommandLine: 'node.exe ' + CTX.SnowEntry }, 3);
addOrder('node-snow-forward-slashes', { CommandLine: 'node.exe ' + CTX.SnowEntry.replaceAll('\\', '/') }, 3);
addOrder('node-snow-exe-relative-entry', { ExecutablePath: CTX.SnowNode, CommandLine: 'node.exe index.mjs --port 1' }, 3);
addOrder('node-snow-exe-dot-relative-entry', { ExecutablePath: CTX.SnowNode, CommandLine: 'node.exe .\\index.mjs' }, 3);
addOrder('node-snow-forward-slash-exe', { ExecutablePath: CTX.SnowNode.replaceAll('\\', '/'), CommandLine: 'node.exe .\\index.mjs' }, 3);

// --- 正例：powershell / pwsh 与 cmd ---
addOrder('powershell-gsv-file', { Name: 'powershell.exe', CommandLine: 'powershell.exe -NoProfile -File "' + GSV_SCRIPT + '"' }, 0);
addOrder('pwsh-hider-file', { Name: 'pwsh.exe', CommandLine: 'pwsh.exe -NoProfile -File ' + HIDER_SCRIPT + ' -x' }, 0);
addOrder('pwsh-uppercase-file', { Name: 'PWSH.EXE', CommandLine: 'pwsh.exe -NoProfile -FILE "' + GSV_SCRIPT.toUpperCase() + '"' }, 0);
addOrder('cmd-start-bat-quoted', { Name: 'cmd.exe', CommandLine: 'cmd.exe /c "' + START_BAT + '" --flag' }, 0);
addOrder('cmd-start-tts-double-quoted', { Name: 'cmd.exe', CommandLine: 'cmd.exe /k ""' + START_TTS + '"' }, 0);
addOrder('cmd-start-bat-unquoted', { Name: 'cmd.exe', CommandLine: 'cmd.exe /c ' + START_BAT }, 0);

// --- 正例：python / pythonw（含判定优先级） ---
addOrder('python-asr-absolute', { Name: 'python.exe', CommandLine: 'python.exe "' + ASR + '" --port 9881' }, 1);
addOrder('pythonw-asr-absolute', { Name: 'pythonw.exe', CommandLine: 'pythonw.exe ' + ASR }, 1);
addOrder('python-lora-watch', { Name: 'python.exe', CommandLine: 'python.exe "' + LORA + '"' }, 0);
addOrder('pythonw-lora-precedence-over-comfy', { Name: 'pythonw.exe', ExecutablePath: CTX.ComfyPython, CommandLine: '"' + CTX.ComfyPython + '" "' + LORA + '"' }, 0);
addOrder('python-refs-watch', { Name: 'python.exe', CommandLine: 'python.exe "' + REFS + '"' }, 0);
addOrder('pythonw-refs-watch', { Name: 'pythonw.exe', CommandLine: 'pythonw.exe ' + REFS }, 0);
addOrder('python-refs-watch-flag-before', { Name: 'python.exe', CommandLine: 'python.exe -u "' + REFS + '" --interval 30' }, 0);
addOrder('python-refs-watch-once', { Name: 'python.exe', CommandLine: 'python.exe ' + REFS + ' --once' }, -1);
addOrder('python-refs-watch-once-before-script', { Name: 'python.exe', CommandLine: 'python.exe --once ' + REFS }, -1);
addOrder('python-refs-watch-once-quoted', { Name: 'python.exe', CommandLine: 'python.exe "' + REFS + '" "--once"' }, -1);
addOrder('python-refs-watch-other-root', { Name: 'python.exe', CommandLine: 'python.exe C:\\other\\tools\\refs_watch.py' }, -1);
addOrder('python-refs-watch-sibling-root-prefix', { Name: 'python.exe', CommandLine: 'python.exe ' + ROOT + '2\\tools\\refs_watch.py' }, -1);
addOrder('python-refs-watch-suffix-bak', { Name: 'python.exe', CommandLine: 'python.exe ' + REFS + '.bak' }, -1);
addOrder('python-refs-watch-wrong-dir', { Name: 'python.exe', CommandLine: 'python.exe ' + ROOT + '\\scripts\\refs_watch.py' }, -1);
addOrder('python-asr-precedence-over-comfy-exe', { Name: 'python.exe', ExecutablePath: CTX.ComfyPython, CommandLine: '"' + CTX.ComfyPython + '" "' + ASR + '"' }, 1);
addOrder('python-gsv-executable-absolute-entry', { Name: 'python.exe', ExecutablePath: CTX.GsvPython, CommandLine: '"' + CTX.GsvPython + '" -u "' + CTX.GsvEntry + '"' }, 1);
addOrder('python-gsv-token0-relative-entry', { Name: 'python.exe', CommandLine: CTX.GsvPython.replaceAll('\\', '/') + ' api_v2.py' }, 1);
addOrder('python-gsv-token0-dot-relative-entry', { Name: 'python.exe', CommandLine: CTX.GsvPython + ' .\\api_v2.py' }, 1);
addOrder('python-comfy-executable-absolute-entry', { Name: 'python.exe', ExecutablePath: CTX.ComfyPython, CommandLine: '"' + CTX.ComfyPython + '" -s "' + CTX.ComfyRoot + '\\main.py" --listen' }, 2);
addOrder('python-comfy-token0-relative-entry', { Name: 'python.exe', CommandLine: CTX.ComfyPython + ' -s ComfyUI\\main.py' }, 2);
addOrder('pythonw-comfy-token0-dot-relative-entry', { Name: 'pythonw.exe', CommandLine: CTX.ComfyPython.replaceAll('\\', '/') + ' -s .\\ComfyUI\\main.py' }, 2);

// --- 误匹配：自身 PID 与空命令行 ---
addOrder('self-never-target', { ProcessId: 4242, CommandLine: 'node.exe ' + BRIDGE }, -1);
addOrder('commandline-null', { CommandLine: null }, -1);
addOrder('commandline-empty', { CommandLine: '' }, -1);
addOrder('commandline-whitespace-only', { CommandLine: '   ' }, -1);

// --- 误匹配：进程名 ---
addOrder('name-notepad-with-bridge-cmd', { Name: 'notepad.exe', CommandLine: 'notepad.exe ' + BRIDGE }, -1);
addOrder('name-node-exe-suffix', { Name: 'node.exe.bak', CommandLine: 'node.exe ' + BRIDGE }, -1);
addOrder('name-nodejs-exe', { Name: 'nodejs.exe', CommandLine: 'nodejs.exe ' + BRIDGE }, -1);
addOrder('name-python3-exe', { Name: 'python3.exe', CommandLine: 'python3.exe ' + ASR }, -1);
addOrder('name-powershell-ise', { Name: 'powershell_ise.exe', CommandLine: 'powershell_ise.exe -File "' + GSV_SCRIPT + '"' }, -1);
addOrder('name-python-with-bridge-cmd', { Name: 'python.exe', CommandLine: 'python.exe ' + BRIDGE }, -1);
addOrder('name-node-with-asr-cmd', { Name: 'node.exe', CommandLine: 'node.exe ' + ASR }, -1);
addOrder('name-cmd-with-gsv-file', { Name: 'cmd.exe', CommandLine: 'cmd.exe /c -File "' + GSV_SCRIPT + '"' }, -1);

// --- 误匹配：node ---
addOrder('node-guard-wrong-root', { CommandLine: 'node.exe C:\\other\\qq-bridge\\guard.mjs' }, -1);
addOrder('node-guard-sibling-root-prefix', { CommandLine: 'node.exe C:\\apps\\qq-bridge2\\guard.mjs' }, -1);
addOrder('node-guard-subdir', { CommandLine: 'node.exe ' + ROOT + '\\sub\\guard.mjs' }, -1);
addOrder('node-guard-suffix-bak', { CommandLine: 'node.exe ' + GUARD + '.bak' }, -1);
addOrder('node-guard-relative-wrong-pid', { ProcessId: 7002, CommandLine: 'node.exe guard.mjs' }, -1);
addOrder('node-guard-dot-relative-wrong-pid', { ProcessId: 7002, CommandLine: 'node.exe .\\guard.mjs' }, -1);
addOrder('node-guard-lockpid-other-file', { ProcessId: 7001, CommandLine: 'node.exe guard.mjs.bak' }, -1);
addOrder('node-guard-relative-extra-segment', { ProcessId: 7001, CommandLine: 'node.exe sub\\guard.mjs' }, -1);
addOrder('node-guard-lockpid-prefix-number', { ProcessId: 70010, CommandLine: 'node.exe guard.mjs' }, -1);
addOrder('node-bridge-suffix-bak', { CommandLine: 'node.exe ' + BRIDGE + '.bak' }, -1);
addOrder('node-bridge-suffix-2', { CommandLine: 'node.exe ' + BRIDGE + '2' }, -1);
addOrder('node-bridge-wrong-root', { CommandLine: 'node.exe C:\\other\\qq-bridge\\src\\bridge.js' }, -1);
addOrder('node-bridge-sibling-root-prefix', { CommandLine: 'node.exe C:\\apps\\qq-bridge2\\src\\bridge.js' }, -1);
addOrder('node-bridge-missing-src-dir', { CommandLine: 'node.exe ' + ROOT + '\\bridge.js' }, -1);
addOrder('node-bridge-other-extension', { CommandLine: 'node.exe ' + ROOT + '\\src\\bridge.mjs' }, -1);
addOrder('node-bridge-only-second-entry', { CommandLine: 'node.exe ' + ROOT + '\\src\\other.js ' + BRIDGE }, -1);
addOrder('node-snow-suffix-bak', { CommandLine: 'node.exe ' + CTX.SnowEntry + '.bak' }, -1);
addOrder('node-snow-other-home', { CommandLine: 'node.exe D:\\SnowLuma2\\index.mjs' }, -1);
addOrder('node-snow-subdir', { CommandLine: 'node.exe D:\\SnowLuma\\sub\\index.mjs' }, -1);
addOrder('node-snow-relative-without-exe', { CommandLine: 'node.exe index.mjs' }, -1);
addOrder('node-snow-relative-with-wrong-exe', { ExecutablePath: 'D:\\other\\node.exe', CommandLine: 'node.exe index.mjs' }, -1);
addOrder('node-snow-relative-with-wrong-exe-suffix', { ExecutablePath: 'D:\\SnowLuma\\node.exe.bak', CommandLine: 'node.exe .\\index.mjs' }, -1);
addOrder('node-snow-relative-token0-exe-only', { ExecutablePath: 'C:\\Program Files\\nodejs\\node.exe', CommandLine: CTX.SnowNode + ' index.mjs' }, -1);
addOrder('node-snow-other-script-with-snow-exe', { ExecutablePath: CTX.SnowNode, CommandLine: 'node.exe other.mjs' }, -1);

// --- 误匹配：powershell / pwsh ---
addOrder('powershell-gsv-without-file-switch', { Name: 'powershell.exe', CommandLine: 'powershell.exe -NoProfile ' + GSV_SCRIPT }, -1);
addOrder('powershell-gsv-file-no-space', { Name: 'powershell.exe', CommandLine: 'powershell.exe -File"' + GSV_SCRIPT + '"' }, -1);
addOrder('powershell-gsv-filex-quoted', { Name: 'powershell.exe', CommandLine: 'powershell.exe -FileX "' + GSV_SCRIPT + '"' }, -1);
addOrder('powershell-gsv-wrong-root', { Name: 'powershell.exe', CommandLine: 'powershell.exe -File "C:\\other\\scripts\\gsv-server.ps1"' }, -1);
addOrder('powershell-gsv-sibling-root-prefix', { Name: 'powershell.exe', CommandLine: 'powershell.exe -File "C:\\apps\\qq-bridge2\\scripts\\gsv-server.ps1"' }, -1);
addOrder('powershell-gsv-suffix-bak', { Name: 'powershell.exe', CommandLine: 'powershell.exe -File "' + GSV_SCRIPT + '.bak"' }, -1);
addOrder('powershell-gsv-suffix-x', { Name: 'powershell.exe', CommandLine: 'powershell.exe -File "' + GSV_SCRIPT + 'x"' }, -1);
addOrder('powershell-gsv-wrong-dir', { Name: 'powershell.exe', CommandLine: 'powershell.exe -File "' + ROOT + '\\scripts2\\gsv-server.ps1"' }, -1);
addOrder('powershell-other-script', { Name: 'powershell.exe', CommandLine: 'powershell.exe -File "' + ROOT + '\\scripts\\other.ps1"' }, -1);
addOrder('pwsh-hider-suffix-bak', { Name: 'pwsh.exe', CommandLine: 'pwsh.exe -File ' + HIDER_SCRIPT + '.bak' }, -1);
addOrder('powershell-filex-unquoted', { Name: 'powershell.exe', CommandLine: 'powershell.exe -FileX ' + GSV_SCRIPT }, -1);

// --- 误匹配：cmd ---
addOrder('cmd-start-wrong-root', { Name: 'cmd.exe', CommandLine: 'cmd.exe /c "C:\\other\\start.bat"' }, -1);
addOrder('cmd-start-sibling-root-prefix', { Name: 'cmd.exe', CommandLine: 'cmd.exe /c "C:\\apps\\qq-bridge2\\start.bat"' }, -1);
addOrder('cmd-start-suffix-bak', { Name: 'cmd.exe', CommandLine: 'cmd.exe /c "' + START_BAT + '.bak"' }, -1);
addOrder('cmd-start-suffix-x', { Name: 'cmd.exe', CommandLine: 'cmd.exe /c "' + START_BAT + 'x"' }, -1);
addOrder('cmd-start-unquoted-suffix-bak', { Name: 'cmd.exe', CommandLine: 'cmd.exe /c ' + START_BAT + '.bak' }, -1);
addOrder('cmd-start-tts-suffix-bak', { Name: 'cmd.exe', CommandLine: 'cmd.exe /c "' + START_TTS + '.bak"' }, -1);
addOrder('cmd-start-in-tools-dir', { Name: 'cmd.exe', CommandLine: 'cmd.exe /c "' + ROOT + '\\tools\\start.bat"' }, -1);
addOrder('cmd-flag-not-c-or-k', { Name: 'cmd.exe', CommandLine: 'cmd.exe /x "' + START_BAT + '"' }, -1);
addOrder('cmd-no-switch', { Name: 'cmd.exe', CommandLine: 'cmd.exe "' + START_BAT + '"' }, -1);
addOrder('cmd-three-quotes', { Name: 'cmd.exe', CommandLine: 'cmd.exe /c """' + START_BAT + '"' }, -1);
addOrder('cmd-start-tts-without-scripts-dir', { Name: 'cmd.exe', CommandLine: 'cmd.exe /c "' + ROOT + '\\start-tts.cmd"' }, -1);

// --- 误匹配：python / pythonw ---
addOrder('python-asr-suffix-bak', { Name: 'python.exe', CommandLine: 'python.exe ' + ASR + '.bak' }, -1);
addOrder('python-asr-wrong-root', { Name: 'python.exe', CommandLine: 'python.exe C:\\other\\scripts\\asr-multi-server.py' }, -1);
addOrder('python-asr-sibling-root-prefix', { Name: 'python.exe', CommandLine: 'python.exe C:\\apps\\qq-bridge2\\scripts\\asr-multi-server.py' }, -1);
addOrder('python-asr-other-dir', { Name: 'python.exe', CommandLine: 'python.exe ' + ROOT + '\\other\\asr-multi-server.py' }, -1);
addOrder('python-lora-suffix-bak', { Name: 'python.exe', CommandLine: 'python.exe ' + LORA + '.bak' }, -1);
addOrder('python-lora-wrong-dir', { Name: 'python.exe', CommandLine: 'python.exe ' + ROOT + '\\scripts\\lora_watch.py' }, -1);
addOrder('python-lora-wrong-root', { Name: 'python.exe', CommandLine: 'python.exe C:\\other\\tools\\lora_watch.py' }, -1);
addOrder('python-gsv-exe-entry-suffix-bak', { Name: 'python.exe', ExecutablePath: CTX.GsvPython, CommandLine: '"' + CTX.GsvPython + '" "' + CTX.GsvEntry + '.bak"' }, -1);
addOrder('python-gsv-exe-relative-other-dir', { Name: 'python.exe', ExecutablePath: CTX.GsvPython, CommandLine: '"' + CTX.GsvPython + '" .\\other\\api_v2.py' }, -1);
addOrder('python-gsv-exe-entry-suffix-bak-relative', { Name: 'python.exe', ExecutablePath: CTX.GsvPython, CommandLine: '"' + CTX.GsvPython + '" api_v2.py.bak' }, -1);
addOrder('python-gsv-exe-wrong-name', { Name: 'python3.exe', ExecutablePath: CTX.GsvPython, CommandLine: '"' + CTX.GsvPython + '" api_v2.py' }, -1);
addOrder('python-gsv-generic-exe-absolute-entry', { Name: 'python.exe', CommandLine: 'python.exe ' + CTX.GsvEntry }, -1);
addOrder('python-gsv-generic-exe-relative-entry', { Name: 'python.exe', CommandLine: 'python.exe api_v2.py' }, -1);
addOrder('python-gsv-exe-but-comfy-entry', { Name: 'python.exe', ExecutablePath: CTX.GsvPython, CommandLine: '"' + CTX.GsvPython + '" "' + CTX.ComfyRoot + '\\main.py"' }, -1);
addOrder('python-gsv-entry-but-other-exe', { Name: 'python.exe', ExecutablePath: 'C:\\Python311\\python.exe', CommandLine: '"C:\\Python311\\python.exe" "' + CTX.GsvEntry + '"' }, -1);
addOrder('python-comfy-exe-bare-main', { Name: 'python.exe', ExecutablePath: CTX.ComfyPython, CommandLine: '"' + CTX.ComfyPython + '" main.py' }, -1);
addOrder('python-comfy-exe-dot-main', { Name: 'python.exe', ExecutablePath: CTX.ComfyPython, CommandLine: '"' + CTX.ComfyPython + '" .\\main.py' }, -1);
addOrder('python-comfy-exe-other-dir', { Name: 'python.exe', ExecutablePath: CTX.ComfyPython, CommandLine: '"' + CTX.ComfyPython + '" ComfyUI2\\main.py' }, -1);
addOrder('python-comfy-exe-wrong-abs-root', { Name: 'python.exe', ExecutablePath: CTX.ComfyPython, CommandLine: '"' + CTX.ComfyPython + '" "E:\\Comfy\\ComfyUI\\main.py"' }, -1);
addOrder('python-comfy-exe-entry-suffix-bak', { Name: 'python.exe', ExecutablePath: CTX.ComfyPython, CommandLine: '"' + CTX.ComfyPython + '" .\\ComfyUI\\main.py.bak' }, -1);
addOrder('python-comfy-generic-exe-absolute-entry', { Name: 'python.exe', CommandLine: 'python.exe "' + CTX.ComfyRoot + '\\main.py"' }, -1);
addOrder('python-comfy-generic-exe-relative-entry', { Name: 'python.exe', CommandLine: 'python.exe ComfyUI\\main.py' }, -1);
addOrder('python-comfy-exe-gsv-entry', { Name: 'python.exe', ExecutablePath: CTX.ComfyPython, CommandLine: '"' + CTX.ComfyPython + '" "' + CTX.GsvEntry + '"' }, -1);
addOrder('python-gsv-exe-comfy-relative-entry', { Name: 'python.exe', ExecutablePath: CTX.GsvPython, CommandLine: '"' + CTX.GsvPython + '" ComfyUI\\main.py' }, -1);
addOrder('python-comfy-entry-with-other-python', { Name: 'python.exe', ExecutablePath: 'C:\\Python311\\python.exe', CommandLine: '"C:\\Python311\\python.exe" "' + CTX.ComfyRoot + '\\main.py"' }, -1);
addOrder('python-comfy-wrong-name-python3', { Name: 'python3.exe', ExecutablePath: CTX.ComfyPython, CommandLine: '"' + CTX.ComfyPython + '" ComfyUI\\main.py' }, -1);

// --- 选择器夹具：乱序混入正例、自身、近似误匹配与空命令行 ---
function mixedFixtures() {
  const mk = (Marker, overrides) => ({ ...fakeProcess(overrides), Marker });
  return [
    mk('snow-relative', { ProcessId: 8011, ExecutablePath: CTX.SnowNode, CommandLine: 'node.exe .\\index.mjs' }),
    mk('bridge', { ProcessId: 8005, CommandLine: 'node.exe ' + BRIDGE }),
    mk('near-guard-suffix', { ProcessId: 8020, CommandLine: 'node.exe ' + GUARD + '.bak' }),
    mk('comfy-2', { ProcessId: 8009, Name: 'pythonw.exe', CommandLine: CTX.ComfyPython.replaceAll('\\', '/') + ' -s .\\ComfyUI\\main.py' }),
    mk('ps-gsv', { ProcessId: 8003, Name: 'powershell.exe', CommandLine: 'powershell.exe -NoProfile -File "' + GSV_SCRIPT + '"' }),
    mk('near-comfy-bare-main', { ProcessId: 8021, Name: 'python.exe', ExecutablePath: CTX.ComfyPython, CommandLine: '"' + CTX.ComfyPython + '" main.py' }),
    mk('asr', { ProcessId: 8006, Name: 'python.exe', CommandLine: 'python.exe ' + ASR }),
    mk('snow-absolute', { ProcessId: 8010, CommandLine: 'node.exe ' + CTX.SnowEntry }),
    mk('self', { ProcessId: 4242, CommandLine: 'node.exe ' + BRIDGE }),
    mk('gsv', { ProcessId: 8007, Name: 'python.exe', ExecutablePath: CTX.GsvPython, CommandLine: '"' + CTX.GsvPython + '" -u "' + CTX.GsvEntry + '"' }),
    mk('guard-lock', { ProcessId: 7001, CommandLine: 'node.exe guard.mjs --watch' }),
    mk('comfy-1', { ProcessId: 8008, Name: 'python.exe', ExecutablePath: CTX.ComfyPython, CommandLine: '"' + CTX.ComfyPython + '" -s "' + CTX.ComfyRoot + '\\main.py" --listen' }),
    mk('notepad', { ProcessId: 8022, Name: 'notepad.exe', CommandLine: 'notepad.exe ' + BRIDGE }),
    mk('cmd-start', { ProcessId: 8004, Name: 'cmd.exe', CommandLine: 'cmd.exe /c "' + START_BAT + '"' }),
    mk('near-bridge-wrong-root', { ProcessId: 8023, CommandLine: 'node.exe C:\\other\\qq-bridge\\src\\bridge.js' }),
    mk('lora', { ProcessId: 8002, Name: 'python.exe', CommandLine: 'python.exe ' + LORA }),
    mk('refs', { ProcessId: 8012, Name: 'python.exe', CommandLine: 'python.exe ' + REFS }),
    mk('near-refs-once', { ProcessId: 8027, Name: 'python.exe', CommandLine: 'python.exe ' + REFS + ' --once' }),
    mk('near-refs-other-root', { ProcessId: 8028, Name: 'python.exe', CommandLine: 'python.exe C:\\other\\tools\\refs_watch.py' }),
    mk('no-commandline', { ProcessId: 8024, CommandLine: null }),
    mk('guard-absolute', { ProcessId: 8001, CommandLine: 'node.exe "' + GUARD + '"' }),
    mk('near-snow-other-home', { ProcessId: 8025, CommandLine: 'node.exe C:\\SnowLuma\\index.mjs' }),
    mk('near-gsv-generic-python', { ProcessId: 8026, Name: 'python.exe', CommandLine: 'python.exe ' + CTX.GsvEntry }),
  ];
}

const mixed = mixedFixtures();
const mixedInputMarkers = mixed.map(p => p.Marker);
const expectedMixedMarkers = [
  'ps-gsv', 'guard-lock', 'cmd-start', 'lora', 'refs', 'guard-absolute',
  'bridge', 'asr', 'gsv',
  'comfy-2', 'comfy-1',
  'snow-relative', 'snow-absolute',
];
const expectedMixedIndices = expectedMixedMarkers.map(m => mixedInputMarkers.indexOf(m));

const selectCases = [
  { id: 'mixed', comfyOnly: false, processes: mixed },
  { id: 'comfy-only', comfyOnly: true, processes: mixed },
  { id: 'empty', comfyOnly: false, processes: [] },
  {
    id: 'all-unmatched',
    comfyOnly: false,
    processes: [
      fakeProcess({ ProcessId: 8030, Name: 'notepad.exe', CommandLine: 'notepad.exe' }),
      fakeProcess({ ProcessId: 8031, CommandLine: 'node.exe C:\\other\\qq-bridge\\src\\bridge.js' }),
      fakeProcess({ ProcessId: 8032, CommandLine: null }),
    ],
  },
  {
    id: 'single',
    comfyOnly: false,
    processes: [fakeProcess({ ProcessId: 8033, CommandLine: 'node.exe ' + BRIDGE })],
  },
  {
    id: 'refs-filtering',
    comfyOnly: false,
    processes: [
      { ...fakeProcess({ ProcessId: 8100, Name: 'python.exe', CommandLine: 'python.exe ' + REFS }), Marker: 'refs-watch' },
      { ...fakeProcess({ ProcessId: 8101, Name: 'python.exe', CommandLine: 'python.exe ' + REFS + ' --once' }), Marker: 'refs-once' },
      { ...fakeProcess({ ProcessId: 8102, Name: 'python.exe', CommandLine: 'python.exe C:\\other\\tools\\refs_watch.py' }), Marker: 'refs-other-root' },
      { ...fakeProcess({ ProcessId: 8103, Name: 'python.exe', CommandLine: 'python.exe ' + LORA }), Marker: 'lora-watch' },
    ],
  },
  {
    id: 'comfy-only-no-hit',
    comfyOnly: true,
    processes: [
      { ...fakeProcess({ ProcessId: 8040, CommandLine: 'node.exe ' + BRIDGE }), Marker: 'only-order-1' },
      { ...fakeProcess({ ProcessId: 8041, CommandLine: 'node.exe "' + GUARD + '"' }), Marker: 'only-order-0' },
      { ...fakeProcess({ ProcessId: 8042, CommandLine: 'node.exe ' + CTX.SnowEntry }), Marker: 'only-order-3' },
    ],
  },
  {
    id: 'ties-order-0',
    comfyOnly: false,
    processes: [
      { ...fakeProcess({ ProcessId: 9105, Name: 'python.exe', CommandLine: 'python.exe ' + LORA }), Marker: 'lora-first' },
      { ...fakeProcess({ ProcessId: 9001, CommandLine: 'node.exe "' + GUARD + '"' }), Marker: 'guard-second' },
      { ...fakeProcess({ ProcessId: 9100, Name: 'cmd.exe', CommandLine: 'cmd.exe /c "' + START_BAT + '"' }), Marker: 'cmd-third' },
      { ...fakeProcess({ ProcessId: 7001, CommandLine: 'node.exe guard.mjs' }), Marker: 'guard-lock-fourth' },
      { ...fakeProcess({ ProcessId: 9200, Name: 'powershell.exe', CommandLine: 'powershell.exe -File "' + HIDER_SCRIPT + '"' }), Marker: 'ps-fifth' },
    ],
  },
  {
    id: 'ties-comfy-only',
    comfyOnly: true,
    processes: [
      { ...fakeProcess({ ProcessId: 9500, Name: 'python.exe', ExecutablePath: CTX.ComfyPython, CommandLine: '"' + CTX.ComfyPython + '" -s "' + CTX.ComfyRoot + '\\main.py"' }), Marker: 'comfy-a' },
      { ...fakeProcess({ ProcessId: 9501, CommandLine: 'node.exe ' + BRIDGE }), Marker: 'tie-bridge' },
      { ...fakeProcess({ ProcessId: 9000, Name: 'pythonw.exe', CommandLine: CTX.ComfyPython + ' ComfyUI\\main.py' }), Marker: 'comfy-b' },
      { ...fakeProcess({ ProcessId: 9502, CommandLine: 'node.exe "' + GUARD + '"' }), Marker: 'tie-guard' },
      { ...fakeProcess({ ProcessId: 9300, Name: 'python.exe', ExecutablePath: CTX.ComfyPython, CommandLine: '"' + CTX.ComfyPython + '" .\\ComfyUI\\main.py' }), Marker: 'comfy-c' },
    ],
  },
];

function psQuote(value) {
  return "'" + String(value).replaceAll("'", "''") + "'";
}

// 探针只做三件事：AST 静态检查、dot-source 新策略文件、用假对象调用两个函数。
function buildProbe(modulePath, requestPath) {
  const lines = [
    "$ErrorActionPreference = 'Stop'",
    "$ProgressPreference = 'SilentlyContinue'",
    "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
    '$modulePath = ' + psQuote(modulePath),
    '$requestPath = ' + psQuote(requestPath),
    '$parseTokens = $null',
    '$parseErrors = $null',
    '$ast = [System.Management.Automation.Language.Parser]::ParseFile($modulePath, [ref]$parseTokens, [ref]$parseErrors)',
    '$topStatements = @($ast.EndBlock.Statements)',
    '$functionStatements = @($topStatements | Where-Object { $_ -is [System.Management.Automation.Language.FunctionDefinitionAst] })',
    '$commandAsts = @($ast.FindAll({ param($node) $node -is [System.Management.Automation.Language.CommandAst] }, $true))',
    '$commandNames = @($commandAsts | ForEach-Object { $_.GetCommandName() } | Where-Object { $_ } | Sort-Object -Unique)',
    '$static = [pscustomobject]@{',
    '    parseErrors = @($parseErrors).Count',
    '    topLevelStatements = @($topStatements).Count',
    '    functionCount = @($functionStatements).Count',
    '    functionNames = @($functionStatements | ForEach-Object { $_.Name })',
    '    commandNames = @($commandNames)',
    '    hasParamBlock = ($null -ne $ast.ParamBlock)',
    '    hasBeginBlock = ($null -ne $ast.BeginBlock)',
    '    hasProcessBlock = ($null -ne $ast.ProcessBlock)',
    '    hasDynamicParamBlock = ($null -ne $ast.DynamicParamBlock)',
    '    hasCleanBlock = ($null -ne $ast.CleanBlock)',
    '}',
    '$loadOutput = @(. $modulePath)',
    '$request = Get-Content -LiteralPath $requestPath -Raw -Encoding UTF8 | ConvertFrom-Json',
    '$ctx = $request.context',
    '$orderResults = @()',
    'foreach ($case in @($request.orderCases)) {',
    '    $actual = [int](Get-StopOrder -ProcessInfo $case.process -Context $ctx)',
    '    $orderResults += [pscustomobject]@{ id = [string]$case.id; actual = $actual }',
    '}',
    '$selectResults = @()',
    'foreach ($case in @($request.selectCases)) {',
    '    $procs = @($case.processes)',
    '    $comfyOnly = [bool]$case.comfyOnly',
    '    $inputMarkers = @($procs | ForEach-Object { [string]$_.Marker })',
    '    $selected = @(Select-StopTargets -Processes $procs -Context $ctx -ComfyOnly:$comfyOnly)',
    '    $indices = @()',
    '    $markers = @()',
    '    foreach ($sel in $selected) {',
    '        $idx = -1',
    '        for ($j = 0; $j -lt $procs.Count; $j++) {',
    '            if ([object]::ReferenceEquals($sel, $procs[$j])) { $idx = $j; break }',
    '        }',
    '        $indices += $idx',
    '        $markers += [string]$sel.Marker',
    '    }',
    '    $afterMarkers = @($procs | ForEach-Object { [string]$_.Marker })',
    '    $selectResults += [pscustomobject]@{',
    '        id = [string]$case.id',
    '        count = $selected.Count',
    '        indices = @($indices)',
    '        markers = @($markers)',
    '        inputCount = $procs.Count',
    '        inputMarkers = @($inputMarkers)',
    '        afterMarkers = @($afterMarkers)',
    '    }',
    '}',
    '$result = [pscustomobject]@{',
    '    static = $static',
    '    loadOutputCount = @($loadOutput).Count',
    '    orderResults = @($orderResults)',
    '    selectResults = @($selectResults)',
    '}',
    'ConvertTo-Json -InputObject $result -Depth 12 -Compress',
  ];
  return lines.join('\n');
}

function runProbe() {
  assert.equal(IS_WINDOWS, true, '探针仅在 Windows 上运行');
  assert.ok(fs.existsSync(POLICY), '缺少策略文件 scripts/stop-targets.ps1');
  const hadTmpDir = fs.existsSync(TMP_DIR);
  fs.mkdirSync(TMP_DIR, { recursive: true });
  const requestPath = path.join(TMP_DIR, 'stop-targets-probe-' + process.pid + '-' + randomBytes(6).toString('hex') + '.json');
  const request = { context: CTX, orderCases, selectCases };
  fs.writeFileSync(requestPath, JSON.stringify(request), 'utf8');
  try {
    const source = buildProbe(POLICY, requestPath);
    const encoded = Buffer.from(source, 'utf16le').toString('base64');
    const child = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
      encoding: 'utf8',
      timeout: 120000,
      windowsHide: true,
      maxBuffer: 8 * 1024 * 1024,
    });
    if (child.error) {
      throw new Error('pwsh 子进程启动失败: ' + child.error.message);
    }
    if (child.status !== 0) {
      throw new Error('pwsh 探针退出码 ' + child.status + '\nstderr: ' + String(child.stderr || '').slice(0, 4000) + '\nstdout: ' + String(child.stdout || '').slice(0, 2000));
    }
    try {
      return JSON.parse(child.stdout);
    } catch (error) {
      throw new Error('pwsh 探针输出不是单一 JSON: ' + error.message + '\nstdout: ' + String(child.stdout || '').slice(0, 3000) + '\nstderr: ' + String(child.stderr || '').slice(0, 2000));
    }
  } finally {
    fs.rmSync(requestPath, { force: true });
    if (!hadTmpDir) {
      try {
        fs.rmdirSync(TMP_DIR);
      } catch {
        // 目录非空时保留（可能有其他并发产物）。
      }
    }
  }
}

function arr(value) {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

function selectResult(id) {
  const found = arr(probe && probe.selectResults).find(r => r.id === id);
  assert.ok(found, '缺少选择器探针结果: ' + id);
  return found;
}

const windowsOnly = { skip: IS_WINDOWS ? false : '仅 Windows 使用 pwsh 子进程夹具' };
let probe = null;

before(async () => {
  if (!IS_WINDOWS) return;
  probe = runProbe();
});

test('静态：仅含 Get-StopOrder / Select-StopTargets 两个纯函数定义，加载无输出', windowsOnly, () => {
  assert.ok(probe, '探针结果应存在');
  const s = probe.static;
  assert.equal(s.parseErrors, 0, 'PowerShell 语法错误数应为 0');
  assert.equal(s.topLevelStatements, 2, '顶层应恰好是 2 个函数定义');
  assert.equal(s.functionCount, 2, '函数定义应为 2 个');
  assert.deepEqual(arr(s.functionNames).slice().sort(), ['Get-StopOrder', 'Select-StopTargets']);
  assert.equal(s.hasParamBlock, false, '不应有顶层 param 块');
  assert.equal(s.hasBeginBlock, false, '不应有顶层 begin 块');
  assert.equal(s.hasProcessBlock, false, '不应有顶层 process 块');
  assert.equal(s.hasDynamicParamBlock, false, '不应有顶层 dynamicparam 块');
  assert.equal(s.hasCleanBlock, false, '不应有顶层 clean 块');
  assert.equal(probe.loadOutputCount, 0, 'dot-source 加载不应产生任何输出');
  const allowed = new Set(['Get-StopOrder', 'Select-Object', 'Where-Object', 'ForEach-Object', 'Sort-Object']);
  const unexpected = arr(s.commandNames).filter(name => !allowed.has(name));
  assert.deepEqual(unexpected, [], '函数体只能使用内存对象管道与内部调用，不得出现外部操作命令');
});

test('Get-StopOrder：正例命中既有归属级别（0 守护/工具、1 桥接/ASR/GSV、2 ComfyUI、3 SnowLuma）', windowsOnly, () => {
  const actual = new Map(arr(probe.orderResults).map(r => [r.id, r.actual]));
  assert.equal(actual.size, orderCases.length, '每个合成进程都应返回一个结果');
  for (const c of orderCases.filter(item => item.expected >= 0)) {
    assert.equal(actual.get(c.id), c.expected, '[' + c.id + '] 期望 ' + c.expected + '，实际 ' + actual.get(c.id));
  }
  for (const level of [0, 1, 2, 3]) {
    assert.ok(orderCases.some(c => c.expected === level), '应覆盖停机级别 ' + level);
  }
});

test('Get-StopOrder：近似名称/路径/参数/PID 与自身进程一律不误匹配（-1）', windowsOnly, () => {
  const actual = new Map(arr(probe.orderResults).map(r => [r.id, r.actual]));
  const negatives = orderCases.filter(item => item.expected === -1);
  assert.ok(negatives.length >= 40, '负例应覆盖足量误匹配场景，实际 ' + negatives.length);
  for (const c of negatives) {
    assert.equal(actual.get(c.id), -1, '[' + c.id + '] 期望 -1，实际 ' + actual.get(c.id));
  }
});

test('Select-StopTargets：按 0->1->2->3 稳定排序，排除未归属/自身/空命令行，输出原对象', windowsOnly, () => {
  const r = selectResult('mixed');
  assert.equal(r.count, expectedMixedMarkers.length, '命中数量');
  assert.deepEqual(arr(r.markers), expectedMixedMarkers, '停机次序与同级输入相对顺序');
  assert.deepEqual(arr(r.indices), expectedMixedIndices, '输出必须是调用方传入的原对象（按输入下标校验）');
  assert.deepEqual(arr(r.inputMarkers), mixedInputMarkers, '输入数组顺序不应被修改');
  assert.deepEqual(arr(r.afterMarkers), mixedInputMarkers, '输入对象集合不应被原地改动');
  for (const excluded of ['self', 'notepad', 'near-guard-suffix', 'near-comfy-bare-main', 'near-bridge-wrong-root', 'no-commandline', 'near-snow-other-home', 'near-gsv-generic-python', 'near-refs-once', 'near-refs-other-root']) {
    assert.ok(!arr(r.markers).includes(excluded), excluded + ' 不应出现在停机目标中');
  }
  assert.ok(arr(r.indices).every(i => i >= 0), '每个输出元素都应通过引用等于某个输入对象');
});

test('ComfyOnly：仅输出 2 级 ComfyUI 进程，保持输入相对次序且不修改输入', windowsOnly, () => {
  const r = selectResult('comfy-only');
  const expected = ['comfy-2', 'comfy-1'];
  const indices = expected.map(m => mixedInputMarkers.indexOf(m));
  assert.equal(r.count, expected.length);
  assert.deepEqual(arr(r.markers), expected, 'ComfyOnly 只应包含 ComfyUI 目标');
  assert.deepEqual(arr(r.indices), indices, 'ComfyOnly 输出原对象引用且保持相对次序');
  assert.deepEqual(arr(r.inputMarkers), mixedInputMarkers, 'ComfyOnly 不应改动输入数组');
  assert.deepEqual(arr(r.afterMarkers), mixedInputMarkers, 'ComfyOnly 不应改动输入对象');
});

test('稳定排序：同一停机级别完全保持调用方传入顺序（与 PID/名称无关）', windowsOnly, () => {
  const zero = selectResult('ties-order-0');
  assert.deepEqual(arr(zero.markers), ['lora-first', 'guard-second', 'cmd-third', 'guard-lock-fourth', 'ps-fifth']);
  assert.deepEqual(arr(zero.indices), [0, 1, 2, 3, 4]);
  const comfy = selectResult('ties-comfy-only');
  assert.deepEqual(arr(comfy.markers), ['comfy-a', 'comfy-b', 'comfy-c']);
  assert.deepEqual(arr(comfy.indices), [0, 2, 4]);
});

test('refs_watch：仅停本仓库根常驻进程，--once 与其他目录同名脚本不误杀', windowsOnly, () => {
  const r = selectResult('refs-filtering');
  assert.equal(r.count, 2, '只应选择仓库根常驻 refs_watch.py 与 lora_watch.py');
  assert.deepEqual(arr(r.markers), ['refs-watch', 'lora-watch']);
  assert.deepEqual(arr(r.indices), [0, 3], '输出必须是调用方传入的原对象');
  assert.deepEqual(arr(r.inputMarkers), ['refs-watch', 'refs-once', 'refs-other-root', 'lora-watch']);
  assert.deepEqual(arr(r.afterMarkers), ['refs-watch', 'refs-once', 'refs-other-root', 'lora-watch']);
});
test('边界：空输入、全未命中、无 ComfyUI 目标返回空对象流；单目标直接输出原对象', windowsOnly, () => {
  const empty = selectResult('empty');
  assert.equal(empty.count, 0);
  assert.deepEqual(arr(empty.markers), []);
  assert.deepEqual(arr(empty.indices), []);
  const none = selectResult('all-unmatched');
  assert.equal(none.count, 0);
  assert.deepEqual(arr(none.markers), []);
  assert.deepEqual(arr(none.indices), []);
  const noComfy = selectResult('comfy-only-no-hit');
  assert.equal(noComfy.count, 0);
  assert.deepEqual(arr(noComfy.markers), []);
  assert.deepEqual(arr(noComfy.indices), []);
  const single = selectResult('single');
  assert.equal(single.count, 1);
  assert.deepEqual(arr(single.indices), [0], '单目标应是输入的第一个原对象');
  assert.deepEqual(arr(single.inputMarkers), [''], '单目标输入未被改写');
});
