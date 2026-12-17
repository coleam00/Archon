/**
 * `operatorWhoami`'s conformance fixtures: every surface answers who its caller acts as, the
 * name or user id its writes record (`answererOf`).
 */
import { describe, expect, test } from 'bun:test';
import type { ConformanceHost } from './operation.conformance';
import { installOperatorId } from './operator-identity';

export function whoamiConformance(host: ConformanceHost): void {
  describe('whoami', () => {
    test('the operator is answered by the name its writes record', async () => {
      expect(await host.call('operatorWhoami', {})).toEqual({
        ok: true,
        // A surface that names its operator with a token records `token`, any other `declared`.
        result: {
          by: { declared: installOperatorId(process.env) ?? 'operator' },
          byProof: expect.any(String),
        },
      });
    });

    if (host.namesOperator)
      test('a named operator is answered by its name', async () => {
        expect(await host.callNamed('whoami agent', 'operatorWhoami', {})).toEqual({
          ok: true,
          result: { by: { declared: 'whoami agent' }, byProof: expect.any(String) },
        });
      });

    if (host.signsIn)
      test('a signed-in user is answered by its user id', async () => {
        const { signedIn } = await import('./operator-permissions.conformance');
        const identity = await signedIn(host, 'member');
        const user = await host.users.findUserByPlatformIdentity('web', identity);
        if (user === null) throw new Error('the user was not created');
        expect(await host.callAs(identity, 'operatorWhoami', {})).toEqual({
          ok: true,
          result: { by: { userId: user.id }, byProof: null },
        });
      });
  });
}
