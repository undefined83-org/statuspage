import { lookup } from 'node:dns';
import { isIP, type LookupFunction } from 'node:net';
import ipaddr from 'ipaddr.js';

// Loopback and private addresses stay allowed: a page may watch services inside its own
// network. These ranges never hold one, and link-local holds the cloud metadata service.
const REFUSED = new Set(['unspecified', 'broadcast', 'multicast', 'linkLocal']);
const AWS_METADATA_V6 = ipaddr.parse('fd00:ec2::254').toNormalizedString();
const V4_COMPATIBLE = ipaddr.parseCIDR('::/96');
const NAT64 = ipaddr.parseCIDR('64:ff9b::/96');

export class ProbeTargetRefused extends Error {
  constructor() {
    super('target address is not allowed');
  }
}

export function isRefusedAddress(address: string): boolean {
  let ip: ipaddr.IPv4 | ipaddr.IPv6;
  try {
    ip = ipaddr.process(address); // unwraps ::ffff:a.b.c.d
  } catch {
    return true;
  }
  if (REFUSED.has(ip.range())) return true;
  if (!(ip instanceof ipaddr.IPv6)) return false;
  if (ip.toNormalizedString() === AWS_METADATA_V6) return true;
  if (ip.range() !== 'loopback' && (ip.match(V4_COMPATIBLE) || ip.match(NAT64)))
    return REFUSED.has(ipaddr.fromByteArray(ip.toByteArray().slice(12)).range());
  return false;
}

/** Whether `host` is an address, not a name, that no probe may reach. Names are checked by probeLookup. */
export function isRefusedHost(host: string): boolean {
  const literal = host.replace(/^\[|\]$/g, '');
  return isIP(literal) !== 0 && isRefusedAddress(literal);
}

/** Resolves a name for the connection itself, so what was checked is what is connected to. */
export const probeLookup: LookupFunction = (host, options, callback) => {
  lookup(host, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error, []);
    if (addresses.some(({ address }) => isRefusedAddress(address)))
      return callback(new ProbeTargetRefused(), []);
    if (options.all) return callback(null, addresses);
    callback(null, addresses[0].address, addresses[0].family);
  });
};
