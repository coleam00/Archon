/**
 * Who may use each operator operation, as its declaration says, on every surface that signs a
 * user in. The cases come from each entry's declared `permission`, so an entry added to the
 * table is covered here without a fixture of its own.
 */
import { describe, expect, test } from 'bun:test';
import type { UserRole } from '../schemas/user';
import type { ConformanceHost } from './operation.conformance';
import { modelMayCall } from './model-surfaces';
import { operationNames, type AnyOperation } from './operation';
import { operatorOperations } from './operator-operations';

/**
 * An input every operation's strict schema refuses. A caller let through gets `input_invalid`
 * from it and nothing runs; a caller refused gets `not_permitted` instead, which shows the
 * table refused before it read the input, so before anything was read or written.
 */
const REFUSED_INPUT = { conformanceUnknownKey: 1 };

let users = 0;

/** A signed-in user with `role`, named by the `web` identity a surface signs it in by. */
export async function signedIn(host: ConformanceHost, role: UserRole): Promise<string> {
  users += 1;
  const identity = `${role}-${String(users)}`;
  const user = await host.users.findOrCreateUserByPlatformIdentity('web', identity);
  if (user === null) throw new Error('the user was not created');
  const { setUserRole } = await import('../db/users');
  await setUserRole(user.id, role);
  return identity;
}

export function permissionConformance(host: ConformanceHost): void {
  // The CLI acts only as the operator, whom every operation lets through.
  if (!host.signsIn) return;
  describe('who may use each operation', () => {
    test('a member is refused every admin entry before its input is read; an admin is let through', async () => {
      const member = await signedIn(host, 'member');
      const admin = await signedIn(host, 'admin');
      for (const name of operationNames(operatorOperations)) {
        const entry: AnyOperation = operatorOperations[name];
        // A surface a model reads does not offer an entry a model may not call.
        if (host.transcribed && !modelMayCall(entry)) continue;
        const { permission } = entry;
        const asMember = await host.callAs(member, name, REFUSED_INPUT);
        const code = asMember.ok ? 'ok' : asMember.refusal.code;
        if (permission !== 'admin') {
          // `anyone` is not checked, `runStarter` and `identified` are `run`'s to check, and
          // `conversationAccess` is checked against the conversation the input names.
          expect({ name, code }).toEqual({ name, code: 'input_invalid' });
          continue;
        }
        expect({ name, code }).toEqual({ name, code: 'not_permitted' });
        expect(entry.refusals.set.byCode.not_permitted?.kind).toBe('forbidden');
        const asAdmin = await host.callAs(admin, name, REFUSED_INPUT);
        expect({ name, code: asAdmin.ok ? 'ok' : asAdmin.refusal.code }).toEqual({
          name,
          code: 'input_invalid',
        });
      }
    });
  });
}
