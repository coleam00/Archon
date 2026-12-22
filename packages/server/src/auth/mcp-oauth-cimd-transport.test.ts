/**
 * The CIMD fetch transport Archon passes to `@better-auth/cimd` (its own Node transport),
 * unmocked: a client id whose host resolves to a non-public address is refused after DNS, and
 * an IP-literal one before any connection. `localhost` resolves without the network, so nothing
 * leaves the machine. Kept apart from mcp-oauth-registration.conformance.test.ts, which mocks
 * this module.
 */
import { describe, expect, test } from 'bun:test';
import { fetchClientMetadataResource } from '@better-auth/cimd/node';

describe('the CIMD fetch transport', () => {
  test('refuses a host name that resolves to a loopback address', async () => {
    await expect(
      Promise.resolve(fetchClientMetadataResource('https://localhost/c.json'))
    ).rejects.toThrow(/public/i);
  });

  test('refuses a loopback IP literal', async () => {
    await expect(
      Promise.resolve(fetchClientMetadataResource('https://127.0.0.1/c.json'))
    ).rejects.toThrow(/public/i);
  });
});
