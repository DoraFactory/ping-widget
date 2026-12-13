import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { transformSync } from 'esbuild';
import { ref, computed, vModelText } from 'vue';
import BigNumber from 'bignumber.js';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc.js';

const transpile = src => transformSync(src.replace(/^import [\s\S]*?from ['"][^'"]+['"];?\s*$/gm, ''), { loader: 'ts' }).code;
const converter = readFileSync('lib/utils/TokenUnitConverter.ts', 'utf8').replace('export class', 'class');
const TokenUnitConverter = vm.runInNewContext(transpile(converter) + ';TokenUnitConverter', { BigNumber });

for (const form of ['Delegate', 'Redelegate', 'Unbond', 'Deposit', 'Transfer']) {
  test(form + ' keeps the exact Vue input through message creation', () => {
    const source = readFileSync('lib/components/TxDialog/messages/' + form + '.vue', 'utf8');
    const script = source.match(/<script[^>]*>([\s\S]*?)<\/script>/)[1];
    const balance = { denom: 'peaka', amount: '2000000000000000001' };
    const props = {
      params: JSON.stringify({ validator_address: 'src', proposal_id: '1' }),
      sender: 'owner', balances: [balance],
      metadata: { peaka: { denom_units: [{ denom: 'DORA', exponent: 18 }, { denom: 'peaka', exponent: 0 }] } },
    };
    const ctx = vm.createContext({
      defineProps: () => props, defineExpose() {}, ref, computed, BigNumber, TokenUnitConverter,
      dayjs, utc, ChainRegistryClient: class {},
    });
    vm.runInContext(transpile(script), ctx);
    vm.runInContext(`
      if (typeof stakingDenom !== 'undefined') stakingDenom.value = 'peaka';
      if (typeof denom !== 'undefined') denom.value = 'peaka';
      if (typeof validator !== 'undefined') validator.value = 'dest';
      if (typeof delegation !== 'undefined') delegation.value = ${form === 'Unbond' ? '{balance: props.balances[0]}' : 'props.balances[0]'};
      if (typeof recipient !== 'undefined') recipient.value = 'receiver';
      if (typeof sourceChain !== 'undefined') sourceChain.value = { port_id: 'transfer', channel_id: 'channel-1' };
      units.value;
    `, ctx);
    const { msgs, isValid, amount, amountDenom } = vm.runInContext('({ msgs, isValid, amount, amountDenom })', ctx);

    // Use Vue's real directive. A number input would round before our converter runs.
    const type = source.match(/<input\s+v-model="amount"\s+type="([^"]+)"/)[1];
    const listeners = {};
    const el = { type, addEventListener(name, fn) { listeners[name] = fn; } };
    vModelText.created(el, { modifiers: {} }, { props: { type, 'onUpdate:modelValue': v => amount.value = v } });
    function input(value) {
      el.value = value;
      listeners.input({ target: el });
    }
    for (const [value, expected] of [
      ['1.000000000000000001', '1000000000000000001'],
      ['0.999999999999999999', '999999999999999999'],
      ['0.000000000000000001', '1'],
    ]) {
      input(value);
      assert.equal(isValid.value.ok, true, isValid.value.error);
      const msg = msgs.value[0].value;
      const coin = msg.token ?? (Array.isArray(msg.amount) ? msg.amount[0] : msg.amount);
      assert.equal(coin.denom, 'peaka');
      assert.equal(coin.amount, expected);
    }
    for (const value of ['0.0000000000000000001', 'Infinity', '1e2', '0', '-1', 'abc', '']) {
      input(value);
      assert.equal(isValid.value.ok, false, value);
      assert.equal(msgs.value.length, 0, value);
    }
    amountDenom.value = 'peaka';
    input('0.1');
    assert.equal(isValid.value.ok, false);
    input('1');
    assert.equal(isValid.value.ok, true);
    if (form === 'Redelegate' || form === 'Unbond') {
      input('2000000000000000002');
      assert.equal(isValid.value.ok, false);
    }
  });
}
