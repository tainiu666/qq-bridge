// 离线行为回归：推荐/反馈/调参的风格缺省统一 auto，显式风格保留。
// 只用 Node 内置库、冻结源码和内存模拟依赖；不访问真实配置、服务或外网。
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const TMP_ROOT = path.join(ROOT, '.dispatch-tmp');
mkdirSync(TMP_ROOT, { recursive: true });
const tmp = mkdtempSync(path.join(TMP_ROOT, 'test-four-3h-'));
const recipeFile = path.join(tmp, 'draw-recipes.json');
const feedbackFile = path.join(tmp, 'draw-feedback.json');
const tuningFile = path.join(tmp, 'draw-tuning.json');
const dataUrl = (source) => 'data:text/javascript;base64,' + Buffer.from(source).toString('base64');
const zodUrl = dataUrl([
  'const chain = new Proxy(function () {}, {',
  '  get(target, prop) {',
  '    if (prop === "then") return undefined;',
  '    return () => chain;',
  '  },',
  '  apply() { return chain; },',
  '});',
  'export const z = new Proxy({}, { get() { return chain; } });',
  'export default z;',
].join('\n'));
const mcpUrl = dataUrl([
  'const tools = new Map();',
  'export class McpServer {',
  '  constructor() { globalThis.__four3hTools = tools; }',
  '  tool(name, description, schema, handler) { tools.set(name, { name, description, schema, handler }); }',
  '  async connect() { globalThis.__four3hConnected = true; }',
  '}',
].join('\n'));
const stdioUrl = dataUrl('export class StdioServerTransport {}');
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'zod') return { url: zodUrl, shortCircuit: true };
    if (specifier === '@modelcontextprotocol/sdk/server/mcp.js') return { url: mcpUrl, shortCircuit: true };
    if (specifier === '@modelcontextprotocol/sdk/server/stdio.js') return { url: stdioUrl, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});

process.env.QQB_DRAW_RECIPES_FILE = recipeFile;
process.env.QQB_DRAW_FEEDBACK_FILE = feedbackFile;
process.env.QQB_DRAW_TUNING_FILE = tuningFile;

const recipes = [
  { id: 'dr-default', name: 'synthetic-default', prompt: 'flower shop portrait', base: 'illustrious',
    ckpt: 'waiIllustriousSDXL_v170.safetensors', loras: [{ name: 'synthetic-character.safetensors', weight: 0.8 }] },
  { id: 'dr-explicit', name: 'synthetic-explicit', prompt: 'monochrome city', base: 'illustrious',
    ckpt: 'waiIllustriousSDXL_v170.safetensors', check_style: 'monochrome',
    loras: [{ name: 'synthetic-character-2.safetensors', weight: 0.7 }] },
  { id: 'dr-rec', name: 'synthetic-recommend', prompt: 'flower shop', base: 'illustrious' },
];
writeFileSync(recipeFile, JSON.stringify({ version: 3, recipes }, null, 2));
const now = Date.now();
writeFileSync(feedbackFile, JSON.stringify({
  version: 2,
  updatedAt: now,
  entries: [
    { ts: now - 2000, recipe: 'dr-rec', style: 'auto', promptHash: null, themes: ['food'], score: 92,
      verdict: 'PASS', liked: true, elapsedMs: 1000, seed: 1 },
    { ts: now - 1000, recipe: 'dr-rec', style: 'auto', promptHash: null, themes: ['food'], score: 90,
      verdict: 'PASS', liked: true, elapsedMs: 1200, seed: 2 },
  ],
}, null, 2));

const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));
const lastEntry = (file) => { const data = readJson(file); return Array.isArray(data) ? data.at(-1) : data.entries.at(-1); };

try {
  const mod = await import(pathToFileURL(path.join(ROOT, 'src', 'mcp-comfy.js')).href);
  assert.equal(mod.resolveDrawStyle(undefined), 'auto');
  assert.equal(mod.resolveDrawStyle(null), 'auto');
  assert.equal(mod.resolveDrawStyle(''), 'auto');
  assert.equal(mod.resolveDrawStyle('   '), 'auto');
  for (const style of ['auto', 'standard', 'monochrome', 'soft', 'low_key']) {
    assert.equal(mod.resolveDrawStyle(style), style);
  }
  assert.equal(mod.resolveDrawStyle(' soft '), ' soft ');

  assert.equal(globalThis.__four3hConnected, true);
  const handler = globalThis.__four3hTools?.get('comfy_recipes')?.handler;
  assert.equal(typeof handler, 'function');

  const defaultFeedback = await handler({ action: 'feedback', id: 'dr-default', liked: true });
  assert.equal(defaultFeedback.isError, undefined);
  assert.equal(lastEntry(feedbackFile).style, 'auto');
  assert.equal(lastEntry(tuningFile).style, 'auto');

  const explicitFeedback = await handler({ action: 'feedback', id: 'dr-default', liked: false, style: 'soft', prompt: 'same' });
  assert.equal(explicitFeedback.isError, undefined);
  assert.equal(lastEntry(feedbackFile).style, 'soft');

  const recipeStyled = await handler({ action: 'feedback', id: 'dr-explicit', liked: true });
  assert.equal(recipeStyled.isError, undefined);
  assert.equal(lastEntry(feedbackFile).style, 'auto');
  assert.equal(lastEntry(tuningFile).style, 'monochrome');

  const defaultRecommend = await handler({ action: 'recommend', prompt: 'flower shop' });
  const defaultRows = JSON.parse(defaultRecommend.content[0].text);
  const recDefault = defaultRows.find((row) => row.recipe === 'dr-rec');
  assert.ok(recDefault, '推荐结果应包含合成配方');
  assert.notEqual(recDefault.styleMatch, null, '缺省风格应按 auto 参与推荐');
  assert.ok(recDefault.reasons.some((line) => line.includes('风格匹配 auto')));

  const explicitRecommend = await handler({ action: 'recommend', prompt: 'flower shop', style: 'monochrome' });
  const explicitRows = JSON.parse(explicitRecommend.content[0].text);
  const recExplicit = explicitRows.find((row) => row.recipe === 'dr-rec');
  assert.ok(recExplicit, '显式风格推荐结果应包含合成配方');
  assert.ok(recExplicit.reasons.some((line) => line.includes('查询 monochrome')));
  assert.notEqual(recExplicit.styleMatch, recDefault.styleMatch, '显式风格不能被改写成 auto');

  console.log('test-four-3h: ok (resolveDrawStyle, feedback default/explicit, tuning default/explicit, recommend default/explicit)');
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
