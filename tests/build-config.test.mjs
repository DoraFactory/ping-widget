import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfigFromFile } from 'vite';

test('the actual Vite polyfill config uses repository-relative browser paths', async () => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const loaded = await loadConfigFromFile({ command: 'build', mode: 'production' }, path.join(root, 'vite.config.ts'), root);
  const plugin = loaded.config.build.rollupOptions.plugins.find(p => p.name === 'polyfill-node');
  assert.ok(plugin);
  const importer = path.join(root, 'node_modules/libsodium/dist/modules/libsodium.js');
  const resolved = plugin.resolveId('\0node-polyfills:dirname', importer);
  assert.equal(plugin.load(resolved.id), "export default '/node_modules/libsodium/dist/modules'");
});
