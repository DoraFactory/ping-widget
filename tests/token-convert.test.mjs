import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { buildSync } from 'esbuild';
import { compileScript, parse } from 'vue/compiler-sfc';
import { effectScope, reactive, vModelText } from 'vue';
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

function fixture(t, fetchData) {
    const props = reactive({ endpoint: 'https://test', chainName: 'dora' });
    const browser = Object.assign(new EventTarget(), { getOfflineSigner() {} });
    let unmount;
    const sent = [], emitted = [], requests = [], timers = new Set();
    const stargate = {
        simulate: async () => 100,
        async signAndBroadcast(_, [msg]) { sent.push(msg); return { code: 1 }; },
    };
    const mocks = {
        'vue': { ...require('vue'), onMounted(fn) { fn(); }, onUnmounted(fn) { unmount = fn; } },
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
            if (fetchData) return { ok: true, json: async () => fetchData(url) };
            return { ok: true, json: async () => ({
                account: { account_number: '9', sequence: '1' }, balances: [], pools: [], params: { bond_denom: 'peaka' },
                block: { header: { chain_id: 'osmosis-1' } }, default_node_info: { network: 'test' },
            }) };
        },
    };
    const mod = { exports: {} };
    const load = name => mocks[name] ?? require(name);
    new Function('module', 'exports', 'require', 'window', 'setTimeout', 'clearTimeout', code)(
        mod, mod.exports, load, browser,
        fn => { timers.add(fn); return fn; }, fn => timers.delete(fn)
    );
    const scope = effectScope();
    t.after(() => scope.stop());
    const api = scope.run(() => mod.exports.default.setup(props, { expose() {}, emit(...args) { emitted.push(args); } }));
    function seed() {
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
    }
    seed();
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
    return { api, sent, requests, input, tick, stargate, seed, props, browser, unmount, emitted,
        wallet: mocks['../../wallet/Wallet'], client: mocks['../../wallet/UniClient'].UniClient.prototype };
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
    const { api, sent, input, tick, requests, seed } = fixture(t);
    input('amountIn', '1');
    await tick();
    api.open.value = false;
    api.view.value = 'swap';
    await tick();
    input('amountIn', '');
    seed(); // Reopening now requires a fresh set of balances and pools.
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

// Hold one read from A until B has finished. The fetch mock deliberately ignores
// cancellation, and both rounds query the same Osmosis URLs.
function delayedInit(t, held) {
    const gate = Promise.withResolvers();
    let old = true;
    const calls = [];
    function read(kind, data) {
        calls.push([kind, old]);
        return old && kind === held ? gate.promise.then(() => data) : Promise.resolve(data);
    }
    const ctx = fixture(t, url => {
        if (url.includes('/balances/')) return read(url.includes('lcd.osmosis') ? 'osmo' : 'local', {
            balances: [{ denom: 'peaka', amount: old ? '1' : balance }],
        });
        if (url.includes('/params')) return read('staking', { params: { bond_denom: old ? 'old' : 'peaka' } });
        if (url.includes('/pools')) return read('pools', { pools: [{ id: old ? '5' : '12' }] });
        throw Error('Unexpected request ' + url);
    });
    const { api, props } = ctx;
    api.client.fetchChainInfo = chain => read('identity', { chain_name: chain, bech32_prefix: 'dora', slip44: 118 });
    api.client.fetchAssetsList = () => read('assets', { assets: [{
        base: 'peaka', symbol: old ? 'OLDCOIN' : 'NEWCOIN', display: 'dora', denom_units: [{ denom: 'dora', exponent: 18 }],
    }] });
    api.client.fetchIBCPaths = () => read('paths', [{ from: props.chainName, to: 'osmosis', path: old ? 'old' : 'new' }]);
    api.client.fetchIBCPathInfo = path => read('route', {
        chain_1: { chain_name: props.chainName }, chain_2: { chain_name: 'osmosis' },
        channels: [{ chain_1: { port_id: 'transfer', channel_id: path === 'old' ? 'channel-7' : 'channel-91' },
            chain_2: { port_id: 'transfer', channel_id: 'channel-9' } }],
    });
    return { ...ctx, gate, calls, async start() {
        void api.initData();
        await flush();
        assert.ok(calls.some(([kind]) => kind === held));
        old = false;
    } };
}

function checkNew(api) {
    assert.equal(api.localChainInfo.value.chain_name, api.props.chainName);
    assert.equal(api.localBalances.value[0]?.amount, balance);
    assert.equal(api.osmoBalances.value[0]?.amount, balance);
    assert.equal(api.defaultDenom.value, 'peaka');
    assert.equal(api.allPools.value[0]?.id, '12');
    assert.equal(api.osmosisPathInfo.value.chain_1.chain_name, api.props.chainName);
    assert.equal(api.localSourceChannelID.value, 'channel-91');
    assert.equal(api.localTokenOnOsmosis.value[0]?.symbol, 'NEWCOIN');
    assert.equal(api.error.value, '');
}

for (const held of ['identity', 'local', 'osmo', 'assets', 'staking', 'pools', 'paths', 'route']) {
    test('TokenConvert isolates a late ' + held + ' response after network change', async t => {
        const { api, props, gate, start, calls } = delayedInit(t, held);
        await start();
        props.chainName = 'newchain';
        props.endpoint = 'https://newchain';
        void api.initData();
        await flush();
        checkNew(api);
        gate.resolve();
        await flush();
        checkNew(api);
        assert.equal(calls.filter(([kind, old]) => kind === 'route' && !old).length, 1);
    });
}

for (const change of ['chainName', 'endpoint', 'hdPath', 'account', 'retry', 'close/reopen']) {
    test('TokenConvert discards the previous route on ' + change, async t => {
        const { api, props, gate, wallet, start, browser } = delayedInit(t, 'route');
        await start();
        if (change === 'account') {
            wallet.readWallet = () => ({ cosmosAddress: toBech32('cosmos', new Uint8Array(20).fill(3)) });
            browser.dispatchEvent(new CustomEvent('ping-wallet-change', { detail: "m/44'/118/0'/0/0" }));
            assert.equal(api.sender.value.cosmosAddress, wallet.readWallet().cosmosAddress);
        } else if (change === 'retry' || change === 'close/reopen') {
            if (change === 'close/reopen') { api.open.value = false; api.open.value = true; }
            void api.initData();
        } else {
            props[change] = 'new';
        }
        await flush();
        checkNew(api);
        gate.resolve();
        await flush();
        checkNew(api);
    });
}

for (const change of ['close', 'unmount', 'disconnect', 'wallet event']) {
    test('TokenConvert invalidates in-flight route on ' + change, async t => {
        const { api, start, gate, unmount, browser } = delayedInit(t, 'route');
        await start();
        if (change === 'close') api.open.value = false;
        if (change === 'unmount') unmount();
        if (change === 'disconnect') api.sender.value = {};
        if (change === 'wallet event') browser.dispatchEvent(new Event('keplr_keystorechange'));
        gate.resolve();
        await flush();
        assert.equal(api.localSourceChannelID.value, undefined);
        assert.equal(api.localBalances.value.length, 0);
        assert.deepEqual(api.osmosisPathInfo.value, {});
        assert.equal(api.disableDeposit.value, true);
    });
}

test('TokenConvert never publishes an old error over a successful retry', async t => {
    const { api, start, gate } = delayedInit(t, 'assets');
    await start();
    await api.initData();
    await flush();
    gate.reject(Error('old request failed'));
    await flush();
    checkNew(api);
});

test('TokenConvert rejects a mismatched IBC pair and accepts the matching reverse orientation', async t => {
    const { api, start, gate } = delayedInit(t, 'route');
    await start();
    gate.resolve();
    await flush();
    const route = api.osmosisPathInfo.value;
    api.client.fetchIBCPathInfo = async () => ({ ...route, chain_1: { chain_name: 'other' } });
    await api.initData();
    await flush();
    assert.equal(api.localSourceChannelID.value, undefined);
    assert.match(api.error.value, /verify the IBC/);
    api.client.fetchIBCPathInfo = async () => ({ ...route, chain_1: route.chain_2, chain_2: route.chain_1 });
    await api.initData();
    await flush();
    assert.equal(api.localSourceChannelID.value, 'channel-9');
});

test('TokenConvert checks same-tab wallet removal even without a storage event', async t => {
    const { api, start, gate, wallet } = delayedInit(t, 'route');
    await start();
    wallet.readWallet = () => ({});
    gate.resolve();
    await flush();
    assert.equal(api.localSourceChannelID.value, undefined);
    assert.equal(api.view.value, 'connect');
});

test('TokenConvert requires fresh Keplr approval after a key change without blocking another wallet', async t => {
    const { api, start, gate, wallet, browser } = delayedInit(t, 'route');
    const address = api.sender.value.cosmosAddress;
    wallet.readWallet = () => ({ wallet: 'Keplr', cosmosAddress: address });
    await start();
    api.open.value = false;
    browser.dispatchEvent(new Event('keplr_keystorechange'));
    api.open.value = true;
    await api.initData();
    assert.equal(api.view.value, 'connect');
    wallet.readWallet = () => ({ wallet: 'Leap', cosmosAddress: address });
    await api.initData();
    gate.resolve();
    await flush();
    checkNew(api);
});

test('TokenConvert drops obsolete connection approvals and preserves new session progress', async t => {
    const { api, wallet } = fixture(t);
    const gate = Promise.withResolvers();
    const writes = [];
    wallet.readWallet = () => ({});
    wallet.createWallet = () => ({ getAccounts: () => gate.promise });
    wallet.writeWallet = account => writes.push(account);
    const connect = api.connect();
    await flush();
    assert.equal(api.sending.value, true);
    api.open.value = false;
    api.open.value = true;
    api.sending.value = true;
    gate.resolve([{ address: 'old' }]);
    await connect;
    assert.deepEqual(writes, []);
    assert.equal(api.sending.value, true);
});

test('TokenConvert cancels before executing a deposit when storage changes during account lookup', async t => {
    const gate = Promise.withResolvers();
    const { api, input, wallet, sent } = fixture(t, url => url.includes('/node_info')
        ? { default_node_info: { network: 'test' } } : gate.promise);
    input('depositAmount', '1');
    const pending = api.doDeposit();
    await flush();
    wallet.readWallet = () => ({});
    gate.resolve({ account: { account_number: '9', sequence: '1' } });
    await pending;
    assert.deepEqual(sent, []);
    assert.equal(api.view.value, 'connect');
});

test('TokenConvert ignores old deposit refresh timers after reopening', async t => {
    const { api, input, client, tick, seed } = fixture(t);
    let submitted = 0;
    client.execute = async () => { submitted++; return { tx_response: { code: 0 } }; };
    input('depositAmount', '1');
    await api.doDeposit();
    assert.equal(submitted, 1);
    api.open.value = false;
    seed();
    await tick();
    assert.equal(api.localBalances.value[0].amount, balance);
    assert.equal(api.osmoBalances.value[0].amount, balance);
});

test('TokenConvert does not emit completion for an old swap while another receipt is pending', async t => {
    const gate = Promise.withResolvers();
    const { api, tick, emitted } = fixture(t, () => gate.promise);
    api.showResult('old', api.captureSession());
    await tick();
    api.showResult('new', api.captureSession());
    gate.resolve({ tx_response: { code: 0 } });
    await flush();
    assert.deepEqual(emitted, []);
    assert.equal(api.step.value, 20);
    await tick();
    assert.deepEqual(emitted, [['completed', { hash: 'new' }]]);
});
