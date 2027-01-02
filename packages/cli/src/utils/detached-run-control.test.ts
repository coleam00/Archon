import { afterEach, describe, expect, test } from 'bun:test';
import { isAbsolute, join } from 'node:path';
import { getArchonHome } from '@archon/paths/archon-paths';
import { carriesRunGitHubIdentity } from '@archon/paths/github-token-env';
import { DETACHED_RUN_OWNER_ENV, detachedChildEnv } from './detached-run-control';

const GITHUB_ENV = {
  GH_TOKEN: 'handed-on-token',
  GIT_CONFIG_PARAMETERS: "'credential.helper='",
  ARCHON_GIT_CREDENTIAL: 'turn-1.secret',
  GIT_AUTHOR_NAME: 'Chatting Member',
};

const saved = {
  ...Object.fromEntries(
    [
      ...Object.keys(GITHUB_ENV),
      'ARCHON_RUN_GITHUB_IDENTITY',
      'WORKFLOW_ID',
      'ARCHON_NODE_EXECUTION',
    ].map(key => [key, process.env[key]])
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

  test('drops a GitHub identity lent with the marker, and keeps the keys without it', () => {
    // In a node of a run that acts as a user, too.
    Object.assign(process.env, GITHUB_ENV, { ARCHON_RUN_GITHUB_IDENTITY: '1', WORKFLOW_ID: 'a' });
    const env = detachedChildEnv(true);
    for (const key of [...Object.keys(GITHUB_ENV), 'ARCHON_RUN_GITHUB_IDENTITY'])
      expect(key in env, key).toBe(false);
    expect(carriesRunGitHubIdentity(env)).toBe(false);

    Object.assign(process.env, { ARCHON_RUN_GITHUB_IDENTITY: '', WORKFLOW_ID: '' });
    const install = detachedChildEnv(true);
    expect(install.GH_TOKEN).toBe('handed-on-token');
    expect(carriesRunGitHubIdentity(install)).toBe(false);
  });

  test("a child started from a run's node, and what it starts in turn, carries no run's id and keeps the GitHub identity", () => {
    const node = (runId: string) => ({
      WORKFLOW_ID: runId,
      ARCHON_NODE_EXECUTION: JSON.stringify({ runId, path: 'start' }),
    });
    const expectPassedOn = (): void => {
      const child = detachedChildEnv(true);
      expect(child).toMatchObject({ ...GITHUB_ENV, WORKFLOW_ID: '', ARCHON_NODE_EXECUTION: '' });
      expect(carriesRunGitHubIdentity(child)).toBe(true);
      Object.assign(process.env, child);
    };
    Object.assign(process.env, GITHUB_ENV, node('first'));
    expectPassedOn();
    // From the second run's executor, and then from a node of it.
    expectPassedOn();
    Object.assign(process.env, node('second'));
    expectPassedOn();
  });

  test('marks a run owner, and blanks the marker for a child that owns no run', () => {
    expect(detachedChildEnv(true)[DETACHED_RUN_OWNER_ENV]).toBe('1');
    expect(detachedChildEnv(false)[DETACHED_RUN_OWNER_ENV]).toBe('');
  });
});
