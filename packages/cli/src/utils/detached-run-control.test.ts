import { afterEach, describe, expect, test } from 'bun:test';
import { isAbsolute, join } from 'node:path';
import { getArchonHome } from '@archon/paths/archon-paths';
import { DETACHED_RUN_OWNER_ENV, detachedChildEnv } from './detached-run-control';

const saved = {
  ARCHON_HOME: process.env.ARCHON_HOME,
  ARCHON_INSTALL_HOME: process.env.ARCHON_INSTALL_HOME,
};
afterEach(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) Reflect.deleteProperty(process.env, key);
    else process.env[key] = value;
  }
});

describe('detachedChildEnv', () => {
  test('hands a relative home on as the absolute home the parent opens', () => {
    process.env.ARCHON_HOME = 'rel-home';
    const env = detachedChildEnv(true);
    expect(env.ARCHON_HOME).toBe(join(process.cwd(), 'rel-home'));
    // Absolute, so whatever cwd the child starts in, it reads the parent's home.
    expect(isAbsolute(env.ARCHON_HOME ?? '')).toBe(true);
    expect(getArchonHome(env)).toBe(getArchonHome());
  });

  test("gives a child launched from an agent's shell the install's home", () => {
    process.env.ARCHON_HOME = '';
    process.env.ARCHON_INSTALL_HOME = join(process.cwd(), 'install-home');
    expect(detachedChildEnv(false).ARCHON_HOME).toBe(join(process.cwd(), 'install-home'));
  });

  test('marks a run owner, and blanks the marker for a child that owns no run', () => {
    expect(detachedChildEnv(true)[DETACHED_RUN_OWNER_ENV]).toBe('1');
    expect(detachedChildEnv(false)[DETACHED_RUN_OWNER_ENV]).toBe('');
  });
});
