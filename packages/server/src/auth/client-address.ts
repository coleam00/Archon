/**
 * The client address a request to Better Auth is attributed to: the key of its rate limiter and
 * the address a session records. Better Auth reads addresses only from headers, and only Archon's
 * Bun boundary knows the socket peer, so Archon resolves the address once here and hands it over
 * in a header it owns (`advanced.ipAddress.ipAddressHeaders` in ./instance).
 */
import { BlockList, isIP } from 'node:net';

export const CLIENT_ADDRESS_HEADER = 'x-archon-client-address';

/**
 * Hops that are trusted to report the hop before them: loopback and private addresses, that is a
 * proxy on the same host or the same Docker or private network, which is how the shipped Caddy,
 * cloudflared or a host nginx reaches Archon. A public hop is never trusted, so a client talking
 * to a directly exposed install cannot pick its own address. `BlockList` matches an IPv4-mapped
 * IPv6 address (`::ffff:172.18.0.3`), which Bun can report, against the IPv4 rules.
 */
const TRUSTED_PROXIES = new BlockList();
TRUSTED_PROXIES.addSubnet('127.0.0.0', 8, 'ipv4');
TRUSTED_PROXIES.addSubnet('10.0.0.0', 8, 'ipv4');
TRUSTED_PROXIES.addSubnet('172.16.0.0', 12, 'ipv4');
TRUSTED_PROXIES.addSubnet('192.168.0.0', 16, 'ipv4');
TRUSTED_PROXIES.addAddress('::1', 'ipv6');
TRUSTED_PROXIES.addSubnet('fc00::', 7, 'ipv6');
TRUSTED_PROXIES.addSubnet('fe80::', 10, 'ipv6');

function isTrustedProxy(address: string): boolean {
  return TRUSTED_PROXIES.check(address, isIP(address) === 6 ? 'ipv6' : 'ipv4');
}

/**
 * `request` carrying its client address in `CLIENT_ADDRESS_HEADER`, replacing any value a client
 * sent. The hops are the valid `X-Forwarded-For` entries followed by the socket peer; walking from
 * the right, the address is the first hop that is not a trusted proxy. Each trusted proxy appends
 * the address it saw, so that hop was written by the nearest trusted proxy, while every entry to
 * its left came from the client and is ignored. A public peer is therefore the address itself;
 * when every hop is trusted, the leftmost is. Without a peer the request is returned as it came:
 * only an in-process request with no Bun server (tests) has none.
 */
export function withClientAddress(request: Request, peer: string | undefined): Request {
  if (!peer) return request;
  const hops = [
    ...(request.headers.get('x-forwarded-for') ?? '')
      .split(',')
      .map(entry => entry.trim())
      .filter(entry => isIP(entry) !== 0),
    peer,
  ];
  let client = hops.length - 1;
  while (client > 0 && isTrustedProxy(hops[client] ?? '')) client--;
  const headers = new Headers(request.headers);
  headers.set(CLIENT_ADDRESS_HEADER, hops[client] ?? peer);
  return new Request(request, { headers });
}
