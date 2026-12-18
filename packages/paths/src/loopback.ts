import { isIP } from 'node:net';

/**
 * True for a host name that always means this machine: `localhost`, `127.0.0.0/8`, `::1` and
 * an IPv4-mapped loopback (`::ffff:127.x.y.z`). Brackets around an IPv6 literal are ignored, so
 * a `URL.hostname` can be passed as is.
 */
export function isLoopbackHost(host: string): boolean {
  const bare = host.replace(/^\[|\]$/g, '').toLowerCase();
  if (bare === 'localhost') return true;
  if (isIP(bare) === 4) return bare.startsWith('127.');
  if (isIP(bare) !== 6) return false;
  // The URL parser writes every spelling of an IPv6 address the same way: `::1`, and an
  // IPv4-mapped loopback (`::ffff:127.x.y.z`) as `::ffff:7fxx:...`.
  const canonical = new URL(`http://[${bare}]`).hostname;
  return canonical === '[::1]' || canonical.startsWith('[::ffff:7f');
}
