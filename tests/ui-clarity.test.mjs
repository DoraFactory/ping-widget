import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import {computed,ref} from 'vue';
import {fromBech32, toBech32} from '@cosmjs/encoding';
import BigNumber from 'bignumber.js';

const send=readFileSync(new URL('../lib/components/TxDialog/messages/Send.vue',import.meta.url),'utf8');
test('send does not present an unknown balance as zero or enable an unselected token',()=>{
  let exposed;
  const props={sender:'synthetic',balances:[],balanceReady:false};
  const script=send.match(/<script[^>]*>([\s\S]*?)<\/script>/)[1].replace(/^import[\s\S]*?;\n/gm,'');
  vm.runInNewContext(ts.transpile(script),{computed,ref,defineProps:()=>props,defineExpose:x=>exposed=x,TokenUnitConverter:class{}});
  assert.equal(exposed.isValid.value.ok,false);
  assert.match(exposed.isValid.value.error,/Balance has not loaded/);
  assert.match(send,/v-if="balanceReady && denom"/);
  assert.match(send,/:disabled="!balanceReady \|\| !denom"/);
  assert.match(send,/:value="sender"[^>]*readonly/);
});
test('transaction receipt hash has explicit dark-theme contrast and a keyboard-actionable link',()=>{
  const dialog=readFileSync(new URL('../lib/components/TxDialog/index.vue',import.meta.url),'utf8');
  assert.match(dialog,/<p class="text-sm break-all text-gray-700 dark:text-gray-100">Transaction hash:/);
  assert.match(dialog,/<button type="button"[^>]*dark:text-gray-100[^>]*@click="viewTransaction">/);
});
test('a Dora send accepts a valid recipient after a checksum or network error',()=>{
  const sender=toBech32('dora',new Uint8Array(20));
  const script=send.match(/<script[^>]*>([\s\S]*?)<\/script>/)[1].replace(/^import[\s\S]*?;\n/gm,'');
  const context={computed,ref,fromBech32,BigNumber,defineProps:()=>({sender,balanceReady:true,balances:[{denom:'peaka',amount:'9007199254740993'}]}),defineExpose:()=>{}};
  const api=vm.runInNewContext(ts.transpile(script)+';({recipient, amount, denom, isValid, recipientError, amountError})',context);
  api.amount.value='1';api.denom.value='peaka';
  for(const invalid of ['dora1invalid', toBech32('cosmos',new Uint8Array(20))]){
    api.recipient.value=invalid;
    assert.equal(api.isValid.value.ok,false);
    assert.match(api.recipientError.value,/valid Dora recipient/);
  }
  api.recipient.value=sender;
  assert.equal(api.isValid.value.ok,true);
  assert.equal(api.recipientError.value,'');
  for (const [amount, hint] of [['0',/zero/],['0.5',/decimal/],['9007199254740994',/balance/]]) {
    api.amount.value=amount;
    assert.equal(api.isValid.value.ok,false);
    assert.match(api.amountError.value,hint);
  }
  api.amount.value='9007199254740993';
  assert.equal(api.isValid.value.ok,true);
});
test('failed or pending receipts never display completed green progress',()=>{
  const dialog=readFileSync(new URL('../lib/components/TxDialog/index.vue',import.meta.url),'utf8');
  assert.match(dialog,/<div v-if="!pending && !error" class="overflow-hidden[^\n]*bg-green-100"/);
  assert.match(dialog,/<div v-if="!pending && !error" class="text-right">/);
});

test('IBC distinguishes unavailable destinations and ignores an obsolete channel response',async()=>{
  const vue=readFileSync(new URL('../lib/components/TxDialog/messages/Transfer.vue',import.meta.url),'utf8');
  const source=vue.match(/<script[^>]*>([\s\S]*?)<\/script>/)[1].replace(/^import[\s\S]*?;\n/gm,'');
  let api, resolvePath, list=async()=>[];
  class Registry {
    fetchIBCPaths(){return list();}
    fetchIBCPathInfo(){return new Promise(resolve=>{resolvePath=resolve;});}
  }
  vm.runInNewContext(ts.transpile(source)+'; inspect({initial,destinationHint,selectDest,updateIBCToken,sourceChain,dest,denom});',{
    computed,ref,ChainRegistryClient:Registry,dayjs:{extend(){}},utc:{},getStakingParam:async()=>({params:{bond_denom:'peaka'}}),
    defineProps:()=>({params:'{"chain_name":"testnet"}'}),defineExpose(){},inspect:x=>api=x
  });
  api.initial();await new Promise(setImmediate);assert.match(api.destinationHint.value,/No IBC destination/);
  list=async()=>{throw Error('offline');};
  api.initial();await new Promise(setImmediate);assert.match(api.destinationHint.value,/Could not load/);
  api.dest.value='first';const pending=api.selectDest();
  api.denom.value='other';await api.updateIBCToken();
  resolvePath({chain_1:{chain_name:'testnet'},chain_2:{chain_name:'other'},channels:[{chain_1:{port_id:'transfer',channel_id:'channel-0'}}]});
  await pending;assert.equal(api.sourceChain.value,undefined);
  api.dest.value='second';const valid=api.selectDest();
  resolvePath({chain_1:{chain_name:'other'},chain_2:{chain_name:'testnet'},channels:[{chain_2:{port_id:'transfer',channel_id:'channel-1'}}]});
  await valid;assert.equal(api.sourceChain.value.channel_id,'channel-1');
});
