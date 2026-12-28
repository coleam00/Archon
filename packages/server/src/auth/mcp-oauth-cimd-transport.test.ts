/**
 * The CIMD fetch transport Archon passes to `@better-auth/cimd` (its own Node transport),
 * unmocked: a client id whose host resolves to a non-public address is refused after DNS, and
 * an IP-literal one before any connection. `localhost` resolves without the network, so nothing
 * leaves the machine. Kept apart from mcp-oauth-registration.conformance.test.ts, which mocks
 * this module.
 */
import { describe, expect, test } from 'bun:test';
import { fetchClientMetadataResource } from '@better-auth/cimd/node';
import { captureOutput } from '@archon/paths/test-utils';
import { withLoggedFetchFailure } from './mcp-oauth-refusals';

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

describe('withLoggedFetchFailure', () => {
  test('logs one line with the URL and why its address was refused', async () => {
    const url = 'https://localhost/c.json';
    const captured = captureOutput();
    try {
      await expect(
        Promise.resolve(withLoggedFetchFailure(fetchClientMetadataResource)(url))
      ).rejects.toThrow(/public/i);
    } finally {
      captured.restore();
    }
    expect(captured.entries).toHaveLength(1);
    expect(JSON.parse(captured.text())).toMatchObject({
      msg: 'mcp_oauth.client_metadata_fetch_failed',
      url,
      reason: 'metadata hostname must resolve only to public-routable addresses',
    });
  });

  test('logs the code of a failure without a message and rethrows the same error', async () => {
    const failure = Object.assign(new Error(''), { code: 'ETIMEDOUT' });
    const captured = captureOutput();
    try {
      const failing = withLoggedFetchFailure(() => Promise.reject(failure));
      const thrown = await Promise.resolve(failing('https://client.example/c.json')).catch(
        (error: unknown) => error
      );
      expect(thrown).toBe(failure);
    } finally {
      captured.restore();
    }
    expect(JSON.parse(captured.text())).toMatchObject({ code: 'ETIMEDOUT' });
  });
});
