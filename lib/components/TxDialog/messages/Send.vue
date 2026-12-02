<script lang="ts" setup>
import { PropType, computed, onMounted, ref } from 'vue';
import { fromBech32 } from '@cosmjs/encoding';
import BigNumber from 'bignumber.js';
import {
    getStakingParam,
} from '../../../utils/http';
import { Coin, CoinMetadata } from '../../../utils/type';
import { TokenUnitConverter } from '../../../utils/TokenUnitConverter';
const props = defineProps({
    endpoint: { type: String, required: true },
    sender: { type: String, required: true },
    balances: Object as PropType<Coin[]>,
    balanceReady: { type: Boolean, default: false },
    metadata: Object as PropType<Record<string, CoinMetadata>>,
    params: String,
});

const amount = ref('');
const recipient = ref('');
const denom = ref('');
const amountDenom = ref('')

const msgs = computed(() => {
    const convert = new TokenUnitConverter(props.metadata)
    return [
        {
            typeUrl: '/cosmos.bank.v1beta1.MsgSend',
            value: {
                fromAddress: props.sender,
                toAddress: recipient.value,
                amount: [
                    convert.displayToBase(denom.value, {
                        amount: String(amount.value),
                        denom: amountDenom.value
                    })
                ],
            },
        },
    ];
});

const available = computed(() => {
    const base  = (
        props.balances?.find((x) => x.denom === denom.value) || {
            amount: '0',
            denom: '-',
        }
    )
    const convert = new TokenUnitConverter(props.metadata)
    return {
        base,
        display: convert.baseToUnit(base, amountDenom.value)
    };
});

const showBalances = computed(() => {
    const convert = new TokenUnitConverter(props.metadata)
    return props.balances?.map(b => ({
        base: b,
        display: convert.baseToDisplay(b)
    })) || []
})

const units = computed(() => {
    if(!props.metadata || !props.metadata[denom.value]) {
        amountDenom.value = denom.value
        return [{denom: denom.value, exponent: 0, aliases: []}]
    }
    const list = props.metadata[denom.value].denom_units.sort((a, b) => b.exponent - a.exponent)
    if(list.length > 0) amountDenom.value = list[0].denom
    return list
})

const recipientError = computed(() => {
    if (!recipient.value || !props.sender.startsWith('dora1')) return '';
    try {
        const { prefix, data } = fromBech32(recipient.value, 90);
        if (prefix === 'dora' && data.length > 0) return '';
    } catch {
        // The user may still be typing an incomplete address.
    }
    return 'Enter a valid Dora recipient address.';
});

const amountError = computed(() => {
    if (!amount.value || !denom.value || !props.balanceReady) return '';
    const unit = props.metadata?.[denom.value]?.denom_units.find(u => u.denom === amountDenom.value);
    const quantity = new BigNumber(amount.value).shiftedBy(Number(unit?.exponent ?? 0));
    if (!quantity.isFinite() || !quantity.isGreaterThan(0)) return 'Enter an amount greater than zero.';
    if (!quantity.isInteger()) return 'This amount has too many decimal places.';
    const balance = props.balances?.find(coin => coin.denom === denom.value);
    if (quantity.isGreaterThan(balance?.amount ?? '0')) return 'Amount exceeds the available balance.';
    return '';
});

const isValid = computed(() => {
    let ok = true
    let error = ""
    if(!recipient.value || recipientError.value) {
        ok = false
        error = recipientError.value || "Enter a recipient address."
    }
    if(!amount.value || amountError.value) {
        ok = false
        error = amountError.value || "Enter an amount greater than zero."
    }
    if (!props.balanceReady || !denom.value) {
        ok = false
        error = props.balanceReady ? 'Select a token' : 'Balance has not loaded'
    }
    return { ok, error }
})


function initial() {
    denom.value = props.params?.fees?.denom || '';
    // getStakingParam(props.endpoint).then((x) => {
    //     denom.value = x.params?.bond_denom;
    // });
}

function formatDenom(v: any) {
    return String(v).substring(0, 10)
}

defineExpose({msgs, isValid, initial})
</script>
<template>
    <div class="dark:text-gray-400">
        <div class="form-control">
            <label class="label">
                <span class="label-text">Sender</span>
            </label>
            <input :value="sender" type="text" readonly aria-label="Sender address" class="text-gray-600 dark:text-white input border !border-gray-300 dark:!border-gray-600" />
        </div>
        <div class="form-control">
            <label class="label">
                <span class="label-text">Balances</span>
            </label>
            <select v-model="denom" :disabled="!balanceReady" class="select select-bordered dark:text-white">
                <option value="">{{ balanceReady ? 'Select a token' : 'Balance not loaded' }}</option>
                <option v-for="{base, display} in showBalances" :value="base.denom">
                    {{ display.amount }} {{ display.denom }}
                </option>
            </select>
        </div>
        <div class="form-control">
            <label class="label">
                <span class="label-text">Recipient</span>
            </label>
            <input
                v-model="recipient"
                type="text"
                aria-label="Recipient address"
                :aria-invalid="!!recipientError"
                :aria-describedby="recipientError ? 'send-recipient-error' : undefined"
                class="input border border-gray-300 dark:border-gray-600 dark:text-white"
            />
            <p v-if="recipientError" id="send-recipient-error" class="mt-1 text-sm text-red-700 dark:text-red-300">{{ recipientError }}</p>
        </div>
        <div class="form-control">
            <label class="label">
                <span class="label-text">Amount</span>
                <span v-if="balanceReady && denom">{{ available.display.amount }} {{ formatDenom(available.display.denom) }}</span>
                <span v-else>{{ balanceReady ? 'Select a token' : 'Balance not loaded' }}</span>
            </label>
            <label class="input-group">
                <input :value="amount" @input="amount = ($event.target as HTMLInputElement).value" type="number" step="any" :aria-invalid="!!amountError" :aria-describedby="amountError ? 'send-amount-error' : undefined" :disabled="!balanceReady || !denom" :placeholder="balanceReady && denom ? `Available: ${available.display.amount}` : 'Enter an amount after selecting a token'" class="input border border-gray-300 dark:border-gray-600 w-full dark:text-white" />
                <select v-model="amountDenom" class="select select-bordered dark:text-white">
                    <option v-for="u in units" :value="u.denom">{{ formatDenom(u.denom) }}</option>
                </select>
            </label>
            <p v-if="amountError" id="send-amount-error" class="mt-1 text-sm text-red-700 dark:text-red-300">{{ amountError }}</p>
        </div>
    </div>
</template>
