/**
 * `operatorWhoami`'s conformance fixtures: every surface answers who its caller acts as, the
 * name or user id its writes record (`answererOf`), and the role it acts in (`actorRole`).
 */
import { describe, expect, test } from 'bun:test';
import type { UserRole } from '../schemas/user';
import type { ConformanceHost } from './operation.conformance';
import { installOperatorId } from './operator-identity';

export function whoamiConformance(host: ConformanceHost): void {
  describe('whoami', () => {
    test('the operator is answered by the name its writes record and the operator role', async () => {
      expect(await host.call('operatorWhoami', {})).toEqual({
        ok: true,
        // A surface that names its operator with a token records `token`, any other `declared`.
        result: {
          by: { declared: installOperatorId(process.env) ?? 'operator' },
          byProof: expect.any(String),
          role: 'operator',
        },
      });
    });

    if (host.namesOperator)
      test('a named operator is answered by its name and the operator role', async () => {
        expect(await host.callNamed('whoami agent', 'operatorWhoami', {})).toEqual({
          ok: true,
          result: {
            by: { declared: 'whoami agent' },
            byProof: expect.any(String),
            role: 'operator',
          },
        });
      });

    if (host.signsIn)
      for (const role of ['member', 'admin'] as const satisfies readonly UserRole[])
        test(`a signed-in ${role} is answered by its user id and its role`, async () => {
          const { signedIn } = await import('./operator-permissions.conformance');
          const identity = await signedIn(host, role);
          const user = await host.users.findUserByPlatformIdentity('web', identity);
          if (user === null) throw new Error('the user was not created');
          expect(await host.callAs(identity, 'operatorWhoami', {})).toEqual({
            ok: true,
            result: { by: { userId: user.id }, byProof: null, role },
          });
        });
  });
}
