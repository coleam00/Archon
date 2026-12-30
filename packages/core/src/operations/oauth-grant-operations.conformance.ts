/**
 * The OAuth grant operations' conformance fixtures, run through every surface's transport from
 * `runOperatorConformance`. The conformance install is SQLite, which holds no OAuth tables and
 * so no grants; a grant created by a real sign-in, listed and revoked, is proven on PostgreSQL
 * by the server's `auth/mcp-oauth-grants.postgres.integration.test.ts`. Who may list and revoke
 * is the table's admin check, proven by `operator-permissions.conformance`.
 */
import { describe, expect, test } from 'bun:test';
import type { ConformanceHost } from './operation.conformance';

export function oauthGrantConformance(host: ConformanceHost): void {
  describe('OAuth grant operations', () => {
    test('an install without grants lists none, and refuses to revoke one', async () => {
      expect(await host.call('oauthGrantList', {})).toEqual({ ok: true, result: { grants: [] } });
      expect(
        await host.call('oauthGrantRevoke', { clientId: 'hosted-client', userId: 'nobody' })
      ).toMatchObject({ ok: false, refusal: { code: 'unknown_grant' } });
    });
  });
}
