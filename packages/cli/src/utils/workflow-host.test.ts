import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import type { UnreadableStartQueueItem } from '@archon/workflows/attention-queue';
import type { TriggerExecutorCommand } from './run-job-escape';

// The launcher is faked: what the hand-off passes it is the subject, not the spawn itself.
const launched: { program: readonly string[]; command: TriggerExecutorCommand }[] = [];
let launchFails = false;
const realRunJobEscape = await import('./run-job-escape');
mock.module('./run-job-escape', () => ({
  ...realRunJobEscape,
  startTriggerExecutor: async (
    launch: { command: TriggerExecutorCommand },
    program: readonly [string, ...string[]]
  ) => {
    launched.push({ program, command: launch.command });
    if (launchFails) throw new Error('spawn failed');
    return 1;
  },
}));
const logged: { level: string; fields: unknown }[] = [];
const logger = {
  trace: () => undefined,
  debug: () => undefined,
  info: () => undefined,
  warn: (fields: unknown) => logged.push({ level: 'warn', fields }),
  error: (fields: unknown) => logged.push({ level: 'error', fields }),
  fatal: (fields: unknown) => logged.push({ level: 'fatal', fields }),
  child: () => logger,
};
const realPaths = await import('@archon/paths');
mock.module('@archon/paths', () => ({
  ...realPaths,
  createLogger: () => logger,
}));
// The engine this process recorded loading. The test picks which engine changed, the
// fixture's, since this test runs from source; it is handed over only once the host really
// recorded one, so a host that stops recording hands off nothing. The real reader is kept
// first: Bun can patch the imported namespace in place, and the mock would then call itself.
const realEngineFingerprint = await import('@archon/paths/engine-fingerprint');
const realLoadedEngine = realEngineFingerprint.loadedEngine;
type LoadedEngine = import('@archon/paths/engine-fingerprint').LoadedEngine;
let recorded: LoadedEngine | null = null;
mock.module('@archon/paths/engine-fingerprint', () => ({
  ...realEngineFingerprint,
  loadedEngine: () => (realLoadedEngine() === null ? null : recorded),
}));
const { loadEngine } = realEngineFingerprint;
const { createCliWorkflowHost } = await import('./workflow-host');
const { archonCliInvocation } = await import('@archon/paths/cli-command');
const { drainFailedItems } = await import('@archon/workflows/drain-failed-items');
const { unreadableStartRef } = await import('@archon/workflows/attention-item-refs');

const track = trackTempRoots();
const testOnPosixHost = test.skipIf(process.platform === 'win32');
const saved = {
  ARCHON_HOME: process.env.ARCHON_HOME,
  DATABASE_URL: process.env.DATABASE_URL,
  ARCHON_TRIGGER_HOST: process.env.ARCHON_TRIGGER_HOST,
  PATH: process.env.PATH,
};
afterAll(() => {
  for (const [key, value] of Object.entries(saved))
    if (value === undefined) Reflect.deleteProperty(process.env, key);
    else process.env[key] = value;
});

async function scratch(): Promise<string> {
  return realpath(track(await mkdtemp(join(tmpdir(), 'archon-hand-off-'))));
}

/** A stand-in executable: a script, never a copied system binary. */
async function stub(path: string): Promise<string> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, '#!/bin/sh\nexit 0\n');
  await chmod(path, 0o755);
  return path;
}

/**
 * End a run on `engine` through the store a `start execute --host host` process's CLI host
 * returns: the terminal write is what hands off.
 */
async function endRun(engine: LoadedEngine): Promise<void> {
  recorded = engine;
  const { store } = (await createCliWorkflowHost(undefined, 'host')).deps;
  expect(realLoadedEngine()).not.toBeNull();
  const run = await store.createWorkflowRun({ workflow_name: 'w', user_message: '' });
  await store.claimPendingWorkflowRun(run.id);
  await store.completeWorkflowRun(run.id, { duration_ms: 1 });
}

/** Install a new release over a real-file binary, as the quick installer does. */
async function replace(file: string): Promise<void> {
  await writeFile(file, '#!/bin/sh\n# 2.0\nexit 0\n');
}

beforeEach(async () => {
  launched.length = 0;
  logged.length = 0;
  launchFails = false;
  // A scratch home on the file store, with no trigger files and `host` as the install's own
  // trigger host, never this machine's name: the run end drains only `host`.
  process.env.ARCHON_HOME = await scratch();
  process.env.DATABASE_URL = '';
  process.env.ARCHON_TRIGGER_HOST = 'host';
  await writeFile(realPaths.getArchonConfigPath(), 'store: files\n');
});

describe('a run end on a replaced engine', () => {
  testOnPosixHost(
    'after a Homebrew upgrade, drains through the prefix link, not the deleted versioned file',
    async () => {
      const root = await scratch();
      const loadedFile = await stub(join(root, 'Cellar', 'archon', '1.0', 'bin', 'archon'));
      const link = join(root, 'bin', 'archon');
      await mkdir(join(root, 'bin'));
      await symlink(loadedFile, link);
      // Another archon first on PATH must not be the one the hand-off runs.
      const elsewhere = await stub(join(await scratch(), 'archon'));
      process.env.PATH = `${dirname(elsewhere)}:${saved.PATH ?? ''}`;

      const engine = loadEngine(loadedFile, true);
      // The upgrade installs 2.0, repoints the link and deletes the loaded file.
      const installedFile = await stub(join(root, 'Cellar', 'archon', '2.0', 'bin', 'archon'));
      await rm(link);
      await symlink(installedFile, link);
      await rm(loadedFile);
      expect(engine.changed()).toBe(true);

      await endRun(engine);

      expect(launched).toEqual([{ program: [link], command: { kind: 'drain', hostId: 'host' } }]);
      expect(await realpath(link)).toBe(installedFile);
    }
  );

  testOnPosixHost('a real-file binary drains through the file it loaded', async () => {
    const file = await stub(join(await scratch(), '.archon', 'bin', 'archon'));
    const engine = loadEngine(file, true);
    await replace(file);
    await endRun(engine);
    expect(launched.map(launch => launch.program)).toEqual([[file]]);
  });

  test('a source install drains through its checkout', async () => {
    // A checkout's commit does not move under this test, so only its argv comes from the load.
    const { programArguments } = loadEngine(process.execPath, false);
    await endRun({ programArguments, changed: () => true });
    expect(launched).toEqual([
      { program: archonCliInvocation(), command: { kind: 'drain', hostId: 'host' } },
    ]);
    expect(launched[0]?.program[0]).toBe(process.execPath);
  });

  testOnPosixHost(
    'a drain that cannot start is logged, and attention lists the host while a start waits on it',
    async () => {
      const file = await stub(join(await scratch(), '.archon', 'bin', 'archon'));
      const engine = loadEngine(file, true);
      await replace(file);
      launchFails = true;
      // A start the ended run's binding wrote: a replaced engine leaves it unprepared.
      const { store } = (await createCliWorkflowHost(undefined, 'host')).deps;
      const receiptId = crypto.randomUUID();
      await store.acceptStartReceipt({
        receipt: {
          id: receiptId,
          sourceInstanceId: 'source',
          deliveryId: 'delivery',
          contentDigest: 'digest',
          receivedAt: new Date().toISOString(),
          occurredAt: null,
          sourceActor: null,
        },
        outcome: 'matched',
        bindings: [
          {
            bindingId: 'next-stage',
            bindingRevision: 'v1',
            hostId: 'host',
            runAsUserId: 'operator',
            resource: 'resource',
            overlap: 'queue',
            launch: {
              cwd: '/project',
              workflowName: 'next',
              inputs: {},
              isolation: { kind: 'in-place' },
            },
          },
        ],
      });
      await endRun(engine);
      expect(launched).toHaveLength(1);
      expect(logged).toEqual([
        { level: 'error', fields: expect.objectContaining({ hostId: 'host' }) },
      ]);
      const failed = await store.listFailedHostDrains();
      const listed = [
        expect.objectContaining({
          host: { hostId: 'host', cause: 'spawn failed', failedAt: expect.any(String) },
          starts: [
            expect.objectContaining({ kind: 'trigger', receiptId, bindingId: 'next-stage' }),
          ],
          drainWith: 'archon trigger drain --host host',
        }),
      ];
      expect(await drainFailedItems(store, failed, [])).toEqual(listed);
      // An unreadable start that carries the host's failure stands for it: one fault, one item.
      const unreadable = (hostId: string, carries: boolean): UnreadableStartQueueItem => ({
        kind: 'unreadable_start',
        ref: unreadableStartRef('request'),
        project: null,
        priority: false,
        revision: 1,
        labels: {},
        pausedAt: null,
        start: { requestId: 'request', resource: 'resource', hostId, behind: 0 },
        ...(carries
          ? { drainFailed: { cause: 'spawn failed', failedAt: new Date().toISOString() } }
          : {}),
      });
      expect(await drainFailedItems(store, failed, [unreadable('host', true)])).toEqual([]);
      // Once nothing carries it, the still-failing drain lists on its own.
      expect(await drainFailedItems(store, failed, [unreadable('host', false)])).toEqual(listed);
      expect(await drainFailedItems(store, failed, [unreadable('other', true)])).toEqual(listed);
    }
  );
});
