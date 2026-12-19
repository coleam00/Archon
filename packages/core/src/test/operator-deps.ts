/**
 * Operator deps for a chat test that sets up only what its operations read. Building a turn's
 * operation tools reads none of them beyond the install's distinct-users answer, so a read of
 * anything else means the test reached an operation it did not set up, and throws naming what
 * it read.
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
 */
export function operatorDepsWith(given: Partial<OperatorDeps>): OperatorDeps {
  const nodeSessions = depsWith<OperatorDeps['nodeSessions']>(
    { distinctUsers: () => false },
    'node session dep'
  );
  return depsWith({ nodeSessions, ...given }, 'operator dep');
}

/** Deps for a chat test that runs no operator operation. */
export const unusedOperatorDeps = operatorDepsWith({});
