<script setup lang="ts">
import { parseAccountNumber, parseSequence } from "../../utils/accountNumber";
import { computed, nextTick, onMounted, onUnmounted, watch, ref, shallowRef } from 'vue';
import { Icon } from '@iconify/vue';
import { fromBech32, toBech32, toHex } from '@cosmjs/encoding';
import { sha256 } from '@cosmjs/crypto';
import ChainRegistryClient from '@ping-pub/chain-registry-client';
import {
    Asset,
    Chain,
    IBCInfo,
} from '@ping-pub/chain-registry-client/dist/types';
import {
    getBalance,
    getStakingParam,
    getOsmosisPools,
    estimateSwapAmountIn,
    getLatestBlock,
    getChainId,
    getAccount,
    getTxByHash,
} from '../../utils/http';
import {
    ConnectedWallet,
    WalletName,
    createWallet,
    readWallet,
    writeWallet,
} from '../../wallet/Wallet';
import { Coin } from '../../utils/type';
import { osmosis, ibc, getSigningOsmosisClient } from 'osmojs';
import { tokens, type TokenConfig } from './tokens';
import { TokenUnitConverter } from '../../utils/TokenUnitConverter';
import type { StdFee } from '@cosmjs/stargate';
import Long from 'long';
import BigNumber from 'bignumber.js';
import { UniClient } from '../../wallet/UniClient';

const props = defineProps({
    chainName: { type: String, required: true },
    endpoint: { type: String, required: true },
    hdPath: String,
});
const OSMOSIS_RPC = 'https://rpc.osmosis.zone';
const OSMOSIS_REST = 'https://lcd.osmosis.zone';
const DEFAULT_HDPATH = "m/44'/118/0'/0/0";

const view = ref('connect'); // [connect, swap, deposit, withdraw]

function switchView(v: string) {
    view.value = v;
}

// variables
const direction = ref('buy');
const sending = ref(false); // show status on send tx
const open = ref(false);
let operationRevision = 0;
let reconnectKeplr = false;
const error = ref('');
const noRoute = ref(false);
const osmosisPathInfo = ref({} as IBCInfo);
const defaultDenom = ref('');
const sender = ref({} as ConnectedWallet);

const localBalances = ref([] as Coin[]);
const osmoBalances = ref([] as Coin[]);
const localChainInfo = ref({} as Chain);
const localCoinInfo = ref([] as Asset[]);
const swapIn = ref({} as TokenConfig | undefined);
const swapOut = ref({} as TokenConfig | undefined);
const amountIn = ref('');
interface SwapPool {
    id: string;
    pool_assets?: { token: Coin }[];
    total_shares: Coin;
    pool_params?: { swap_fee: string };
}
const allPools = ref<SwapPool[]>([]);
const client = new ChainRegistryClient();

// A round owns both its requests and the values from which messages are built.
// A retry, even for the same wallet and URL, must not inherit an older response.
function invalidate() {
    operationRevision++;
    view.value = 'connect';
    sending.value = false;
    error.value = msg.value = '';
    delay.value = step.value = 0;
    amountIn.value = depositAmount.value = withdrawAmount.value = recipient.value = '';
    localChainInfo.value = {} as Chain;
    localCoinInfo.value = [];
    localBalances.value = [];
    osmoBalances.value = [];
    allPools.value = [];
    defaultDenom.value = '';
    noRoute.value = false;
    osmosisPathInfo.value = {} as IBCInfo;
    if (direction.value === 'buy') swapOut.value = undefined;
    else swapIn.value = undefined;
}

function savedWallet(): ConnectedWallet {
    try { return readWallet(props.hdPath) || {} as ConnectedWallet; }
    catch { return {} as ConnectedWallet; }
}

function captureSession() {
    const revision = operationRevision;
    const { chainName, endpoint, hdPath } = props;
    const { cosmosAddress: address, wallet } = sender.value;
    const current = () => {
        if (!open.value || operationRevision !== revision || chainName !== props.chainName ||
            endpoint !== props.endpoint || hdPath !== props.hdPath ||
            address !== sender.value.cosmosAddress || wallet !== sender.value.wallet) return false;
        // A host can also edit localStorage directly without a same-tab event.
        const stored = savedWallet();
        if (address === stored.cosmosAddress && wallet === stored.wallet) return true;
        invalidate();
        return false;
    };
    return { chainName, endpoint, hdPath, address, wallet, current };
}
type Session = ReturnType<typeof captureSession>;

async function load<T>(session: Session, request: Promise<T>, apply: (data: T) => void) {
    try {
        const data = await request;
        if (session.current()) apply(data);
    } catch {
        if (session.current()) error.value = 'Unable to load conversion data. Please retry.';
    }
}

async function refreshBalances(session: Session, osmoOnly = false) {
    if (!session.current()) return;
    const { address, endpoint } = session;
    const osmo = load(session, getBalance(OSMOSIS_REST, osmoAddress(address), { fresh: true }), res => {
        osmoBalances.value = res.balances.filter(x => !x.denom.startsWith('gamm'));
    });
    if (osmoOnly) return osmo;
    const local = load(session, getBalance(endpoint, localAddress(address), { fresh: true }), res => {
        localBalances.value = res.balances;
    });
    await Promise.all([osmo, local]);
}

async function initData() {
    invalidate();
    if (!open.value) return;
    sender.value = savedWallet();
    if (!sender.value.cosmosAddress || (reconnectKeplr && sender.value.wallet === WalletName.Keplr)) return;
    const session = captureSession();
    const { chainName, endpoint, address } = session;
    view.value = 'swap';
    const info = await client.fetchChainInfo(chainName).catch(() => undefined);
    if (!session.current()) return;
    if (!info?.bech32_prefix || (info.chain_name && info.chain_name !== chainName)) {
        error.value = 'Unable to verify the destination network.';
        return;
    }
    if (info.slip44 != null && Number(info.slip44) !== 118) {
        error.value = `Coin type ${info.slip44} is not supported`;
        return;
    }
    localChainInfo.value = info;
    recipient.value = localAddress(address);
    void refreshBalances(session);
    void load(session, client.fetchAssetsList(chainName), list => { localCoinInfo.value = list.assets; });
    void load(session, getStakingParam(endpoint, { fresh: true }), res => { defaultDenom.value = res.params.bond_denom; });
    void load(session, getOsmosisPools(OSMOSIS_REST, { fresh: true }), res => { allPools.value = res.pools; });
    void load(session, client.fetchIBCPaths(), paths => {
        const path = paths.find(x => (x.from === chainName && x.to === 'osmosis') ||
            (x.from === 'osmosis' && x.to === chainName));
        if (!path) {
            noRoute.value = true;
            return;
        }
        void load(session, client.fetchIBCPathInfo(path.path), route => {
            const from = route.chain_1?.chain_name;
            const to = route.chain_2?.chain_name;
            if (!((from === chainName && to === 'osmosis') || (from === 'osmosis' && to === chainName))) {
                error.value = 'Unable to verify the IBC route.';
                return;
            }
            osmosisPathInfo.value = route;
        });
    });
}

function osmoAddress(addr?: string) {
    if (!addr) return '';
    const { data } = fromBech32(addr, 1023);
    return toBech32('osmo', data);
}

function localAddress(addr?: string) {
    if (!addr) return '';
    const { data } = fromBech32(addr, 1023);
    const prefix = localChainInfo.value?.bech32_prefix || 'cosmos';
    return toBech32(prefix, data);
}

function displayAmount(amount: string, decimals: number) {
    return new BigNumber(amount).shiftedBy(-decimals).toFixed();
}

function showBalance(denom?: string, decimals = 0, balances = osmoBalances.value) {
    const amount = balances.find(x => x.denom === denom)?.amount;
    return typeof amount === 'string' && /^\d+$/.test(amount) ? displayAmount(amount, decimals) : '0';
}

function checkedAmount(text: string, token: TokenConfig | undefined, local = false) {
    if (!token) return;
    const denom = local ? token.denom : token.ibcDenom;
    const balance = (local ? localBalances : osmoBalances).value.find(x => x.denom === denom)?.amount;
    const amount = TokenUnitConverter.transactionAmount(text, token.decimals);
    if (amount && typeof balance === 'string' && /^\d+$/.test(balance) && new BigNumber(amount).lte(balance)) {
        return { denom, amount };
    }
}

function findTokenUrl(coinInfo?: Asset) {
    const url =
        coinInfo?.logo_URIs?.svg ||
        coinInfo?.logo_URIs?.png ||
        coinInfo?.logo_URIs?.jpeg;
    return url
        ? url.replace(
            'https://raw.githubusercontent.com/cosmos/chain-registry/master',
            'https://registry.ping.pub'
        )
        : '';
}

const localTokenOnOsmosis = computed(() => {
    const channel = osmosisPathInfo.value.channels?.find(
        (x) => x.chain_1.port_id === 'transfer'
    );
    const channelId =
        osmosisPathInfo.value.chain_1?.chain_name === 'osmosis'
            ? channel?.chain_1.channel_id
            : channel?.chain_2.channel_id;
    const localCoin = localCoinInfo.value.find(x => x.base === defaultDenom.value);
    const unit = localCoin?.denom_units.find(x => x.denom === localCoin.display);
    if (!channelId || !localCoin || !unit || !Number.isInteger(unit.exponent) ||
        unit.exponent < 0 || unit.exponent > 255) return [];
    const ibcDenom = toHex(
        sha256(
            new TextEncoder().encode(
                `transfer/${channelId}/${defaultDenom.value}`
            )
        )
    ).toUpperCase();
    return [{
        denom: defaultDenom.value,
        symbol: localCoin.symbol || '',
        ibcDenom: `ibc/${ibcDenom}`,
        sourceChannelId: channelId,
        decimals: unit.exponent,
        coinImageUrl: findTokenUrl(localCoin),
    }];
});

const localSourceChannelID = computed(() => {
    const channel = osmosisPathInfo.value.channels?.find(
        (x) => x.chain_1.port_id === 'transfer'
    );
    const channelId =
        osmosisPathInfo.value.chain_1?.chain_name === 'osmosis'
            ? channel?.chain_2.channel_id
            : channel?.chain_1.channel_id;
    return channelId;
});

const withdrawable = computed(() => {
    return (
        localTokenOnOsmosis.value.findIndex(
            (x) => x.denom === swapOut.value?.denom
        ) > -1
    );
});

const depositable = computed(() => {
    return (
        localTokenOnOsmosis.value.findIndex(
            (x) => x.denom === swapIn.value?.denom
        ) > -1
    );
});

const inTokens = computed(() => {
    if (direction.value === 'buy') {
        swapIn.value = tokens[0];
        return tokens;
    } else {
        swapIn.value = localTokenOnOsmosis.value[0];
        return localTokenOnOsmosis.value;
    }
});

const outTokens = computed(() => {
    if (direction.value === 'buy') {
        swapOut.value = localTokenOnOsmosis.value[0];
        return localTokenOnOsmosis.value;
    } else {
        swapOut.value = tokens[0];
        return tokens;
    }
});

function selectInput(v: TokenConfig) {
    swapIn.value = v;
    amountIn.value = '';
}

function selectOutput(v: TokenConfig) {
    swapOut.value = v;
    amountIn.value = '';
}

const pool = computed(() => {
    // find the available pools and sort by liquidity depth
    const a = allPools.value
        .filter(x => x.pool_assets?.some(a => a.token.denom === swapIn.value?.ibcDenom))
        .filter(x => x.pool_assets?.some(a => a.token.denom === swapOut.value?.ibcDenom))
        .sort(
            (a, b) =>
                new BigNumber(b.total_shares.amount).comparedTo(a.total_shares.amount) ?? 0
        );
    return a.length > 0 ? a[0] : null;
});

function switchDirection() {
    amountIn.value = '';
    direction.value = direction.value === 'buy' ? 'sell' : 'buy';
}

// The pool manager quotes this specific route using base-unit integers, including
// the pool's actual weights and fee. Never derive a limit from a displayed price.
const swapRequest = computed(() => {
    if (!open.value || view.value !== 'swap') return;
    const tokenIn = checkedAmount(amountIn.value, swapIn.value);
    const out = swapOut.value;
    const poolId = pool.value?.id;
    if (!tokenIn || !out?.ibcDenom || tokenIn.denom === out.ibcDenom ||
        typeof poolId !== 'string' || !/^[1-9]\d*$/.test(poolId) || BigInt(poolId) > 18446744073709551615n) return;
    return { tokenIn, tokenOutDenom: out.ibcDenom, decimals: out.decimals, poolId };
});

const quote = shallowRef<{ amount: string; minimum: string }>();
const quoteError = ref('');
watch(swapRequest, (request, _, cleanup) => {
    quote.value = undefined;
    quoteError.value = '';
    if (!request) return;
    const cancel = new AbortController();
    const session = captureSession();
    const timer = setTimeout(async () => {
        try {
            const amount = await estimateSwapAmountIn(OSMOSIS_REST, request.poolId, request.tokenIn, request.tokenOutDenom, cancel);
            if (!session.current() || request !== swapRequest.value || cancel.signal.aborted) return;
            // Round up so the limit cannot allow more than 1% slippage, even on dust.
            const minimum = new BigNumber(amount).times(99).shiftedBy(-2).toFixed(0, BigNumber.ROUND_CEIL);
            quote.value = { amount, minimum };
        } catch {
            if (session.current() && request === swapRequest.value) quoteError.value = 'Quote unavailable. Edit the amount to retry.';
        }
    }, 350);
    cleanup(() => { clearTimeout(timer); cancel.abort(); });
}, { flush: 'sync' });

const disabled = computed(() => sending.value || !quote.value);
const swapFee = computed(() => new BigNumber(pool.value?.pool_params?.swap_fee ?? '0').shiftedBy(2).toFixed());

async function doSwap() {
    const request = swapRequest.value;
    const current = quote.value;
    if (sending.value || !request || !current) return;
    const session = captureSession();
    const active = () => session.current() && request === swapRequest.value && current === quote.value;
    sending.value = true;
    try {
        const latest = await getLatestBlock(OSMOSIS_REST, { fresh: true });
        if (!active()) return;
        const stargateClient = await getSigningOsmosisClient({
            rpcEndpoint: OSMOSIS_RPC,
            // @ts-ignore
            signer: window.getOfflineSigner(latest.block.header.chain_id),
        });
        const address = osmoAddress(session.address);
        if (!active() || !address) return;
        const { swapExactAmountIn } = osmosis.gamm.v1beta1.MessageComposer.withTypeUrl;
        const msg = swapExactAmountIn({
            sender: address,
            routes: [{ poolId: Long.fromString(request.poolId, true), tokenOutDenom: request.tokenOutDenom }],
            tokenIn: request.tokenIn,
            tokenOutMinAmount: current.minimum,
        });

        const gas = await stargateClient.simulate(address, [msg], '');
        if (!active()) return;

        const fee: StdFee = {
            amount: [
                {
                    denom: 'uosmo',
                    amount: '864',
                },
            ],
            gas: (gas * 1.25).toFixed(),
        };
        const response = await stargateClient.signAndBroadcast(
            address,
            [msg],
            fee,
            'Token Convert from ping.pub'
        );
        if (!session.current()) return;
        if (response.code === 0) {
            showResult(response.transactionHash, session);
            await refreshBalances(session, true);
        } else {
            if (response.rawLog) error.value = response.rawLog;
        }
    } catch (err) {
        if (session.current()) error.value = err instanceof Error ? err.message : String(err);
    } finally {
        if (session.current()) sending.value = false;
    }
}

// deposit logic
const depositAmount = ref('');

const depositCoin = computed(() => checkedAmount(depositAmount.value, swapIn.value, true));
const disableDeposit = computed(() => sending.value || !depositCoin.value || !localSourceChannelID.value);

async function doDeposit() {
    const token = depositCoin.value;
    const sourceChannel = localSourceChannelID.value;
    if (disableDeposit.value || !token || !sourceChannel) return;
    const session = captureSession();
    const assertActive = () => {
        if (!session.current() || token !== depositCoin.value || sourceChannel !== localSourceChannelID.value)
            throw Error('Operation cancelled before broadcast');
    };
    sending.value = true;

    try {
        const address = localAddress(session.address);

        if (!swapIn.value || !address) return;

        const chainId = await getChainId(session.endpoint, { fresh: true });
        assertActive();
        const acc = await getAccount(session.endpoint, address, { fresh: true });
        const timeout = Date.now() + 3600000;
        assertActive();
        const tx = {
            chainId,
            signerAddress: address,
            messages: [
                {
                    typeUrl: '/ibc.applications.transfer.v1.MsgTransfer',
                    value: {
                        sourcePort: 'transfer',
                        sourceChannel,
                        token,
                        sender: address,
                        receiver: osmoAddress(address),
                        timeoutTimestamp: `${timeout}000000`,
                    },
                },
            ],
            fee: {
                gas: '200000',
                amount: [{ amount: '5000', denom: token.denom }],
            },
            memo: '',
            signerData: {
                chainId,
                accountNumber: parseAccountNumber(acc.account.account_number),
                sequence: parseSequence(acc.account.sequence),
            },
        };

        const client = new UniClient(session.wallet || WalletName.Keplr, { chainId });

        const response = await client.execute(session.endpoint, tx, undefined, undefined, undefined, {assertActive});
        if (session.current() && response.tx_response?.code === 0) {
            setTimeout(() => refreshBalances(session), 6000);
        }
    } catch (e) {
        if (!session.current()) return;
        const message = e instanceof Error ? e.message : String(e);
        error.value = message;
        if (!(e as any)?.txhash && !(e as any)?.previousTxhash) setTimeout(() => {
            if (session.current() && error.value === message) error.value = '';
        }, 5000);
    } finally {
        if (session.current()) sending.value = false;
    }
}

// withdraw logic
const withdrawAmount = ref('');
const recipient = ref('');
const validRecipient = computed(() => {
    try {
        return fromBech32(recipient.value, 1023).prefix === localChainInfo.value.bech32_prefix;
    } catch { return false; }
});
const withdrawCoin = computed(() => checkedAmount(withdrawAmount.value, swapOut.value));
const disableWithdraw = computed(() => sending.value || !validRecipient.value || !withdrawCoin.value || !swapOut.value?.sourceChannelId);
async function doWithdraw() {
    const token = withdrawCoin.value;
    const sourceChannel = swapOut.value?.sourceChannelId;
    if (disableWithdraw.value || !token || !sourceChannel) return;
    const session = captureSession();
    const receiver = recipient.value;
    const active = () => session.current() && token === withdrawCoin.value &&
        sourceChannel === swapOut.value?.sourceChannelId && receiver === recipient.value && validRecipient.value;
    sending.value = true;
    try {
        const latest = await getLatestBlock(OSMOSIS_REST, { fresh: true });
        if (!active()) return;
        const stargateClient = await getSigningOsmosisClient({
            rpcEndpoint: OSMOSIS_RPC,
            // @ts-ignore
            signer: window.getOfflineSigner(latest.block.header.chain_id),
        });
        const address = osmoAddress(session.address);

        if (!active() || !address) return;

        const timeout = Date.now() + 3600000;
        const { transfer } =
            ibc.applications.transfer.v1.MessageComposer.withTypeUrl;
        const msg = transfer({
            sender: address,
            sourceChannel,
            sourcePort: 'transfer',
            token,
            receiver,
            timeoutTimestamp: Long.fromString(`${timeout}000000`),
            timeoutHeight: {
                revisionHeight: Long.fromNumber(0),
                revisionNumber: Long.fromNumber(0),
            },
            memo: '',
        });

        const gas = await stargateClient.simulate(address, [msg], '');
        if (!active()) return;

        const fee: StdFee = {
            amount: [
                {
                    denom: 'uosmo',
                    amount: '1864',
                },
            ],
            gas: (gas * 1.25).toFixed(),
        };
        const response = await stargateClient.signAndBroadcast(
            address,
            [msg],
            fee,
            'Convert on ping.pub'
        );
        if (!session.current()) return;
        if (response.code === 0) {
            await refreshBalances(session);
        } else {
            if (response.rawLog) error.value = response.rawLog;
        }
    } catch (err) {
        if (session.current()) error.value = err instanceof Error ? err.message : String(err);
    } finally {
        if (session.current()) sending.value = false;
    }
}

async function connect() {
    if (!open.value || sending.value) return;
    sender.value = savedWallet();
    const session = captureSession();
    sending.value = true;
    try {
        const latest = await getLatestBlock(session.endpoint, { fresh: true });
        if (!session.current()) return;
        const hdPath = session.hdPath || DEFAULT_HDPATH;
        const wa = createWallet(WalletName.Keplr, { chainId: latest.block.header.chain_id, hdPath });
        const [first] = await wa.getAccounts();
        if (!session.current() || !first) return;
        // writeWallet notifies this component and any other open instances.
        writeWallet({ wallet: WalletName.Keplr, cosmosAddress: first.address, hdPath }, hdPath);
    } catch (err) {
        if (session.current()) error.value = err instanceof Error ? err.message : String(err);
    } finally {
        if (session.current()) sending.value = false;
    }
}

const delay = ref(0);
const step = ref(0);
const msg = ref('');
const sleep = 6000;
let receiptRevision = 0;
const emit = defineEmits(['completed']);

function showResult(hash: string, session: Session) {
    const receipt = ++receiptRevision;
    view.value = 'submitting';
    delay.value = 1;
    step.value = 20;
    error.value = '';
    msg.value = 'Processing...';
    setTimeout(() => {
        fetchTx(hash, () => session.current() && receiptRevision === receipt && view.value === 'submitting');
    }, sleep);
}

function fetchTx(tx: string, current: () => boolean) {
    if (!current()) return;
    delay.value += 1;
    step.value += 20;
    getTxByHash(OSMOSIS_REST, tx)
        .then((res) => {
            if (!current()) return;
            step.value = 100;
            if (res.tx_response.code > 0) {
                error.value = res.tx_response.raw_log;
            } else {
                msg.value = `Congratulations! Swap completed successfully.`;
                emit('completed', { hash: tx, });
            }
        })
        .catch(() => {
            if (!current()) return;
            if (delay.value < 5) {
                setTimeout(() => fetchTx(tx, current), sleep);
            } else {
                error.value = 'Timeout';
            }
        });
}

// Invalidate synchronously. Coalesce prop updates delivered together by the host.
watch(open, visible => { if (!visible) invalidate(); }, { flush: 'sync' });
watch([() => sender.value.cosmosAddress, () => sender.value.wallet], invalidate, { flush: 'sync' });
watch([() => props.chainName, () => props.endpoint, () => props.hdPath], () => {
    invalidate();
    const revision = operationRevision;
    if (open.value) void nextTick(() => {
        if (open.value && revision === operationRevision) void initData();
    });
}, { flush: 'sync' });

function walletChanged(event: Event) {
    const key = event.type === 'storage' ? (event as StorageEvent).key : (event as CustomEvent).detail;
    if (key != null && key !== (props.hdPath || DEFAULT_HDPATH)) return;
    reconnectKeplr = false;
    if (open.value) void initData();
}

function keplrChanged() {
    // The address cached by the host may still refer to the previous Keplr key.
    reconnectKeplr = true;
    if (open.value && (!sender.value.wallet || sender.value.wallet === WalletName.Keplr)) invalidate();
}

onMounted(() => {
    window.addEventListener('storage', walletChanged);
    window.addEventListener('ping-wallet-change', walletChanged);
    window.addEventListener('keplr_keystorechange', keplrChanged);
});
onUnmounted(() => {
    invalidate();
    window.removeEventListener('storage', walletChanged);
    window.removeEventListener('ping-wallet-change', walletChanged);
    window.removeEventListener('keplr_keystorechange', keplrChanged);
});
</script>
<template>
    <div>
        <!-- modal content -->
        <input v-model="open" type="checkbox" id="PingTokenConvert" class="modal-toggle" @change="open && initData()" />

        <label for="PingTokenConvert" class="modal cursor-pointer">
            <label class="modal-box dark:bg-[#2a2a3a] rounded-lg" for="">
                <div v-show="view === 'swap'">
                    <div class="absolute right-4 top-4 dropdown dropdown-end dropdown-hover">
                        <label tabindex="0" class="text-info">
                            <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24"
                                class="w-6 h-6 stroke-current">
                                <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2"
                                    d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z"></path>
                            </svg>
                        </label>
                        <div tabindex="0"
                            class="card compact dropdown-content dark:bg-info-content bg-slate-300 shadow rounded-box w-64 z-40">
                            <div class="card-body">
                                <ul class="text-right">
                                    <li>Liquidity is provided by Osmosis</li>
                                    <li>Powered by Ping.pub</li>
                                </ul>
                            </div>
                        </div>
                    </div>
                    <h3 class="text-xl font-semibold">Token Convert</h3>
                    <div v-if="noRoute || chainName === 'osmosis'" class="text-error mt-3">
                        <span>This feature is not available [{{
                            chainName
                        }}]</span>
                    </div>
                    <div
                        class="flex items-center relative h-14 bg-gray-100 dark:bg-[#232333] rounded-tl-lg rounded-tr-lg mt-4">
                        <div class="dropdown">
                            <label tabindex="0" class="flex items-center h-12 px-4 cursor-pointer">
                                <img :src="swapIn?.coinImageUrl" class="w-8 h-8 mr-3 rounded-full" />
                                <div class="text-lg font-semibold mr-2">
                                    {{ swapIn?.symbol }}
                                </div>
                                <Icon icon="mdi:chevron-down" class="text-lg" />
                            </label>
                            <div tabindex="0" class="dropdown-content shadow bg-base-100 rounded-lg w-64 z-40">
                                <div class="py-2">
                                    <div v-for="(item, index) in inTokens" :key="index"
                                        class="flex items-center px-4 py-2 hover:bg-gray-200 dark:hover:bg-[#232333] cursor-pointer"
                                        @click="selectInput(item)">
                                        <img class="w-7 h-7 rounded-full mr-2" :src="item.coinImageUrl" />
                                        <div class="flex-1 text-sm">
                                            {{ item.symbol }}
                                        </div>
                                        <div class="text-sm font-semibold text-gray-600">
                                            {{
                                                showBalance(
                                                    item.ibcDenom || item.denom,
                                                    item.decimals
                                                )
                                            }}
                                        </div>
                                    </div>
                                </div>
                            </div>
                        </div>
                        <input v-model="amountIn" type="text" inputmode="decimal" :disabled="sending" placeholder="1"
                            class="input min-w-0 bg-transparent flex-1 h-14 text-right text-lg font-bold" />
                    </div>

                    <div class="flex items-center py-2 px-4 bg-gray-200 dark:bg-[#171721] rounded-bl-lg rounded-br-lg">
                        <div class="mr-3 text-sm">Balance:</div>
                        <div class="text-base font-semibold">
                            {{
                                showBalance(swapIn?.ibcDenom, swapIn?.decimals)
                            }}
                        </div>
                        <Icon v-if="depositable" icon="mdi:plus-box-outline" class="ml-2 cursor-pointer"
                            @click="switchView('deposit')" />
                    </div>

                    <!-- switch btn -->
                    <div class="flex items-center justify-center -mt-3 -mb-3">
                        <div class="inline-block px-4 cursor-pointer" @click="switchDirection">
                            <Icon icon="mdi:arrow-down-circle" color="#676cf6"
                                class="text-4xl dark:bg-gray-50 rounded-full origin-center duration-300 transform hover:rotate-180" />
                        </div>
                    </div>

                    <div class="flex items-center h-14 rounded-tl-lg rounded-tr-lg bg-gray-100 dark:bg-[#232333]">
                        <div v-if="outTokens.length === 0">
                            <span v-if="error" class="text-red-500">No tradable tokens found.</span>
                            <button v-else class="btn btn-ghost" :class="{ 'loading relative start-0': sending }">
                                loading...
                            </button>
                        </div>
                        <div v-if="outTokens && outTokens.length > 0" class="dropdown">
                            <label tabindex="0" class="flex items-center h-12 px-4 cursor-pointer">
                                <img :src="swapOut?.coinImageUrl" class="w-8 h-8 mr-3 rounded-full" />
                                <div class="text-lg font-semibold mr-2">
                                    {{ swapOut?.symbol }}
                                </div>
                                <Icon icon="mdi:chevron-down" class="text-lg" />
                            </label>
                            <div tabindex="0" class="compact dropdown-content shadow bg-base-100 w-64 rounded-lg">
                                <div class="py-2 max-h-40 overflow-y-auto">
                                    <div v-for="(item, index) in outTokens" :key="index" @click="selectOutput(item)"
                                        class="flex items-center px-4 py-2 max-h-36 overflow-y-auto hover:bg-gray-200 dark:hover:bg-[#232333] cursor-pointer">
                                        <img class="w-7 h-7 rounded-full mr-2" :src="item.coinImageUrl" />
                                        <div class="flex-1 text-sm">
                                            {{ item.symbol }}
                                        </div>
                                        <div class="text-sm font-semibold text-gray-600">
                                            {{
                                                showBalance(
                                                    item.ibcDenom || item.denom,
                                                    item.decimals
                                                )
                                            }}
                                        </div>
                                    </div>
                                </div>
                            </div>
                        </div>
                        <div class="flex-1 w-0 text-right font-semibold text-gray-600 dark:text-gray-50 pr-4 break-all">
                            {{ quote && swapRequest ? `≈ ${displayAmount(quote.amount, swapRequest.decimals)}` : '—' }}
                        </div>
                    </div>

                    <div class="flex items-center py-2 px-4 bg-gray-200 dark:bg-[#171721] rounded-bl-lg rounded-br-lg">
                        <div class="mr-3 text-sm dark:text-gray-400">
                            Balance:
                        </div>
                        <div class="text-base font-semibold dark:text-gray-200">
                            {{
                                showBalance(
                                    swapOut?.ibcDenom,
                                    swapOut?.decimals
                                )
                            }}
                        </div>
                        <Icon v-if="withdrawable" icon="mdi:minus-box-outline" class="ml-2 cursor-pointer"
                            @click="switchView('withdraw')" />
                    </div>

                    <div class="px-4 mt-4">
                        <p v-if="quoteError" class="text-error" role="alert">{{ quoteError }}</p>
                        <div v-else-if="swapRequest" class="flex justify-between gap-2 text-sm mb-2" role="status">
                            <span>Minimum received (1% slippage)</span>
                            <span class="text-right break-all">{{ quote ? displayAmount(quote.minimum, swapRequest.decimals) + ' ' + swapOut?.symbol : 'Getting quote…' }}</span>
                        </div>
                        <div class="flex items-center justify-between">
                            <div class="text-sm text-gray-600 dark:text-gray-400">
                                Swap Fee
                            </div>
                            <div class="text-base text-gray-800 dark:text-gray-200">
                                {{ swapFee }}%
                            </div>
                        </div>
                    </div>

                    <div v-if="error" class="text-error mt-3">
                        <span style="overflow-wrap:anywhere">{{ error }}</span>
                    </div>

                    <div class="mt-5">
                        <button class="btn btn-primary w-full ping-connect-confirm capitalize text-base"
                            :disabled="disabled" @click="doSwap">
                            <span v-if="sending" class="loading loading-spinner"></span>
                            Convert
                        </button>
                    </div>
                </div>
                <!-- deposit -->
                <div v-show="view === 'deposit'">
                    <h3 class="text-xl font-semibold flex">
                        <Icon class="mt-1" icon="mdi:chevron-left" @click="switchView('swap')"></Icon>
                        Deposit
                    </h3>

                    <div class="form-control">
                        <label class="label">
                            <span class="label-text">Deposit assets into Osmosis:</span>
                            <span class="lable-text">{{
                                showBalance(swapIn?.ibcDenom, swapIn?.decimals)
                            }}</span>
                        </label>
                        <input :value="osmoAddress(sender.cosmosAddress)" readonly type="text"
                            class="input border border-gray-300 dark:border-gray-600" />
                    </div>
                    <div
                        class="flex items-center relative h-14 bg-gray-100 dark:bg-[#232333] rounded-tl-lg rounded-tr-lg mt-4">
                        <label tabindex="0" class="flex items-center h-12 px-4 cursor-pointer">
                            <img :src="swapIn?.coinImageUrl" class="w-8 h-8 mr-3 rounded-full" />
                            <div class="text-lg font-semibold mr-2">
                                {{ swapIn?.symbol }}
                            </div>
                        </label>
                        <input v-model="depositAmount" type="text" inputmode="decimal" :disabled="sending" placeholder="1"
                            class="input min-w-0 bg-transparent flex-1 h-14 text-right text-lg font-bold" />
                    </div>

                    <div
                        class="flex flex-row-reverse items-center py-2 px-4 bg-gray-200 dark:bg-[#171721] rounded-bl-lg rounded-br-lg">
                        <div class="text-base font-semibold">
                            {{
                                showBalance(
                                    swapIn?.denom,
                                    swapIn?.decimals,
                                    localBalances
                                )
                            }}
                        </div>
                        <div class="mr-3 text-sm">Balance:</div>
                    </div>

                    <div v-if="error" class="text-error mt-3">
                        <span style="overflow-wrap:anywhere">{{ error }}</span>
                    </div>

                    <div class="mt-5 flex">
                        <label class="btn mr-1" @click="switchView('swap')">
                            <svg fill="#ffffff" height="20px" width="20px" version="1.1" id="Layer_1"
                                xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"
                                viewBox="0 0 330 330" xml:space="preserve">
                                <g id="SVGRepo_bgCarrier" stroke-width="0"></g>
                                <g id="SVGRepo_tracerCarrier" stroke-linecap="round" stroke-linejoin="round"></g>
                                <g id="SVGRepo_iconCarrier">
                                    <path id="XMLID_6_"
                                        d="M165,0C74.019,0,0,74.019,0,165s74.019,165,165,165s165-74.019,165-165S255.981,0,165,0z M205.606,234.394 c5.858,5.857,5.858,15.355,0,21.213C202.678,258.535,198.839,260,195,260s-7.678-1.464-10.606-4.394l-80-79.998 c-2.813-2.813-4.394-6.628-4.394-10.606c0-3.978,1.58-7.794,4.394-10.607l80-80.002c5.857-5.858,15.355-5.858,21.213,0 c5.858,5.857,5.858,15.355,0,21.213l-69.393,69.396L205.606,234.394z">
                                    </path>
                                </g>
                            </svg>
                        </label>
                        <button class="btn btn-primary grow ping-connect-confirm capitalize text-base"
                            :disabled="disableDeposit" @click="doDeposit">
                            <span v-if="sending" class="loading loading-spinner"></span>
                            Deposit
                        </button>
                    </div>
                </div>

                <!-- withdraw -->
                <div v-show="view === 'withdraw'">
                    <h3 class="text-xl font-semibold flex">
                        <Icon class="mt-1" icon="mdi:chevron-left" @click="switchView('swap')"></Icon>
                        Withdraw
                    </h3>

                    <div
                        class="flex justify-between j items-center py-2 px-4 bg-gray-200 dark:bg-[#171721] rounded-tl-lg rounded-tr-lg mt-4">
                        <div class="text-sm">Withdrawable Balance:</div>
                        <div class="text-base font-semibold">
                            {{
                                showBalance(
                                    swapOut?.ibcDenom,
                                    swapOut?.decimals
                                )
                            }}
                        </div>
                    </div>
                    <div class="flex items-center relative h-14 bg-gray-100 dark:bg-[#232333] rounded-bl-lg rounded-br-lg">
                        <label tabindex="0" class="flex items-center h-12 px-4 cursor-pointer">
                            <img :src="swapOut?.coinImageUrl" class="w-8 h-8 mr-3 rounded-full" />
                            <div class="text-lg font-semibold mr-2">
                                {{ swapOut?.symbol }}
                            </div>
                        </label>
                        <input v-model="withdrawAmount" type="text" inputmode="decimal" :disabled="sending" placeholder="1"
                            class="input min-w-0 bg-transparent flex-1 h-14 text-right text-lg font-bold" />
                    </div>

                    <div class="form-control">
                        <label class="label">
                            <span class="label-text">Recipient on
                                {{ localChainInfo.pretty_name }}</span>
                            <span class="lable-text">{{
                                showBalance(
                                    swapOut?.denom,
                                    swapOut?.decimals,
                                    localBalances
                                )
                            }}</span>
                        </label>
                        <input v-model="recipient" type="text" :disabled="sending" class="input border border-gray-300 dark:border-gray-600" />
                        <span v-if="recipient && !validRecipient" class="text-error text-sm mt-1">
                            Enter a valid {{ localChainInfo.bech32_prefix }} address.
                        </span>
                    </div>
                    <div v-if="error" class="text-error mt-3">
                        <span style="overflow-wrap:anywhere">{{ error }}</span>
                    </div>

                    <div class="mt-5 flex">
                        <label class="btn mr-1" @click="switchView('swap')">
                            <svg fill="#ffffff" height="20px" width="20px" version="1.1" id="Layer_1"
                                xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"
                                viewBox="0 0 330 330" xml:space="preserve">
                                <g id="SVGRepo_bgCarrier" stroke-width="0"></g>
                                <g id="SVGRepo_tracerCarrier" stroke-linecap="round" stroke-linejoin="round"></g>
                                <g id="SVGRepo_iconCarrier">
                                    <path id="XMLID_6_"
                                        d="M165,0C74.019,0,0,74.019,0,165s74.019,165,165,165s165-74.019,165-165S255.981,0,165,0z M205.606,234.394 c5.858,5.857,5.858,15.355,0,21.213C202.678,258.535,198.839,260,195,260s-7.678-1.464-10.606-4.394l-80-79.998 c-2.813-2.813-4.394-6.628-4.394-10.606c0-3.978,1.58-7.794,4.394-10.607l80-80.002c5.857-5.858,15.355-5.858,21.213,0 c5.858,5.857,5.858,15.355,0,21.213l-69.393,69.396L205.606,234.394z">
                                    </path>
                                </g>
                            </svg>
                        </label>
                        <button class="btn btn-primary grow ping-connect-confirm capitalize text-base"
                            :disabled="disableWithdraw" @click="doWithdraw()">
                            <span v-if="sending" class="loading loading-spinner"></span>
                            Withdraw
                        </button>
                    </div>
                </div>

                <!-- Connect Wallet -->
                <div v-show="view === 'connect'">
                    <h3 class="text-xl font-semibold flex">Connect Wallet</h3>
                    <div class="form-control mt-5">
                        <select class="select">
                            <option>Keplr</option>
                        </select>
                    </div>

                    <div v-if="error" class="text-error mt-3">
                        <span style="overflow-wrap:anywhere">{{ error }}</span>
                    </div>

                    <div class="mt-5">
                        <button class="btn btn-primary w-full ping-connect-confirm capitalize text-base" @click="connect()">
                            <span v-if="sending" class="loading loading-spinner"></span>
                            Connect
                        </button>
                    </div>
                </div>

                <div v-show="view === 'submitting'">
                    <div class="mt-10 mb-6">
                        <div v-if="error" class="my-5 text-center text-red-500">
                            {{ error }}
                        </div>
                        <div v-else class="my-5 text-center text-lg text-green-500">
                            {{ msg }}
                        </div>
                        <div class="overflow-hidden h-5 mb-2 text-xs flex rounded bg-green-100">
                            <div :style="`width: ${step}%`"
                                class="shadow-none flex flex-col text-center whitespace-nowrap text-white justify-center bg-green-400">
                            </div>
                        </div>
                        <div class="flex items-center justify-between">
                            <div>
                                <span
                                    class="text-xs font-semibold inline-block py-1 px-2 rounded text-gray-600 dark:text-white">
                                    Submitted
                            </span>
                        </div>
                        <div class="text-right">
                            <span class="text-xs font-semibold inline-block text-gray-600 dark:text-white">
                                {{ step }}%
                            </span>
                        </div>
                    </div>
                </div>
                <div class="mb-0 text-center">
                    <label class="btn btn-link" @click="view = 'swap'">Continue</label>
                </div>
            </div>
        </label>
    </label>
</div></template>
<script lang="ts">
export default {
    name: 'TokenConvert',
};
</script>
