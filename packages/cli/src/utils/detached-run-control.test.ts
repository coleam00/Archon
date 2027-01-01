import { afterEach, describe, expect, test } from 'bun:test';
import { isAbsolute, join } from 'node:path';
import { getArchonHome } from '@archon/paths/archon-paths';
import { DETACHED_RUN_OWNER_ENV, detachedChildEnv } from './detached-run-control';

const GITHUB_ENV = {
  GH_TOKEN: 'handed-on-token',
  GIT_CONFIG_PARAMETERS: "'credential.helper='",
  ARCHON_GIT_CREDENTIAL: 'turn-1.secret',
  GIT_AUTHOR_NAME: 'Chatting Member',
};

const saved = {
  ...Object.fromEntries(
    [...Object.keys(GITHUB_ENV), 'ARCHON_RUN_GITHUB_IDENTITY'].map(key => [key, process.env[key]])
  ),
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

  test('hands on no GitHub identity of the turn or run it outlives, and keeps a configured token', () => {
    Object.assign(process.env, GITHUB_ENV, { ARCHON_RUN_GITHUB_IDENTITY: '1' });
    const env = detachedChildEnv(true);
    for (const key of [...Object.keys(GITHUB_ENV), 'ARCHON_RUN_GITHUB_IDENTITY'])
      expect(key in env, key).toBe(false);

    delete process.env.ARCHON_RUN_GITHUB_IDENTITY;
    expect(detachedChildEnv(true).GH_TOKEN).toBe('handed-on-token');
  });

  test('marks a run owner, and blanks the marker for a child that owns no run', () => {
    expect(detachedChildEnv(true)[DETACHED_RUN_OWNER_ENV]).toBe('1');
    expect(detachedChildEnv(false)[DETACHED_RUN_OWNER_ENV]).toBe('');
  });
});
