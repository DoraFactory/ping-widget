import { sha256 } from '@cosmjs/crypto';
import { toHex, toUtf8 } from '@cosmjs/encoding';

type Query = (route: 'denoms' | 'denom_traces') => Promise<unknown>;

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object') throw Error('Invalid IBC token trace.');
  return value as Record<string, unknown>;
}

function hopPath(hop: unknown) {
  const item = record(hop);
  const port = item.port_id ?? item.portId;
  const channel = item.channel_id ?? item.channelId;
  if (typeof port !== 'string' || typeof channel !== 'string' || port.includes('/') || channel.includes('/')) {
    throw Error('Invalid IBC token hop.');
  }
  return port + '/' + channel;
}

// Preserve the order of the hops. The first hop is the voucher's return route.
export async function readIbcDenom(hash: string, query: Query) {
  if (!/^[0-9a-f]{64}$/i.test(hash)) throw Error('Invalid IBC token hash.');
  let response: unknown;
  try {
    response = await query('denoms');
  } catch (error) {
    const status = (error as { status?: number })?.status;
    if (status !== 404 && status !== 501) throw error;
    response = await query('denom_traces');
  }

  const data = record(response);
  let base: unknown;
  let path: unknown;
  if ('denom' in data) {
    const denom = record(data.denom);
    if (!Array.isArray(denom.trace)) throw Error('Missing IBC token trace.');
    base = denom.base;
    path = denom.trace.map(hopPath).join('/');
  } else {
    const trace = record(data.denom_trace ?? data.denomTrace);
    base = trace.base_denom ?? trace.baseDenom;
    path = trace.path;
  }
  if (typeof base !== 'string' || !base || typeof path !== 'string') {
    throw Error('Invalid IBC token trace.');
  }
  const parts = path.split('/');
  if (parts.length % 2 !== 0 || parts.some(part => !part || /\s/.test(part))) {
    throw Error('Invalid IBC token path.');
  }
  if (toHex(sha256(toUtf8(path + '/' + base))) !== hash.toLowerCase()) {
    throw Error('IBC token trace does not match the voucher.');
  }
  return { denom_trace: { base_denom: base, path } };
}
