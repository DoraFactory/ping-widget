import { readIbcDenom } from './ibcDenom'
import fetch from 'cross-fetch'
import { Coin, CoinMetadata, TxResponse } from './type'

const pendingGets = new Map<string, Promise<any>>();
type ReadOptions = { fresh: boolean };
export function get(url: string, options?: ReadOptions) {
    // Session-bound reads must never subscribe to an earlier round's promise.
    if (options?.fresh) return readJson(url);
    const existing = pendingGets.get(url);
    if (existing) return existing;
    const pending = readJson(url).finally(() => pendingGets.delete(url));
    pendingGets.set(url, pending);
    return pending;
}
async function readJson(url: string, cancel?: AbortController) {
    const timeout = cancel && setTimeout(() => cancel.abort(), 10000);
    try {
        const response = await fetch(url, { signal: cancel?.signal ?? AbortSignal.timeout(10000) });
        if (!response.ok) throw Object.assign(
            Error(`Network request failed (${response.status}). Please retry.`),
            { status: response.status }
        );
        return await response.json();
    } catch (err: any) {
        if (err?.name === 'AbortError' || err?.name === 'TimeoutError')
            throw Error('Network request timed out. Please retry.');
        throw err;
    } finally {
        if (timeout) clearTimeout(timeout);
    }
}

export async function post(url: string, data: any) {
    const response = await fetch(url, {
        signal: AbortSignal.timeout(15000),
        method: 'POST', // *GET, POST, PUT, DELETE, etc.
        // mode: 'cors', // no-cors, *cors, same-origin
        // credentials: 'same-origin', // redirect: 'follow', // manual, *follow, error
        // referrerPolicy: 'origin', // no-referrer, *no-referrer-when-downgrade, origin, origin-when-cross-origin, same-origin, strict-origin, strict-origin-when-cross-origin, unsafe-url
        headers: {
          'Content-Type': 'text/plain',
          Accept: '*/*',
          // 'Accept-Encoding': 'gzip, deflate, br',
        },
        body: JSON.stringify(data), // body data type must match "Content-Type" header
      })
      // const response = axios.post((config ? config.api : this.config.api) + url, data)
      return response.json() // parses JSON response into native JavaScript objects
}

function findField(obj: any, name: string): unknown {

    if(!obj) return undefined

    const list = Object.keys(obj).filter(x => x && !x.startsWith("@"))
    if(list.includes(name)) {
        return obj[name]
    }
    for(let i = 0; i < list.length; i++) {
        const field = obj[list[i]]
        if(typeof field === 'string') continue
        if(Array.isArray(field)) continue

        const sub = findField(field, name)
        if(sub) return sub
    }
    return undefined
}

// /cosmos/base/tendermint/v1beta1/blocks/latest
export async function getLatestBlock(endpoint: string, options?: ReadOptions) {
    const url = `${endpoint}/cosmos/base/tendermint/v1beta1/blocks/latest`
    return get(url, options)
}

// Fetch identity without downloading a full block and its large consensus signatures.
export async function getChainId(endpoint: string, options?: ReadOptions): Promise<string> {
    const data = await get(`${endpoint}/cosmos/base/tendermint/v1beta1/node_info`, options);
    const id = data.default_node_info?.network;
    if (typeof id !== 'string' || !id) throw Error('Network identity unavailable');
    return id;
}

export async function getAccount(endpoint: string, address: string, options?: ReadOptions) {
    const url = `${endpoint}/cosmos/auth/v1beta1/accounts/${address}`
    const res = await get(url, options)
    return {
        account: {
            account_number: findField(res, "account_number"),
            sequence: findField(res, "sequence")
        }
    }
}

export async function getBalance(endpoint: string, address: string, options?: ReadOptions): Promise<{balances: Coin[]}> {
    const url = `${endpoint}/cosmos/bank/v1beta1/balances/${address}`
    return get(url, options)
}

export async function getBalanceMetadata(endpoint: string, denom: string): Promise<{metadata: CoinMetadata }> {
    const url = `${endpoint}/cosmos/bank/v1beta1/denoms_metadata/${denom}`
    return get(url)
}

export async function getIBCDenomMetadata(denom: string): Promise<CoinMetadata> {
    const url = `https://metadata.ping.pub/metadata/${denom.replace("ibc/", "")}`
    return get(url)
}

export async function getCoinMetadata(endpoint: string, denom: string) {
    const url = `${endpoint}/cosmos/bank/v1beta1/denoms_metadata/${denom}`
    return get(url)
}

export async function getDelegateRewards(endpoint: string, address: string) {
    const url = `${endpoint}/cosmos/distribution/v1beta1/delegators/${address}/rewards`
    return get(url)
}

export async function getDelegations(endpoint: string, validator_addr: string,  address: string) : Promise< {
    delegation_response: {
        balance: Coin,
        delegation: {
            delegator_address: string,
            shares: string,
            validator_address: string
        }
    }
}> {
    const url = `${endpoint}/cosmos/staking/v1beta1/validators/${validator_addr}/delegations/${address}`
    return get(url)
}

export async function getActiveValidators(endpoint: string) {
    const url = `${endpoint}/cosmos/staking/v1beta1/validators?pagination.limit=300&status=BOND_STATUS_BONDED`
    return get(url)
}

export async function getInactiveValidators(endpoint: string) {
    const url = `${endpoint}/cosmos/staking/v1beta1/validators?pagination.limit=300&status=BOND_STATUS_UNBONDED`
    return get(url)
}

export function getDenomTraces(endpoint: string, hash: string) {
    return readIbcDenom(hash, route => get(`${endpoint}/ibc/apps/transfer/v1/${route}/${hash}`));
}
// /cosmos/tx/v1beta1/txs/{hash}
export async function getTxByHash(endpoint: string, hash: string) : Promise<{
    tx_response: TxResponse;
}> {
    const url = `${endpoint}/cosmos/tx/v1beta1/txs/${hash}`
    return get(url)
}
// /cosmos/staking/v1beta1/params
export async function getStakingParam(endpoint: string, options?: ReadOptions) : Promise<{
    params: {
        unbonding_time: string;
        max_validators: number;
        max_entries: number;
        historical_entries: number;
        bond_denom: string;
    };
}> {
    const url = `${endpoint}/cosmos/staking/v1beta1/params`
    return get(url, options)
}

export async function getOsmosisPools(endpoint: string, options?: ReadOptions) {
    const url = `${endpoint}/osmosis/gamm/v1beta1/pools?pagination.limit=1000`
    return get(url, options)
}
// Single-pool exact-in quotes and transaction messages both use base units.
export async function estimateSwapAmountIn(endpoint: string, poolId: string, token: Coin, outDenom: string, cancel: AbortController) {
    const query = new URLSearchParams({ token_in: token.amount + token.denom, token_out_denom: outDenom });
    const data = await readJson(`${endpoint}/osmosis/poolmanager/v1beta1/${poolId}/estimate/single_pool_swap_exact_amount_in?${query}`, cancel);
    const amount = data?.token_out_amount;
    if (typeof amount !== 'string' || !/^[1-9]\d*$/.test(amount)) throw Error('Invalid swap quote');
    return amount;
}
