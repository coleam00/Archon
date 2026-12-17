/**
 * Operator deps for a chat test that sets up only what its operations read. Building a turn's
 * operation tools reads none of them, so a read of anything else means the test reached an
 * operation it did not set up, and throws naming what it read.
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

export function operatorDepsWith(given: Partial<OperatorDeps>): OperatorDeps {
  return depsWith(given, 'operator dep');
}

/** Deps for a chat test that runs no operator operation. */
export const unusedOperatorDeps = operatorDepsWith({});
