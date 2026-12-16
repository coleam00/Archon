/**
 * The operator token operations' conformance fixtures: every surface (core called directly, the
 * CLI, HTTP, chat, MCP) runs them through its own transport, from `runOperatorConformance`. Who
 * may manage tokens is the table's admin check, proven for every admin entry by
 * `operator-permissions.conformance`; that a token names its caller over HTTP is the HTTP
 * surface's `callNamed`, which every fixture recording a declared name runs through. A token
 * the list and revoke cases need is created through the store, so they run on every surface.
 */
import { describe, expect, test } from 'bun:test';
import type { ConformanceHost } from './operation.conformance';

export function operatorTokenConformance(host: ConformanceHost): void {
  describe('operator token operations', () => {
    if (host.transcribed)
      test('a surface whose answers go into a transcript does not create a token', async () => {
        expect(await host.call('operatorTokenCreate', { name: 'transcribed' })).toMatchObject({
          ok: false,
          refusal: { code: 'surface_unsupported' },
        });
        const listed = await host.deps.operatorTokens.listOperatorTokens();
        expect(listed.map(({ name }) => name)).not.toContain('transcribed');
      });
    else
      test('create shows the token once, as a token that names its operator', async () => {
        const created = await host.call('operatorTokenCreate', { name: 'factory agent' });
        if (!created.ok) throw new Error(created.refusal.message);
        const { token } = created.result as {
          token: { id: string; name: string; createdAt: string; token: string };
        };
        expect(token).toEqual({
          id: expect.any(String),
          name: 'factory agent',
          createdAt: expect.any(String),
          token: expect.stringMatching(/^archon_op_[\w-]{43}$/),
        });
        const { operatorTokenName } = await import('../db/operator-tokens');
        expect(await operatorTokenName(token.token)).toBe('factory agent');
      });

    test('list shows each live token by id and name, never the token', async () => {
      const { token, ...shown } = await host.deps.operatorTokens.createOperatorToken('listed');
      const listed = await host.call('operatorTokenList', {});
      if (!listed.ok) throw new Error(listed.refusal.message);
      expect((listed.result as { tokens: unknown[] }).tokens).toContainEqual(shown);
      expect(JSON.stringify(listed.result)).not.toContain(token);
    });

    test('revoke removes the token from the list, and a second revoke is refused', async () => {
      const { id } = await host.deps.operatorTokens.createOperatorToken('revoked');
      expect(await host.call('operatorTokenRevoke', { id })).toEqual({ ok: true, result: { id } });
      const listed = await host.call('operatorTokenList', {});
      if (!listed.ok) throw new Error(listed.refusal.message);
      expect((listed.result as { tokens: { id: string }[] }).tokens).not.toContainEqual(
        expect.objectContaining({ id })
      );
      expect(await host.call('operatorTokenRevoke', { id })).toMatchObject({
        ok: false,
        refusal: { code: 'unknown_token' },
      });
    });

    test('a name is held to the declared-name rule: 1 to 64 characters on one line', async () => {
      for (const name of ['x'.repeat(65), 'two\nlines', ''])
        expect(await host.call('operatorTokenCreate', { name })).toMatchObject({
          ok: false,
          refusal: { code: 'input_invalid' },
        });
    });
  });
}
