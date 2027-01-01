// @archon-test-isolated
/**
 * The server's deps for an operator's `runStart`: the start is recorded for this server's
 * trigger host, drained there, and runs as the install operator user, the user the CLI
 * resolves on this machine. Real SQLite in a scratch home, so the user is the one the store
 * holds.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtemp, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';

const saved = {
  home: process.env.ARCHON_HOME,
  database: process.env.DATABASE_URL,
  user: process.env.ARCHON_USER_ID,
  USER: process.env.USER,
  USERNAME: process.env.USERNAME,
};
let root = '';

beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'archon-operator-deps-')));
  process.env.ARCHON_HOME = root;
  process.env.DATABASE_URL = '';
});

afterAll(async () => {
  const { closeDatabase } = await import('@archon/core/db/connection');
  await closeDatabase();
  for (const [key, value] of [
    ['ARCHON_HOME', saved.home],
    ['DATABASE_URL', saved.database],
    ['ARCHON_USER_ID', saved.user],
    ['USER', saved.USER],
    ['USERNAME', saved.USERNAME],
  ] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await removeTempTree(root);
});

/** The server's runStart deps, over a host whose drain is counted. */
async function runStartDeps() {
  const { serverOperatorDeps } = await import('./operator-deps');
  let drains = 0;
  const deps = serverOperatorDeps({
    platforms: {} as never,
    webAdapter: {} as never,
    drainQueuedStarts: async () => {
      drains += 1;
      return { hostIds: [], refusedStarts: [], retryingStarts: [], failures: [] };
    },
    triggerHostId: 'install-host',
    drainedHostIds: ['install-host'],
    wakes: false,
    appVersion: 'test',
  });
  return { runStart: deps.runStart, drains: () => drains };
}

test("an operator start runs as the CLI's user for the install identity, recorded for this server's host", async () => {
  const { findOrCreateUserByPlatformIdentity } = await import('@archon/core/db/users');
  process.env.ARCHON_USER_ID = 'install-operator';
  const { runStart, drains } = await runStartDeps();
  const cliUser = await findOrCreateUserByPlatformIdentity('cli', 'install-operator');
  expect(await runStart.runAs({ kind: 'operator' })).toBe(cliUser.id);
  expect(await runStart.hostId()).toBe('install-host');
  await runStart.started([]);
  expect(drains()).toBe(1);
});

test('with no identity in the environment it runs as the one `operator` identity', async () => {
  const { findOrCreateUserByPlatformIdentity } = await import('@archon/core/db/users');
  process.env.ARCHON_USER_ID = '';
  process.env.USER = ' ';
  process.env.USERNAME = '';
  const { runStart } = await runStartDeps();
  const operator = await findOrCreateUserByPlatformIdentity('cli', 'operator');
  expect(await runStart.runAs({ kind: 'operator' })).toBe(operator.id);
});

test.each([true, false])(
  'with wakes %p, the server reports that host fact and leaves a signalled run to a waker',
  async wakes => {
    const { serverOperatorDeps } = await import('./operator-deps');
    const deps = serverOperatorDeps({
      platforms: {} as never,
      webAdapter: {} as never,
      drainQueuedStarts: async () => ({
        hostIds: [],
        refusedStarts: [],
        retryingStarts: [],
        failures: [],
      }),
      triggerHostId: 'install-host',
      drainedHostIds: ['install-host'],
      wakes,
      appVersion: 'test',
    });
    expect(deps.hostWaking).toBe(wakes ? 'wakes' : 'no_wake_server');
    // A signalled run is left to a waker, never continued inside the request.
    expect(deps.continueSignaledWait).toBeUndefined();
  }
);
