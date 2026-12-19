// Strict node-response validation shared by broadcast and receipt rendering.
export function transactionResult(response: any, expectedHash: string, included = false) {
    if (!/^[0-9a-f]{64}$/i.test(expectedHash) || typeof response?.txhash !== 'string' ||
        response.txhash.toUpperCase() !== expectedHash.toUpperCase()) throw Error('Transaction hash mismatch');
    const code = response.code;
    if (!((typeof code === 'number' && Number.isSafeInteger(code)) ||
        (typeof code === 'string' && /^(0|[1-9][0-9]*)$/.test(code))) ||
        BigInt(code) < 0n || BigInt(code) > 0xffffffffn) throw Error('Invalid transaction result code');
    if (included) {
        const height = response.height;
        if (!((typeof height === 'string' && /^[1-9][0-9]*$/.test(height)) ||
            (typeof height === 'number' && Number.isSafeInteger(height) && height > 0)) ||
            BigInt(height) > 0x7fffffffffffffffn) throw Error('Transaction not confirmed: invalid inclusion height');
    }
    return {...response, txhash: expectedHash.toUpperCase(), code: Number(code)};
}
export const pendingTransactionKey = (chain: string, owner: string) =>
    'vota-widget:pending:' + JSON.stringify([chain, owner]);
export function clearPendingTransaction(chain: string, owner: string, txhash: string) {
    const storage = globalThis.localStorage;
    if (!storage || !chain || !owner || !/^[0-9a-f]{64}$/i.test(txhash)) return false;
    const key = pendingTransactionKey(chain, owner);
    const raw = storage.getItem(key);
    if (!raw) return false;
    try {
        const record = JSON.parse(raw);
        if (record?.owner === owner && record?.chainId === chain &&
            typeof record?.txhash === 'string' && record.txhash.toUpperCase() === txhash.toUpperCase()) {
            storage.removeItem(key);
            return true;
        }
    } catch { /* Leave invalid entries to UniClient validation. */ }
    return false;
}
function canonicalJson(value: any): string {
    if (typeof value === 'bigint') return JSON.stringify(value.toString());
    if (value instanceof Uint8Array) return JSON.stringify(Array.from(value));
    if (Array.isArray(value)) return '[' + value.map(v => canonicalJson(v === undefined ? null : v)).join(',') + ']';
    if (value && typeof value === 'object') {
        const keys = Object.keys(value).filter(k => value[k] !== undefined).sort();
        return '{' + keys.map(k => JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}';
    }
    return JSON.stringify(value);
}
const SHA256_K = new Uint32Array([
    0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,
    0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,
    0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,
    0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,
    0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,
    0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,
    0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,
    0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2,
]);
function sha256HexSync(bytes: Uint8Array): string {
    const bitLen = bytes.length * 8;
    const padded = new Uint8Array(((bytes.length + 9 + 63) & ~63));
    padded.set(bytes);
    padded[bytes.length] = 0x80;
    const view = new DataView(padded.buffer);
    view.setUint32(padded.length - 8, Math.floor(bitLen / 0x100000000), false);
    view.setUint32(padded.length - 4, bitLen >>> 0, false);
    const h = new Uint32Array([0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19]);
    const w = new Uint32Array(64);
    for (let off = 0; off < padded.length; off += 64) {
        for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4, false);
        for (let i = 16; i < 64; i++) {
            const s0 = ((w[i-15] >>> 7) | (w[i-15] << 25)) ^ ((w[i-15] >>> 18) | (w[i-15] << 14)) ^ (w[i-15] >>> 3);
            const s1 = ((w[i-2] >>> 17) | (w[i-2] << 15)) ^ ((w[i-2] >>> 19) | (w[i-2] << 13)) ^ (w[i-2] >>> 10);
            w[i] = (w[i-16] + s0 + w[i-7] + s1) >>> 0;
        }
        let [a, b, c, d, e, f, g, hh] = h;
        for (let i = 0; i < 64; i++) {
            const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
            const ch = (e & f) ^ (~e & g);
            const t1 = (hh + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
            const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
            const maj = (a & b) ^ (a & c) ^ (b & c);
            const t2 = (S0 + maj) >>> 0;
            hh = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
        }
        h[0] = (h[0]+a)>>>0; h[1] = (h[1]+b)>>>0; h[2] = (h[2]+c)>>>0; h[3] = (h[3]+d)>>>0;
        h[4] = (h[4]+e)>>>0; h[5] = (h[5]+f)>>>0; h[6] = (h[6]+g)>>>0; h[7] = (h[7]+hh)>>>0;
    }
    return Array.from(h, x => x.toString(16).padStart(8, '0')).join('').toUpperCase();
}
export function requestDigest(transaction: any): string {
    const encoded = new TextEncoder().encode(canonicalJson({ messages: transaction?.messages ?? [], memo: transaction?.memo ?? '' }));
    return sha256HexSync(encoded);
}
export class PendingTransactionError extends Error {
    constructor(public txhash: string) { super('Transaction outcome unknown. Check this hash before sending again: ' + txhash); }
}

// A journal lookup is never a broadcast attempt for the open form.
export class PreviousTransactionError extends Error {
    readonly code = 'PREVIOUS_TRANSACTION';
    constructor(public previousTxhash: string, public previousState: 'confirmed'|'failed'|'pending') {
        const status = previousState === 'pending' ? 'outcome unknown' : previousState;
        super('Previous transaction ' + status + '. This transaction was not sent. Review the previous hash before continuing: ' + previousTxhash);
    }
}
