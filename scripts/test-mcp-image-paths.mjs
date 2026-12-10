import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { MCP_IMAGE_LIMITS, resolveMcpImageOutput, resolveMcpImagePath } from '../src/mcp-image-paths.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

test('MCP image paths accept in-workspace images with a matching signature', () => {
  const dir = path.join(root, 'refs', 'pick');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'mcp-path-fixture.png');
  try {
    fs.writeFileSync(file, signature);
    assert.equal(resolveMcpImagePath('refs/pick/mcp-path-fixture.png'), file);
  } finally { fs.rmSync(file, { force: true }); }
});

test('MCP image paths reject workspace escapes, false extensions and oversized files', () => {
  const outside = path.join(os.tmpdir(), 'mcp-image-path-fixture.png');
  const mismatch = path.join(root, 'refs', 'pick', 'mcp-signature-fixture.png');
  const large = path.join(root, 'refs', 'pick', 'mcp-large-fixture.png');
  try {
    fs.writeFileSync(outside, signature);
    fs.writeFileSync(mismatch, Buffer.from('not an image'));
    fs.writeFileSync(large, Buffer.alloc(MCP_IMAGE_LIMITS.maxImageBytes + 1, 0));
    assert.throws(() => resolveMcpImagePath(outside));
    assert.throws(() => resolveMcpImagePath('refs/pick/mcp-signature-fixture.png'));
    assert.throws(() => resolveMcpImagePath('refs/pick/mcp-large-fixture.png'));
  } finally {
    fs.rmSync(outside, { force: true });
    fs.rmSync(mismatch, { force: true });
    fs.rmSync(large, { force: true });
  }
});

test('MCP outputs stay in their fixed image directory and never overwrite', () => {
  const output = resolveMcpImageOutput(undefined, 'refs/pick', 'image-path-test');
  assert.equal(path.dirname(output.absolute), path.join(root, 'refs', 'pick'));
  assert.throws(() => resolveMcpImageOutput('../state/overwrite.jpg', 'refs/pick', 'audit'));
  fs.writeFileSync(output.absolute, Buffer.from('fixture'));
  try { assert.throws(() => resolveMcpImageOutput(output.absolute, 'refs/pick', 'audit')); }
  finally { fs.rmSync(output.absolute, { force: true }); }
});
