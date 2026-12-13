<script lang="ts" setup>
import BigNumber from 'bignumber.js';
import { PropType, computed, onMounted, ref } from 'vue';
import { getDelegations } from '../../../utils/http'
import { Coin, CoinMetadata } from '../../../utils/type';
import { TokenUnitConverter } from '../../../utils/TokenUnitConverter';

const props = defineProps({
    endpoint: {type: String, required: true },
    sender: {type: String, required: true},
    metadata: Object as PropType<Record<string, CoinMetadata>>,
    params: String,
});

const params = computed(() => JSON.parse(props.params || "{}"))
const delegation = ref({} as {balance: Coin, delegation: {delegator_address: string, shares: string, validator_address: string}})
const amount = ref("")
const amountDenom = ref("")
const error = ref("")

const coin = computed(() => new TokenUnitConverter(props.metadata).transactionCoin(delegation.value.balance?.denom, {
    amount: amount.value,
    denom: amountDenom.value,
}));

const msgs = computed(() => {
    if (!coin.value) return [];
    return [{
        typeUrl: '/cosmos.staking.v1beta1.MsgUndelegate',
        value: {
          delegatorAddress: props.sender,
          validatorAddress: params.value.validator_address,
          amount: coin.value,
        },
      }]
})

const units = computed(() => {
    const denom = delegation.value.balance?.denom
    if(!props.metadata || !props.metadata[denom]) {
        amountDenom.value = denom
        return [{denom: denom, exponent: 0, aliases: []}]
    }
    const list = props.metadata[denom].denom_units.sort((a, b) => b.exponent - a.exponent)
    if(list.length > 0) amountDenom.value = list[0].denom
    return list
})

const isValid = computed(() => {
    let ok = true
    let error = ""
    if(!props.sender) {
        ok = false
        error = "Sender is empty"
    }
    if(!params.value.validator_address) {
        ok = false
        error = "Validator is empty"
    }
    if (!coin.value) {
        ok = false
        error = "Enter a positive amount with no fractions of a base unit."
    }
    if (!new BigNumber(available.value.base.amount || '0').gt(0)) { ok = false; error = 'No delegation balance available for this validator'; }
    if (coin.value && !new BigNumber(coin.value.amount).lte(available.value.base.amount || '0')) { ok = false; error = 'Amount exceeds available balance'; }
    return { ok, error }
})

function initial() {
    getDelegations(props.endpoint, params.value.validator_address, props.sender).then(x => {
        delegation.value = x?.delegation_response || { balance: { amount: '0', denom: '' } };
        error.value = x?.delegation_response?.balance ? '' : 'No delegation balance available for this validator'
    }).catch(err => {
        delegation.value = { balance: { amount: '0', denom: '' } } as typeof delegation.value;
        error.value = String(err)
    })   
}

const available = computed(() => {
    const convert = new TokenUnitConverter(props.metadata);
    const base = delegation.value?.balance || {amount: "0", denom: ""}
    return {
        base,
        display: convert.baseToUnit(base, amountDenom.value),
    };
});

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
            </label>
            <label class="input-group">
                <input v-model="amount" type="text" inputmode="decimal" :placeholder="`Available: ${available.display?.amount}`" class="input border border-gray-300 dark:border-gray-600 w-full dark:text-white" />
                <button type="button" class="btn btn-outline" @click="amount = available.display.amount">MAX</button>
                <select v-model="amountDenom" class="select select-bordered dark:text-white">
                    <option v-for="u in units">{{ u.denom }}</option>
                </select>
            </label>
            <p v-if="amount && !coin" role="alert" class="mt-1 text-sm text-error">
                {{ isValid.error }}
            </p>
        </div>
        <div class="text-error">{{ error }}</div>
    </div>
</template>