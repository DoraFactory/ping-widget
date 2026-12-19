// Compile the actual UniClient with deterministic wallet/network dependencies.
// No browser wallet or live broadcast is involved.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
const require=createRequire(import.meta.url);
const {build}=require('esbuild');
const {AuthInfo, TxBody} = require('cosmjs-types/cosmos/tx/v1beta1/tx');
globalThis.testTxCodec = {AuthInfo, TxBody};
function signedTx(timeoutHeight = 0n) {
 return {
  bodyBytes: TxBody.encode(TxBody.fromPartial({timeoutHeight})).finish(),
  authInfoBytes: AuthInfo.encode(AuthInfo.fromPartial({signerInfos:[{sequence:7n}]})).finish(),
 };
}
const noopModule=`export const defaultRegistryTypes=[],wasmTypes=[];export class Registry{};export const encodePubkey=()=>{},makeAuthInfoBytes=()=>{},makeSignDoc=()=>{},encodeSecp256k1Pubkey=()=>{};export const SignMode={};export const Any={};export const {AuthInfo,TxBody}=globalThis.testTxCodec;export const TxRaw={encode:raw=>({finish:()=>new Uint8Array([raw.marker||1])}),fromPartial:x=>x};export const toBase64=()=>'',fromBase64=()=>{},fromBech32=()=>{},toHex=()=> 'A'.repeat(64),sha256=x=>x;export const BroadcastMode={SYNC:'BROADCAST_MODE_SYNC'};`;
const compiled=await build({entryPoints:['lib/wallet/UniClient.ts'],bundle:true,write:false,format:'esm',platform:'node',plugins:[{name:'test-boundaries',setup(b){
 b.onResolve({filter:/.*/},args=>args.kind==='entry-point'||args.path.includes('transactionResult')?undefined:{path:args.path,namespace:'fixture'});
 b.onLoad({filter:/.*/,namespace:'fixture'},args=>({contents:args.path==='./Wallet'?`export const createWallet=(name,arg,registry)=>globalThis.testWallet;`:args.path==='../utils/http'?`export const post=(...args)=>globalThis.testPost(...args);export const getTxByHash=(...args)=>globalThis.testGet(...args);`:noopModule,loader:'js'}));
}}]});
const {UniClient}=await import('data:text/javascript;base64,'+Buffer.from(compiled.outputFiles[0].text).toString('base64'));
const map=new Map();
globalThis.localStorage={getItem:k=>map.get(k)||null,setItem:(k,v)=>map.set(k,v),removeItem:k=>map.delete(k)};
Object.defineProperty(globalThis,'navigator',{configurable:true,value:{locks:{request:async(_key,_options,fn)=>fn({})}}});
const tx=()=>({signerAddress:'owner',chainId:'vota-testnet',messages:[],fee:{gas:'1'}});
test('actual client preserves wallet name and dispatches protected routing without classic signing',async()=>{
 globalThis.window={};let signs=0,posts=0;
 globalThis.testWallet={sign:async()=>{signs++;}};globalThis.testPost=async()=>{posts++;};
 window.doraPqcTransactions={execute:async(ctx,classic)=>{assert.equal(ctx.wallet,'Keplr');assert.equal(ctx.transaction.chainId,'vota-testnet');return 'handled';}};
 assert.equal(await new UniClient('Keplr',{}).execute('endpoint',tx()),'handled');assert.equal(signs,0);assert.equal(posts,0);
});
test('classic preparation and guards occur in order; original request is not mutated',async()=>{
 const order=[];globalThis.testWallet={sign:async t=>{order.push('sign');assert.equal(t.fee.gas,'2');return signedTx(t.timeoutHeight);}};
 globalThis.testPost=async()=>{order.push('broadcast');return {tx_response:{code:0,txhash:'A'.repeat(64)}};};
 window.doraPqcTransactions={execute:async(_ctx,classic)=>classic(async stage=>{order.push('guard-'+stage);if(stage==='sign')return '42';})};
 const original=tx();await new UniClient('Keplr',{}).execute('endpoint',original,undefined,async t=>{order.push('prepare');t.fee.gas='2';});
 assert.deepEqual(order,['prepare','guard-sign','sign','guard-broadcast','broadcast']);assert.equal(original.fee.gas,'1');
});
test('guard failure never broadcasts and unknown transport errors propagate once',async()=>{
 let posts=0;globalThis.testWallet={sign:async()=>signedTx()};globalThis.testPost=async()=>{posts++;throw Error('502');};
 window.doraPqcTransactions={execute:async(_ctx,classic)=>classic(async stage=>{if(stage==='broadcast')throw Error('policy changed');})};
 await assert.rejects(new UniClient('Keplr',{}).execute('endpoint',tx()),/policy changed/);assert.equal(posts,0);
 delete window.doraPqcTransactions;await assert.rejects(new UniClient('Keplr',{}).execute('endpoint',tx()),/outcome unknown/);assert.equal(posts,1);
});
test('both user-facing Dora transaction paths use execute; no direct sign path remains',async()=>{
 for(const path of ['lib/components/TxDialog/index.vue','lib/components/TokenConvert/index.vue']){
  const source=await readFile(path,'utf8');assert.match(source,/client\.execute\(/);assert.doesNotMatch(source,/client\.sign\(/);
 }
});

const deferred=()=>{let resolve;const promise=new Promise(r=>resolve=r);return {promise,resolve};};
test('standalone broadcast records the local hash before transport and blocks retry after reload',async()=>{
 map.clear();window={};let posts=0,signs=0;
 globalThis.testWallet={sign:async()=>{signs++;return {marker:1};}};
 globalThis.testPost=async()=>{posts++;assert.equal(JSON.parse([...map.values()][0]).txhash,'A'.repeat(64));throw Error('timeout');};
 globalThis.testGet=async()=>{throw Error('not found');};
 await assert.rejects(new UniClient('Keplr',{}).execute('endpoint',tx()),e=>e.txhash==='A'.repeat(64));
 await assert.rejects(new UniClient('Keplr',{}).execute('endpoint',tx()),e=>!e.txhash&&e.previousTxhash==='A'.repeat(64)&&e.previousState==='pending');
 assert.equal(signs,1);assert.equal(posts,1);assert.equal(map.size,1);
});
test('wrong hash or malformed rejection cannot clear the pending journal',async()=>{
 for(const response of [{txhash:'B'.repeat(64),code:0,height:'42'}, {txhash:'A'.repeat(64),code:null}, {txhash:'B'.repeat(64),code:11}]){
  map.clear();window={};globalThis.testWallet={sign:async()=>signedTx()};globalThis.testPost=async()=>({tx_response:response});
  await assert.rejects(new UniClient('Keplr',{}).execute('endpoint',tx()),e=>e.txhash==='A'.repeat(64));assert.equal(map.size,1);
 }
});
test('cancellation during preparation or wallet approval stops subsequent signing/broadcast',async()=>{
 for(const stage of ['prepare','sign']){
  map.clear();window={};let active=true,signs=0,posts=0;const gate=deferred();
  globalThis.testWallet={sign:async()=>{signs++;if(stage==='sign')await gate.promise;return {marker:1};}};
  globalThis.testPost=async()=>{posts++;};
  const pending=new UniClient('Keplr',{}).execute('endpoint',tx(),undefined,async()=>{if(stage==='prepare')await gate.promise;},undefined,{assertActive(){if(!active)throw Error('cancelled');}});
  await new Promise(r=>setImmediate(r));active=false;gate.resolve();
  await assert.rejects(pending,/cancelled/);assert.equal(signs,stage==='prepare'?0:1);assert.equal(posts,0);assert.equal(map.size,0);
 }
});
test('cancellation after broadcast preserves the hash for reconciliation',async()=>{
 map.clear();window={};const gate=deferred();let active=true;
 globalThis.testWallet={sign:async()=>signedTx()};globalThis.testPost=async()=>{await gate.promise;throw Error('timeout');};
 const pending=new UniClient('Keplr',{}).execute('endpoint',tx(),undefined,undefined,undefined,{assertActive(){if(!active)throw Error('cancelled');}});
 await new Promise(r=>setImmediate(r));active=false;gate.resolve();
 await assert.rejects(pending,e=>e.txhash==='A'.repeat(64));assert.equal(map.size,1);
});
test('a matched included receipt resolves the old operation without creating another transaction',async()=>{
 map.clear();window={};let signs=0;
 globalThis.testWallet={sign:async()=>{signs++;return {marker:1};}};
 globalThis.testPost=async()=>{throw Error('timeout');};
 await assert.rejects(new UniClient('Keplr',{}).execute('endpoint',tx()));
 for(const height of [undefined,'invalid','0','-1','1.5','9223372036854775808']){
  globalThis.testGet=async()=>({tx_response:{txhash:'A'.repeat(64),code:0,height}});
  await assert.rejects(new UniClient('Keplr',{}).execute('endpoint',tx()),/unknown/);assert.equal(signs,1);
 }
 const saved=[...map][0],hash='A'.repeat(64);
 for (const [txhash,code,state] of [['B'.repeat(64),0,'pending'],[hash,0,'confirmed'],[hash,5,'failed']]) {
  map.set(...saved);
  globalThis.testGet=async()=>({tx_response:{txhash,code,height:'42'}});
  let attempts=0;
  await assert.rejects(new UniClient('Keplr',{}).execute('endpoint',tx(),undefined,undefined,undefined,
   {onBroadcast(){attempts++;}}),e=>!e.txhash&&e.code==='PREVIOUS_TRANSACTION'&&
   e.previousTxhash===hash&&e.previousState===state&&/was not sent/.test(e.message));
  assert.equal(attempts,0);assert.equal(signs,1);assert.equal(map.size,state==='pending'?1:0);
 }
});

test('cancellation after host reservation reports that no broadcast was attempted',async()=>{
 map.clear();let active=true,posts=0;globalThis.testWallet={sign:async()=>signedTx()};globalThis.testPost=async()=>{posts++;};
 window={doraPqcTransactions:{execute:async(_context,classic)=>classic(async stage=>{if(stage==='broadcast')active=false;})}};
 await assert.rejects(new UniClient('Keplr',{}).execute('endpoint',tx(),undefined,undefined,undefined,{assertActive(){if(!active)throw Error('cancelled');}}),e=>e.code==='BROADCAST_NOT_ATTEMPTED');
 assert.equal(posts,0);assert.equal(map.size,0);
});

test('a wallet returning a different deadline cannot enter broadcast',async()=>{
 map.clear();let posts=0;
 globalThis.testWallet={sign:async t=>{assert.equal(t.timeoutHeight,42n);return signedTx(43n);}};
 globalThis.testPost=async()=>{posts++;};
 window={doraPqcTransactions:{execute:(_ctx,classic)=>classic(async stage=>{
  assert.equal(stage,'sign');return '42';
 })}};
 await assert.rejects(new UniClient('Keplr',{}).execute('endpoint',tx()),/deadline differs/);
 assert.equal(posts,0);assert.equal(map.size,0);
});

test('confirmed accepted standalone broadcast clears and continues for a different tx even with pass-through coordinator',async()=>{
 map.clear();let posts=0,signs=0;
 globalThis.testWallet={sign:async()=>{signs++;return signedTx();}};
 globalThis.testPost=async()=>{posts++;return {tx_response:{code:0,txhash:'A'.repeat(64)}};};
 // Simulate mainnet host bridge that delegates non-testnet chains back to classic().
 window={doraPqcTransactions:{execute:async(_ctx,classic)=>classic()}};
 const sendTx={signerAddress:'owner',chainId:'vota-ash',messages:[{typeUrl:'/cosmos.bank.v1beta1.MsgSend',value:{amount:'1'}}],memo:'',fee:{gas:'1'}};
 const delTx={signerAddress:'owner',chainId:'vota-ash',messages:[{typeUrl:'/cosmos.staking.v1beta1.MsgDelegate',value:{amount:'1'}}],memo:'',fee:{gas:'1'}};
 await new UniClient('Keplr',{}).execute('endpoint',sendTx);
 assert.equal(signs,1);assert.equal(posts,1);assert.equal(JSON.parse([...map.values()][0]).broadcastAccepted,true);
 // Confirmed prior broadcast still blocks identical retry if dialog closed before settlement.
 globalThis.testGet=async()=>({tx_response:{txhash:'A'.repeat(64),code:0,height:'42'}});
 await assert.rejects(new UniClient('Keplr',{}).execute('endpoint',sendTx),
  e=>e.code==='PREVIOUS_TRANSACTION'&&e.previousState==='confirmed');
 assert.equal(signs,1);assert.equal(posts,1);assert.equal(map.size,0);
 // Re-broadcast Send, then follow with a different tx (Delegate) once Send is confirmed.
 await new UniClient('Keplr',{}).execute('endpoint',sendTx);
 assert.equal(signs,2);assert.equal(posts,2);
 await new UniClient('Keplr',{}).execute('endpoint',delTx);
 assert.equal(signs,3);assert.equal(posts,3);
 // Failed prior broadcast still blocks a different tx.
 globalThis.testGet=async()=>({tx_response:{txhash:'A'.repeat(64),code:11,height:'43'}});
 await assert.rejects(new UniClient('Keplr',{}).execute('endpoint',sendTx),
  e=>e.code==='PREVIOUS_TRANSACTION'&&e.previousState==='failed');
 assert.equal(signs,3);assert.equal(posts,3);assert.equal(map.size,0);
});
