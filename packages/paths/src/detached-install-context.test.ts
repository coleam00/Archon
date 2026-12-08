import { describe, expect, it } from 'bun:test';
import {
  captureDetachedInstallContext,
  DETACHED_INSTALL_CONTEXT_KEYS,
  restoreDetachedInstallContext,
} from './detached-install-context';

/** An env that sets every context key to a value distinct per key. */
function envWithEveryKey(prefix: string): NodeJS.ProcessEnv {
  return Object.fromEntries(DETACHED_INSTALL_CONTEXT_KEYS.map(key => [key, `${prefix}-${key}`]));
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
