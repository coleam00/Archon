import { describe, expect, test } from 'bun:test';
import { CLIENT_ADDRESS_HEADER, withClientAddress } from './client-address';

function addressOf(peer: string | undefined, headers: Record<string, string> = {}): string | null {
  const request = new Request('https://archon.example.com/api/auth/oauth2/register', { headers });
  return withClientAddress(request, peer).headers.get(CLIENT_ADDRESS_HEADER);
}

describe('withClientAddress', () => {
  test('a public peer is the address, whatever forwarded header it sends', () => {
    expect(addressOf('203.0.113.7', { 'X-Forwarded-For': '192.0.2.1' })).toBe('203.0.113.7');
  });

  test('from a private or loopback peer, the rightmost valid forwarded entry is the address', () => {
    const chain = { 'X-Forwarded-For': '192.0.2.1, not-an-address, 198.51.100.9' };
    for (const proxy of ['172.18.0.2', '10.1.2.3', '192.168.1.10', '127.0.0.1', '::1', 'fd00::5']) {
      expect({ proxy, address: addressOf(proxy, chain) }).toEqual({
        proxy,
        address: '198.51.100.9',
      });
    }
  });

  test('trusted hops in the forwarded chain are skipped, entries left of the client are ignored', () => {
    // A client sent 192.0.2.1; Caddy saw 198.51.100.9; a second proxy at 10.0.0.4 forwarded it.
    expect(
      addressOf('172.18.0.2', { 'X-Forwarded-For': '192.0.2.1, 198.51.100.9, 10.0.0.4' })
    ).toBe('198.51.100.9');
  });

  test('when every hop is trusted, the leftmost is the address', () => {
    expect(addressOf('172.18.0.2', { 'X-Forwarded-For': '192.168.1.5' })).toBe('192.168.1.5');
  });

  test('an IPv4-mapped private peer counts as trusted', () => {
    expect(addressOf('::ffff:172.18.0.3', { 'X-Forwarded-For': '198.51.100.9' })).toBe(
      '198.51.100.9'
    );
  });

  test('a private peer without a valid forwarded entry is the address itself', () => {
    expect(addressOf('172.18.0.2')).toBe('172.18.0.2');
    expect(addressOf('172.18.0.2', { 'X-Forwarded-For': 'garbage' })).toBe('172.18.0.2');
  });

  test('a client-sent address header is replaced', () => {
    expect(addressOf('203.0.113.7', { [CLIENT_ADDRESS_HEADER]: '192.0.2.1' })).toBe('203.0.113.7');
  });
});
