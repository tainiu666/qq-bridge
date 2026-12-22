import assert from 'node:assert/strict';
import { createRoleStore, PRESET_NAMES, knownPresetName } from '../src/role-store.js';
import { registerPresetsRoutes } from '../src/console/presets.js';

const { presetStatus } = createRoleStore({
  root: '.tmp', stateDir: '.tmp', resolveInstalledPreset: () => '.tmp/fake-preset'
});
let get, result;
registerPresetsRoutes((method, route, handle) => {
  if (method === 'GET' && route === '/api/preset/sim-prompt') get = handle;
}, {
  PRESET_NAMES, knownPresetName, presetStatus,
  readPresetPromptText: () => ({ prefix: '' }), presetPromptWarnings: () => []
});
get({ url: new URL('http://fixture.invalid'), sendJson: body => { result = body; } });
assert.equal(result.ok, true);
assert.equal(result.presets.length, 2);
assert.equal(result.presets.every(p => p.label.includes('二代')), true);
assert.equal(new Set(result.presets.map(p => p.label)).size, 2);
