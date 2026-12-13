<script lang="ts" setup>
import { PropType, computed, onMounted, ref } from 'vue';
import { Coin, CoinMetadata } from '../../../utils/type';
import { getStakingParam } from '../../../utils/http';
import { TokenUnitConverter } from '../../../utils/TokenUnitConverter';

const props = defineProps({
    endpoint: {type: String, required: true },
    sender: {type: String, required: true},
    balances: Object as PropType<Coin[]>,
    metadata: Object as PropType<Record<string, CoinMetadata>>,
    params: String,
});

const params = computed(() => JSON.parse(props.params || "{}"))
const denom = ref("")
const amount = ref("")
const amountDenom = ref("")

const available = computed(() => {
    const convert = new TokenUnitConverter(props.metadata)
    const base = props.balances?.find(x => x.denom === denom.value) || { amount: "0", denom: denom.value }
    return {
        base,
        display: convert.baseToUnit(base, amountDenom.value)
    }
})

const coin = computed(() => new TokenUnitConverter(props.metadata).transactionCoin(denom.value, {
    amount: amount.value,
    denom: amountDenom.value,
}));

const msgs = computed(() => {
    if (!coin.value) return [];
    return [{
        typeUrl: '/cosmos.gov.v1.MsgDeposit',
        value: {
          depositor: props.sender,
          proposalId: params.value.proposal_id,
          amount: [coin.value],
        },
      }]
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

const isValid = computed(() => {
    let ok = true
    let error = ""
    if(!params.value.proposal_id) {
        ok = false
        error = "Proposal id is empty"
    }
    if (!coin.value) {
        ok = false
        error = "Enter a positive amount with no fractions of a base unit."
    }
    return { ok, error }
})

function initial() {
    getStakingParam(props.endpoint).then(x => {
        denom.value = x.params.bond_denom
    })
}

defineExpose({msgs, isValid, initial})
</script>
<template>
    <div>
        <div class="form-control">
            <label class="label">
                <span class="label-text">Sender</span>
            </label>
            <input :value="sender" type="text" class="text-gray-600 dark:text-white input border !border-gray-300 dark:!border-gray-600" />
        </div>
        <div class="form-control">
            <label class="label">
                <span class="label-text">Amount</span>
                <span>{{ available?.display.amount }}{{ available?.display.denom }}</span>
            </label>
            <label class="input-group">
                <input v-model="amount" type="text" inputmode="decimal" :placeholder="`Available: ${available?.display.amount}`" class="input border border-gray-300 dark:border-gray-600 w-full dark:text-white" />
                <select v-model="amountDenom" class="select select-bordered dark:text-white">
                    <option v-for="u in units">{{ u.denom }}</option>
                </select>
            </label>
            <p v-if="amount && !coin" role="alert" class="mt-1 text-sm text-error">
                {{ isValid.error }}
            </p>
        </div>
    </div>
</template>