/**
 * The client address a request to Better Auth is attributed to: the key of its rate limiter and
 * the address a session records. Better Auth reads addresses only from headers, and only Archon's
 * Bun boundary knows the socket peer, so Archon resolves the address once here and hands it over
 * in a header it owns (`advanced.ipAddress.ipAddressHeaders` in ./instance).
 */
import { BlockList, isIP } from 'node:net';

export const CLIENT_ADDRESS_HEADER = 'x-archon-client-address';

/**
 * Peers whose `X-Forwarded-For` is believed: loopback and private addresses, that is a proxy on
 * the same host or the same Docker or private network, which is how the shipped Caddy,
 * cloudflared or a host nginx reaches Archon. A public peer's forwarded header is ignored, so a
 * client talking to a directly exposed install cannot pick its own address. `BlockList` matches
 * an IPv4-mapped IPv6 peer (`::ffff:172.18.0.3`), which Bun can report, against the IPv4 rules.
 */
const PROXY_PEERS = new BlockList();
PROXY_PEERS.addSubnet('127.0.0.0', 8, 'ipv4');
PROXY_PEERS.addSubnet('10.0.0.0', 8, 'ipv4');
PROXY_PEERS.addSubnet('172.16.0.0', 12, 'ipv4');
PROXY_PEERS.addSubnet('192.168.0.0', 16, 'ipv4');
PROXY_PEERS.addAddress('::1', 'ipv6');
PROXY_PEERS.addSubnet('fc00::', 7, 'ipv6');
PROXY_PEERS.addSubnet('fe80::', 10, 'ipv6');

function isProxyPeer(address: string): boolean {
  const family = isIP(address);
  return family !== 0 && PROXY_PEERS.check(address, family === 6 ? 'ipv6' : 'ipv4');
}

/**
 * `request` carrying its client address in `CLIENT_ADDRESS_HEADER`, replacing any value a client
 * sent. From a proxy peer it is the rightmost valid `X-Forwarded-For` entry, the address the proxy
 * itself saw; otherwise the peer. Without a peer the request is returned as it came: only an
 * in-process request with no Bun server (tests) has none, and Better Auth then uses its own
 * test fallback.
 */
export function withClientAddress(request: Request, peer: string | undefined): Request {
  if (!peer) return request;
  const forwarded = isProxyPeer(peer)
    ? (request.headers.get('x-forwarded-for') ?? '')
        .split(',')
        .map(entry => entry.trim())
        .filter(entry => isIP(entry) !== 0)
        .at(-1)
    : undefined;
  const headers = new Headers(request.headers);
  headers.set(CLIENT_ADDRESS_HEADER, forwarded ?? peer);
  return new Request(request, { headers });
}
