import type { IncomingMessage } from 'node:http';
import { BlockList, isIP } from 'node:net';

/** Addresses read from one `X-Forwarded-For` chain, at most (a longer chain is cut from the left). */
const MAX_FORWARDED_HOPS = 32;

/** `::ffff:10.0.0.1` (an IPv4 client on a dual-stack socket) as `10.0.0.1`; other addresses as they are. */
function plainAddress(address: string): string {
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(address);
  return mapped ? mapped[1]! : address;
}

function familyOf(address: string): 'ipv4' | 'ipv6' | undefined {
  const v = isIP(address);
  return v === 4 ? 'ipv4' : v === 6 ? 'ipv6' : undefined;
}

/**
 * Parses `trustedProxies` (addresses such as `10.0.0.7` or `::1`, and ranges such as `10.0.0.0/8` or
 * `fd00::/8`) into a matcher; an entry that is neither throws, so a typo cannot widen or silently
 * drop the trust.
 */
function trustList(trustedProxies: readonly string[]): BlockList {
  const list = new BlockList();
  for (const raw of trustedProxies) {
    const entry = raw.trim();
    const slash = entry.indexOf('/');
    const address = plainAddress(slash === -1 ? entry : entry.slice(0, slash));
    const family = familyOf(address);
    if (family === undefined) throw new Error(`trustedProxies entry "${raw}" is not an IP address or CIDR range.`);
    if (slash === -1) {
      list.addAddress(address, family);
      continue;
    }
    const prefixText = entry.slice(slash + 1);
    const prefix = /^\d{1,3}$/.test(prefixText) ? Number(prefixText) : Number.NaN;
    if (!(prefix >= 0 && prefix <= (family === 'ipv4' ? 32 : 128))) {
      throw new Error(`trustedProxies entry "${raw}" has a prefix length that does not fit its address.`);
    }
    list.addSubnet(address, prefix, family);
  }
  return list;
}

/**
 * Finds the address a request came from, for rate limits. Without trusted proxies it is the socket's
 * peer. Behind a reverse proxy that peer is the proxy, and `X-Forwarded-For` names the client, but
 * any client can send that header: it is read only when the peer is a trusted proxy, from the right
 * (each proxy appends the address it heard from), and the first address that is not a trusted proxy
 * is the client. A header that holds anything but addresses is not used: the last trusted hop is.
 */
export function createClientAddressResolver(trustedProxies: readonly string[] = []): (req: IncomingMessage) => string {
  const trusted = trustedProxies.length > 0 ? trustList(trustedProxies) : undefined;
  const isTrusted = (address: string): boolean => {
    const family = familyOf(address);
    return trusted !== undefined && family !== undefined && trusted.check(address, family);
  };
  return (req) => {
    const peer = plainAddress(req.socket?.remoteAddress ?? '');
    if (peer.length === 0) return 'unknown';
    if (!isTrusted(peer)) return peer;
    const header = req.headers['x-forwarded-for'];
    const raw = Array.isArray(header) ? header.join(',') : header;
    if (raw === undefined || raw.length === 0) return peer;
    const hops = raw.split(',').map((h) => plainAddress(h.trim())).slice(-MAX_FORWARDED_HOPS);
    let client = peer;
    for (let i = hops.length - 1; i >= 0; i--) {
      const hop = hops[i]!;
      if (familyOf(hop) === undefined) return client;
      client = hop;
      if (!isTrusted(hop)) return hop;
    }
    return client;
  };
}
