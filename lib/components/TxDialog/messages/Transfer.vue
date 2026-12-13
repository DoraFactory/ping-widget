<script lang="ts" setup>
import { PropType, computed, ref } from 'vue';
import { getStakingParam, getDenomTraces } from '../../../utils/http';
import { Coin, CoinMetadata } from '../../../utils/type';
import ChainRegistryClient from '@ping-pub/chain-registry-client';
import { IBCPath } from '@ping-pub/chain-registry-client/dist/types';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
import { TokenUnitConverter } from '../../../utils/TokenUnitConverter';
dayjs.extend(utc);

const props = defineProps({
    endpoint: { type: String, required: true },
    sender: { type: String, required: true },
    balances: Object as PropType<Coin[]>,
    metadata: Object as PropType<Record<string, CoinMetadata>>,
    params: String,
});
const params = computed(() => JSON.parse(props.params || "{}"))

const amount = ref('');
const amountDenom = ref('');
const recipient = ref('');
const denom = ref('');
const dest = ref('');
const chains = ref([] as IBCPath[]);
const sourceChain = ref<{ channel_id: string; port_id: string }>();
const loadingDestinations = ref(false);
const destinationError = ref('');
const routeError = ref('');
let routeRevision = 0;
let listRevision = 0;
const ibcDenomTraces = ref(
    {} as Record<string, { path: string; base_denom: string }>
);

const client = new ChainRegistryClient();

const coin = computed(() => new TokenUnitConverter(props.metadata).transactionCoin(denom.value, {
    amount: amount.value,
    denom: amountDenom.value,
}));

const msgs = computed(() => {
    if (!coin.value) return [];
    const timeout = dayjs().add(1, 'hour');
    return [
        {
            typeUrl: '/ibc.applications.transfer.v1.MsgTransfer',
            value: {
                sourcePort: sourceChain.value?.port_id || '',
                sourceChannel: sourceChain.value?.channel_id || '',
                token: coin.value,
                sender: props.sender,
                receiver: recipient.value,
                timeoutTimestamp: (BigInt(timeout.utc().valueOf()) * 1000000n).toString(),
            },
        },
    ];
});
const returningVoucher = computed(() => denom.value.startsWith('ibc/'));
const destinationHint = computed(() => {
    if (routeError.value) return routeError.value;
    if (returningVoucher.value) return sourceChain.value ? 'Return channel from the token trace.' : 'Checking the return channel…';
    if (loadingDestinations.value) return 'Loading IBC destinations…';
    return destinationError.value || (!chains.value.length ? 'No IBC destination is listed for this network.' : '');
});

async function selectDest() {
    const revision = ++routeRevision;
    sourceChain.value = undefined;
    routeError.value = '';
    if (!dest.value) return;
    try {
        const info = await client.fetchIBCPathInfo(dest.value);
        if (revision !== routeRevision) return;
        const name = params.value.chain_name;
        const side = info.chain_1.chain_name === name ? 'chain_1' : info.chain_2.chain_name === name ? 'chain_2' : undefined;
        const channel = side && info.channels.find(x => x[side].port_id === 'transfer')?.[side];
        if (!channel?.channel_id) throw Error();
        sourceChain.value = channel;
    } catch {
        if (revision === routeRevision) routeError.value = 'Could not verify the selected IBC channel.';
    }
}

async function updateIBCToken() {
    dest.value = '';
    const revision = ++routeRevision;
    sourceChain.value = undefined;
    routeError.value = '';
    if (!returningVoucher.value) return;
    const token = denom.value;
    try {
        const trace = ibcDenomTraces.value[token] ?? (await getDenomTraces(props.endpoint, token.slice(4))).denom_trace;
        if (revision !== routeRevision) return;
        const [port_id, channel_id] = trace.path.split('/');
        if (port_id !== 'transfer' || !/^channel-\d+$/.test(channel_id)) throw Error();
        ibcDenomTraces.value[token] = trace;
        sourceChain.value = { port_id, channel_id };
    } catch {
        if (revision === routeRevision) routeError.value = 'Could not verify the return channel for this token.';
    }
}

const available = computed(() => {
    const base = props.balances?.find((x) => x.denom === denom.value) || {
        amount: '0',
        denom: '-',
    };
    const convert = new TokenUnitConverter(props.metadata);
    return {
        base,
        display: convert.baseToUnit(base, amountDenom.value),
    };
});

const showBalances = computed(() => {
    const convert = new TokenUnitConverter(props.metadata);
    return (
        props.balances?.map((b) => ({
            base: b,
            display: convert.baseToDisplay(b),
        })) || []
    );
});

const units = computed(() => {
    if (!props.metadata || !props.metadata[denom.value]) {
        amountDenom.value = denom.value;
        return [{ denom: denom.value, exponent: 0, aliases: [] }];
    }
    const list = props.metadata[denom.value].denom_units.sort(
        (a, b) => b.exponent - a.exponent
    );
    if (list.length > 0) amountDenom.value = list[0].denom;
    return list;
});

const isValid = computed(() => {
    let ok = true;
    let error = '';
    if (!sourceChain.value?.channel_id || !sourceChain.value.port_id) {
        ok = false;
        error = 'Destination chain is empty';
    }
    if (!recipient.value) {
        ok = false;
        error = 'Recipient is empty';
    }
    if (!coin.value) {
        ok = false;
        error = 'Enter a positive amount with no fractions of a base unit.';
    }
    return { ok, error };
});

function initial() {
    const revision = ++listRevision;
    loadingDestinations.value = true;
    destinationError.value = '';
    chains.value = [];
    dest.value = '';
    sourceChain.value = undefined;
    routeError.value = '';
    ++routeRevision;
    client.fetchIBCPaths().then((paths) => {
        if (revision !== listRevision) return;
        chains.value = paths.filter(x => x.from === params.value.chain_name || x.to === params.value.chain_name);
    }).catch(() => {
        if (revision === listRevision) destinationError.value = 'Could not load IBC destinations. Reopen the form to try again.';
    }).finally(() => { if (revision === listRevision) loadingDestinations.value = false; });

    getStakingParam(props.endpoint).then((x) => {
        if (revision === listRevision && !denom.value) denom.value = x.params.bond_denom;
    }).catch(() => { /* The user can select any token in the balances list. */ });
}

function formatDenom(v: any) {
    return String(v).substring(0, 10)
}

defineExpose({ msgs, isValid, initial });
</script>
<template>
    <div>
        <div class="form-control">
            <label class="label">
                <span class="label-text">Sender</span>
            </label>
            <input
                :value="sender"
                readonly
                type="text"
                class="text-gray-600 dark:text-white input border !border-gray-300 dark:!border-gray-600"
            />
        </div>
        <div class="form-control">
            <label class="label">
                <span class="label-text">Balances</span>
            </label>
            <select
                v-model="denom"
                class="select select-bordered dark:text-white"
                @change="updateIBCToken"
            >
                <option value="">Select a token</option>
                <option
                    v-for="{ base, display } in showBalances"
                    :value="base.denom"
                >
                    {{ display.amount }} {{ formatDenom(display.denom) }}
                </option>
            </select>
        </div>
        <div class="form-control">
            <label class="label">
                <span class="label-text">Destination</span>
                <span v-if="sourceChain" class="text-xs"
                    >{{ sourceChain.channel_id }}/{{
                        sourceChain.port_id
                    }}</span
                >
            </label>
            <select
                v-model="dest"
                class="select select-bordered capitalize dark:text-white"
                @change="selectDest"
                :disabled="returningVoucher || !chains.length"
                aria-describedby="ibc-destination-hint"
            >
                <option value="">Select Destination</option>
                <option v-for="v in chains" :value="v.path">
                    {{ v.from === params.chain_name ? v.to : v.from }}
                </option>
            </select>
            <p id="ibc-destination-hint" role="status" class="mt-1 text-sm text-gray-700 dark:text-gray-300">{{ destinationHint }}</p>
        </div>
        <div class="form-control">
            <label class="label">
                <span class="label-text">Recipient</span>
            </label>
            <input
                v-model="recipient"
                type="text"
                class="input border border-gray-300 dark:border-gray-600 dark:text-white"
            />
        </div>
        <div class="form-control">
            <label class="label">
                <span class="label-text">Amount</span>
                <span>
                    {{ available.display.amount}} {{ formatDenom(available.display.denom) }}
                </span>
            </label>
            <label class="input-group">
                <input
                    v-model="amount"
                    type="text" inputmode="decimal"
                    :placeholder="`Available: ${available?.display.amount}`"
                    class="input border border-gray-300 dark:border-gray-600 w-full dark:text-white"
                />
                <select v-model="amountDenom" class="select select-bordered dark:text-white">
                    <option v-for="u in units" :value="u.denom">{{ formatDenom(u.denom) }}</option>
                </select>
            </label>
            <p v-if="amount && !coin" role="alert" class="mt-1 text-sm text-error">
                {{ isValid.error }}
            </p>
        </div>
    </div>
</template>
