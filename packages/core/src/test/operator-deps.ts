/**
 * Operator deps for a chat test that sets up only what its operations read. A chat turn itself
 * reads only the install's distinct-users answer, its GitHub App and the sender's role, so a
 * read of anything else means the test reached an operation it did not set up, and throws naming what it read.
 */
import type { OperatorDeps } from '../operations/operator-operations';

/** `given` as a whole `T`; reading a key it lacks throws, naming the key and `what`. */
export function depsWith<T extends object>(given: Partial<T>, what: string): T {
  return new Proxy(given, {
    get: (target, key) => {
      if (key in target) return target[key as keyof typeof target];
      throw new Error(`This test set up no ${what} '${String(key)}', but it was read.`);
    },
  }) as T;
}

/**
 * Every non-operator chat turn reads whether the install has distinct users, to decide whether
 * its assistant's shell gets a turn credential (`withTurnCredential`). Unless `given` sets
 * `nodeSessions`, the install has none, and reading anything else of it still throws.
 * Every chat turn also reads `userOf`, for the sender's admin standing (`adminMay`): unless
 * `given` sets it, a chat user is a plain member. And it reads `turnGithub`, for its GitHub access:
 * unless `given` sets it, the install has no GitHub App.
 */
export function operatorDepsWith(given: Partial<OperatorDeps>): OperatorDeps {
  const nodeSessions = depsWith<OperatorDeps['nodeSessions']>(
    { distinctUsers: () => false },
    'node session dep'
  );
  const userOf: OperatorDeps['userOf'] = async () => ({
    role: 'member',
    display_name: null,
    email: null,
  });
  const turnGithub: OperatorDeps['turnGithub'] = { store: depsWith({}, 'project dep') };
  return depsWith({ nodeSessions, userOf, turnGithub, ...given }, 'operator dep');
}

/** Deps for a chat test that runs no operator operation. */
export const unusedOperatorDeps = operatorDepsWith({});
