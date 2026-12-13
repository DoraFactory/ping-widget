import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { buildSync } from 'esbuild';
import { compileScript, parse } from 'vue/compiler-sfc';
import { effectScope, vModelText } from 'vue';
import { toBech32 } from '@cosmjs/encoding';

const require = createRequire(import.meta.url);
const file = 'lib/components/TokenConvert/index.vue';
const source = readFileSync(file, 'utf8');
const { descriptor } = parse(source);
const { content } = compileScript(descriptor, { id: 'convert' });
const code = buildSync({
    stdin: { contents: content, loader: 'ts', resolveDir: 'lib/components/TokenConvert' },
    platform: 'node', format: 'cjs', bundle: true, write: false, packages: 'external',
    external: ['../../wallet/*'],
}).outputFiles[0].text;

const balance = '2000000000000000001';
const dora = { denom: 'peaka', ibcDenom: 'ibc/DORA', decimals: 18, sourceChannelId: 'channel-2' };
const osmo = { denom: 'uosmo', ibcDenom: 'uosmo', decimals: 6 };
const flush = () => new Promise(resolve => setImmediate(resolve));

function fixture(t) {
    const sent = [], requests = [], timers = new Set();
    const stargate = {
        simulate: async () => 100,
        async signAndBroadcast(_, [msg]) { sent.push(msg); return { code: 1 }; },
    };
    const mocks = {
        'vue': { ...require('vue'), onUnmounted() {} },
        'osmojs': { ...require('osmojs'), getSigningOsmosisClient: async () => stargate },
        '../../wallet/Wallet': {
            WalletName: { Keplr: 'Keplr' },
            readWallet: () => ({ cosmosAddress: toBech32('cosmos', new Uint8Array(20)) }),
        },
        '../../wallet/UniClient': { UniClient: class {
            async execute(_, tx) { sent.push(tx.messages[0]); return {}; }
        } },
        'cross-fetch': async (url, { signal }) => {
            if (url.includes('/estimate/')) {
                return new Promise(resolve => requests.push({
                    url: new URL(url), signal,
                    reply: amount => resolve({ ok: true, json: async () => ({ token_out_amount: amount }) }),
                }));
            }
            return { ok: true, json: async () => ({
                account: { account_number: '9', sequence: '1' }, balances: [], pools: [], params: { bond_denom: 'peaka' },
                block: { header: { chain_id: 'osmosis-1' } }, default_node_info: { network: 'test' },
            }) };
        },
    };
    const mod = { exports: {} };
    const load = name => mocks[name] ?? require(name);
    new Function('module', 'exports', 'require', 'window', 'setTimeout', 'clearTimeout', code)(
        mod, mod.exports, load, { getOfflineSigner() {} },
        fn => { timers.add(fn); return fn; }, fn => timers.delete(fn)
    );
    const scope = effectScope();
    t.after(() => scope.stop());
    const api = scope.run(() => mod.exports.default.setup({ endpoint: 'https://test', chainName: 'dora' }, { expose() {}, emit() {} }));
    api.open.value = true;
    api.sender.value = { cosmosAddress: toBech32('cosmos', new Uint8Array(20)) };
    api.localChainInfo.value = { bech32_prefix: 'dora' };
    api.osmosisPathInfo.value = {
        chain_1: { chain_name: 'dora' },
        channels: [{ chain_1: { port_id: 'transfer', channel_id: 'channel-1' }, chain_2: { channel_id: 'channel-2' } }],
    };
    api.localBalances.value = [{ denom: dora.denom, amount: balance }];
    api.osmoBalances.value = [{ denom: dora.ibcDenom, amount: balance }, { denom: osmo.denom, amount: '10000000' }];
    api.allPools.value = [{
        id: '17', pool_assets: [dora, osmo].map(x => ({
            token: { denom: x.ibcDenom, amount: '999999999999999999999' }, weight: '1',
        })), pool_params: { swap_fee: '0.003' }, total_shares: { amount: '123' },
    }];
    api.swapIn.value = dora;
    api.swapOut.value = osmo;
    api.recipient.value = toBech32('dora', new Uint8Array(20));
    const input = (field, value) => {
        // Use the template's actual input type with Vue's directive. type=number
        // changes the assigned value before any application code gets to see it.
        const type = source.match(new RegExp('<input\\s+v-model="' + field + '"\\s+type="([^"]+)"'))[1];
        const events = {};
        const el = { value, type, addEventListener(name, fn) { events[name] = fn; } };
        vModelText.created(el, { modifiers: {} }, { props: { type, 'onUpdate:modelValue': v => api[field].value = v } });
        events.input({ target: el });
    };
    const tick = async () => {
        await flush();
        for (const fn of [...timers]) { timers.delete(fn); fn(); }
        await flush();
    };
    return { api, sent, requests, input, tick, stargate };
}

for (const name of ['Deposit', 'Withdraw']) {
    test('TokenConvert ' + name + ' preserves all 18 decimals through Vue, balance checks and IBC message creation', async t => {
        const { api, sent, input } = fixture(t);
        const field = name.toLowerCase() + 'Amount';
        api.view.value = name.toLowerCase();
        if (name === 'Withdraw') {
            api.swapIn.value = osmo;
            api.swapOut.value = dora;
        }
        for (const [value, expected] of [['1.000000000000000001', '1000000000000000001'],
            ['0.000000000000000001', '1'], ['2.000000000000000001', balance]]) {
            input(field, value);
            assert.equal(api['disable' + name].value, false);
            await api['do' + name]();
            assert.equal(sent.at(-1)?.value.token.amount, expected);
        }
        for (const value of ['2.000000000000000002', '.0000000000000000001', '1e0', 'NaN', '-1', '0', '']) {
            input(field, value);
            assert.equal(api['disable' + name].value, true, value);
            await api['do' + name]();
        }
        assert.equal(sent.length, 3);
    });
}

test('TokenConvert Swap binds the exact input to its route and rounds the 99% minimum up in base units', async t => {
    const { api, sent, input, tick, requests } = fixture(t);
    api.view.value = 'swap';
    input('amountIn', '1.000000000000000001');
    await tick();
    assert.equal(api.amountIn.value, '1.000000000000000001');
    assert.equal(requests.length, 1);
    const { url, reply } = requests[0];
    assert.equal(url.pathname, '/osmosis/poolmanager/v1beta1/17/estimate/single_pool_swap_exact_amount_in');
    assert.equal(url.searchParams.get('token_in'), '1000000000000000001ibc/DORA');
    assert.equal(url.searchParams.get('token_out_denom'), 'uosmo');
    reply('1234567');
    await flush();
    await api.doSwap();
    assert.equal(sent[0].value.tokenIn.amount, '1000000000000000001');
    assert.equal(sent[0].value.tokenOutMinAmount, '1222222');
});

test('TokenConvert uses the full balance and output without rounding 18-decimal display or scaling the quote twice', async t => {
    const { api, sent, input, tick, requests } = fixture(t);
    assert.equal(api.showBalance(dora.denom, 18, api.localBalances.value), '2.000000000000000001');
    assert.equal(api.showBalance(dora.ibcDenom, 18), '2.000000000000000001');
    api.swapIn.value = osmo;
    api.swapOut.value = dora;
    api.view.value = 'swap';
    input('amountIn', '0.000001');
    await tick();
    assert.equal(requests[0].url.searchParams.get('token_in'), '1uosmo');
    assert.equal(requests[0].url.searchParams.get('token_out_denom'), dora.ibcDenom);
    requests[0].reply('1000000000000000001');
    await flush();
    assert.equal(api.displayAmount(api.quote.value.amount, 18), '1.000000000000000001');
    await api.doSwap();
    assert.equal(sent[0].value.tokenIn.amount, '1');
    assert.equal(sent[0].value.tokenOutMinAmount, '990000000000000001');
});

test('TokenConvert only requests an open valid swap and ignores stale responses after edits, token changes and closure', async t => {
    const { api, sent, input, tick, requests } = fixture(t);
    input('amountIn', '1');
    await tick();
    api.open.value = false;
    api.view.value = 'swap';
    await tick();
    input('amountIn', '');
    api.open.value = true;
    for (const invalid of ['2.000000000000000002', '.0000000000000000001', '1e0', 'NaN', '-1', '0', '']) {
        input('amountIn', invalid);
        await tick();
        await api.doSwap();
    }
    assert.equal(requests.length, 0);
    for (const v of ['0.1', '0.12', '0.123']) input('amountIn', v);
    await tick();
    assert.equal(requests.length, 1);
    input('amountIn', '2.000000000000000001');
    assert.ok(requests[0].signal.aborted);
    await tick();
    assert.equal(requests[1].url.searchParams.get('token_in'), balance + dora.ibcDenom);
    requests[1].reply('1');
    await flush();
    requests[0].reply('999');
    await flush();
    assert.equal(api.quote.value.minimum, '1');
    input('amountIn', '1');
    assert.equal(api.disabled.value, true);
    await tick();
    api.selectOutput(dora);
    assert.ok(requests[2].signal.aborted);
    requests[2].reply('32');
    await flush();
    await api.doSwap();
    api.selectOutput(osmo);
    input('amountIn', '1');
    await tick();
    api.open.value = false;
    assert.ok(requests[3].signal.aborted);
    requests[3].reply('77');
    await flush();
    assert.equal(api.disabled.value, true);
    await api.doSwap();
    assert.equal(sent.length, 0);
});

test('TokenConvert rejects missing, numeric, malformed or zero quotes and rechecks the input after simulation', async t => {
    const { api, sent, input, tick, requests, stargate } = fixture(t);
    api.view.value = 'swap';
    for (const value of [undefined, Number.MAX_SAFE_INTEGER + 1, '-1', '1.1', '1e3', '0']) {
        input('amountIn', '1');
        await tick();
        requests.at(-1).reply(value);
        await flush();
        assert.equal(api.disabled.value, true);
        assert.match(api.quoteError.value, /unavailable/);
        await api.doSwap();
        input('amountIn', '');
    }
    input('amountIn', '1');
    await tick();
    requests.at(-1).reply('100');
    await flush();
    let simulations = 0;
    stargate.simulate = async () => { simulations++; input('amountIn', '1.1'); return 10; };
    await api.doSwap();
    assert.equal(simulations, 1);
    assert.equal(sent.length, 0);
});

test('TokenConvert derives the withdrawal recipient after loading the destination and rejects other networks', async t => {
    const { api, sent, input } = fixture(t);
    api.client.fetchAssetsList = async () => ({ assets: [] });
    api.client.fetchIBCPaths = async () => [];
    let ready;
    api.client.fetchChainInfo = () => new Promise(resolve => { ready = resolve; });
    const initializing = api.initData();
    assert.equal(api.recipient.value, '');
    ready({ bech32_prefix: 'dora', slip44: 118 });
    await initializing;
    await flush();
    assert.equal(api.recipient.value, toBech32('dora', new Uint8Array(20)));
    api.view.value = 'withdraw';
    api.swapOut.value = dora;
    api.osmoBalances.value = [{ denom: dora.ibcDenom, amount: balance }];
    input('withdrawAmount', '1');
    assert.equal(api.disableWithdraw.value, false);
    for (const address of ['dora1invalid', toBech32('cosmos', new Uint8Array(20))]) {
        input('recipient', address);
        assert.equal(api.disableWithdraw.value, true);
        await api.doWithdraw();
    }
    assert.equal(sent.length, 0);
});
