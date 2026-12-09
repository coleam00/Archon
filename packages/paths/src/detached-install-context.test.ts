import { describe, expect, it } from 'bun:test';
import {
  captureDetachedInstallContext,
  restoreDetachedInstallContext,
} from './detached-install-context';
import { ARCHON_HOME_INPUT_KEYS } from './home-input-keys';

/**
 * An env that sets every key the detached context must carry, each to a distinct value.
 * Built from the home inputs, not from the context's own key list, so a home input the
 * context drops fails the round-trip.
 */
function envWithEveryKey(prefix: string): NodeJS.ProcessEnv {
  return Object.fromEntries(
    ['TOKEN_ENCRYPTION_KEY', ...ARCHON_HOME_INPUT_KEYS].map(key => [key, `${prefix}-${key}`])
  );
}

describe('detached install context', () => {
  it('round-trips absent wire sentinels back to absent variables', () => {
    const context = captureDetachedInstallContext({});
    const target = envWithEveryKey('repo');

    restoreDetachedInstallContext(context, target);

    expect(target).toEqual({});
  });

  it('restores every present install-context value', () => {
    const parent = envWithEveryKey('parent');
    const context = captureDetachedInstallContext(parent);
    const target: NodeJS.ProcessEnv = {};

    restoreDetachedInstallContext(context, target);

    expect(target).toEqual(parent);
  });
});
