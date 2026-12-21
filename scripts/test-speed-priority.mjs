// 离线验收：tools/repair_priority.py 的 plan_repair 纯函数（不碰真实状态）。
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'repair-priority-'));
const probe = path.join(tmp, 'probe.py');
const code = [
  'import sys',
  'sys.path.insert(0, sys.argv[1])',
  'import repair_priority as rp',
  'S = (1024, 1024)',
  'face = {"kind": "face", "box": [100, 100, 300, 300], "reason": "面部模糊"}',
  'hand = {"kind": "hand", "box": [500, 500, 620, 620], "reason": "手指粘连"}',
  'c = rp.plan_repair([face], S, 120, issues=("面部模糊",))',
  'assert len(c["regions"]) == 1 and c["regions"][0]["box"] == [100, 100, 300, 300], c',
  'assert c["reason"], c',
  'c = rp.plan_repair([face], S, 120, people=2)',
  'assert c["regions"] == [] and c["reason"], c',
  'c = rp.plan_repair([face], S, 5)',
  'assert c["regions"] == [] and c["reason"], c',
  'c = rp.plan_repair([{"kind": "background", "box": [0, 0, 400, 400]}], S, 120)',
  'assert c["regions"] == [], c',
  'c = rp.plan_repair([{"kind": "face", "box": [0, 0, 900, 900]}], S, 120)',
  'assert c["regions"] == [], c',
  'c = rp.plan_repair([face, hand], S, 120, issues=("整体偏暗",))',
  'assert c["regions"] == [] and c["reason"], c',
  'dup = {"kind": "hand", "box": [110, 110, 310, 310]}',
  'c = rp.plan_repair([face, dup, hand], S, 120)',
  'assert [r["box"] for r in c["regions"]] == [[100, 100, 300, 300], [500, 500, 620, 620]], c',
  'many = [{"kind": "face", "box": [i * 50, 0, i * 50 + 40, 40]} for i in range(1, 5)]',
  'c = rp.plan_repair(many, S, 120)',
  'assert len(c["regions"]) <= 2, c',
  'oob = {"kind": "face", "box": [900, 900, 1100, 1100]}',
  'c = rp.plan_repair([oob], S, 120)',
  'assert c["regions"] == [], c',
  'c = rp.plan_repair([face], S, 120, issues=("整体模糊",))',
  'assert c["regions"] == [], c',
  'print("OK")',
].join('\n');
fs.writeFileSync(probe, code + '\n');
try {
  const py = process.env.PYTHON || 'python';
  const cmd = `${py} -B "${probe}" "${path.join(root, 'tools')}"`;
  const res = spawnSync(cmd, { shell: true, encoding: 'utf8',
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } });
  if (res.status !== 0 || !res.stdout.includes('OK')) {
    console.error(res.stdout, res.stderr);
    process.exit(1);
  }
  console.log('repair_priority offline tests passed');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
