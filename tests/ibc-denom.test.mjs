import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { buildSync } from 'esbuild';

const require = createRequire(import.meta.url);
const bundle = buildSync({
  entryPoints: ['lib/utils/http.ts'], bundle: true, write: false,
  format: 'cjs', platform: 'node', packages: 'external',
});

function lookup(fetch, hash) {
  const mod = { exports: {} };
  const load = name => name === 'cross-fetch' ? fetch : require(name);
  new Function('module', 'exports', 'require', bundle.outputFiles[0].text)(mod, mod.exports, load);
  return mod.exports.getDenomTraces('https://rest.test', hash);
}

const path = 'transfer/channel-7/transfer/channel-8';
const base = 'factory/dora1creator/token';
const hash = createHash('sha256').update(path + '/' + base).digest('hex').toUpperCase();
const url = 'https://rest.test/ibc/apps/transfer/v1/';
const modern = { denom: { base, trace: [
  { port_id: 'transfer', channel_id: 'channel-7' },
  { port_id: 'transfer', channel_id: 'channel-8' },
] } };
const legacy = { denom_trace: { path, base_denom: base } };
const respond = data => ({ ok: true, json: async () => data });

test('ibc-go v11 denoms preserve the return hop and slash-separated base', async () => {
  const urls = [];
  const result = await lookup(async u => { urls.push(u); return respond(modern); }, hash);
  assert.deepEqual(urls, [url + 'denoms/' + hash]);
  assert.deepEqual(result, legacy);
});

test('legacy nodes fall back on missing routes and both response shapes work behind a gateway', async () => {
  for (const [status, payload] of [[404, legacy], [501, modern]]) {
    const urls = [];
    const result = await lookup(async u => {
      urls.push(u);
      return urls.length === 1 ? { ok: false, status } : respond(payload);
    }, hash);
    assert.deepEqual(urls, [url + 'denoms/' + hash, url + 'denom_traces/' + hash]);
    assert.deepEqual(result, legacy);
  }
  assert.deepEqual(await lookup(async () => respond(legacy), hash), legacy);
});

test('bad responses, inconsistent voucher hashes and transient errors never select a different route', async () => {
  for (const response of [
    respond({ denom: { base, trace: [] } }),
    respond({ denom: { base, trace: [{port_id: 'transfer', channel_id: ''}] } }),
    respond({ denom: { base, trace: modern.denom.trace.slice().reverse() } }),
    respond({ denom_trace: { path, base_denom: 'wrong' } }),
    { ok: false, status: 500 },
  ]) {
    let calls = 0;
    await assert.rejects(lookup(async () => { calls++; return response; }, hash));
    assert.equal(calls, 1);
  }
});
