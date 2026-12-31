// @archon-test-isolated
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import { closeDatabase, getDatabase, resetDatabase } from '@archon/core/db/connection';
import { createWorkflowStore } from '@archon/core/workflows/store-adapter';
import { engineFingerprint } from '@archon/paths/engine-fingerprint';
import { connectUpdateDeps } from './update-deps';

const KEYS = ['ARCHON_HOME', 'DATABASE_URL', 'ARCHON_USER_ID'];
const saved = Object.fromEntries(KEYS.map(key => [key, process.env[key]]));
let root = '';

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'archon-update-deps-'));
  for (const key of KEYS) delete process.env[key];
  process.env.ARCHON_HOME = join(root, 'home');
  process.env.ARCHON_USER_ID = 'operator';
  resetDatabase();
});

afterEach(async () => {
  await closeDatabase();
  for (const key of KEYS) {
    const value = saved[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await removeTempTree(root);
});

/** A trigger file binding a pack's stage to a project, as a pack install writes it. */
async function bindPack(pack: string, project: string): Promise<void> {
  const triggers = join(root, 'home', 'triggers');
  await mkdir(triggers, { recursive: true });
  await writeFile(
    join(triggers, 'stage.json'),
    JSON.stringify({
      version: 1,
      sourceInstanceId: 'stage',
      binding: {
        bindingId: 'stage',
        bindingRevision: null,
        hostId: 'host',
        runAsUserId: 'operator',
        resource: 'stage',
        overlap: 'queue',
        launch: {
          cwd: project,
          discoveryCwd: pack,
          workflowName: 'stage',
          inputs: {},
          isolation: { kind: 'default' },
        },
      },
      on: { runEnded: { workflowName: 'plan', outcome: 'planned' } },
    })
  );
}

test('the update reads the install through the engine and withdraws only the hold set it made', async () => {
  // An install with a pending run nothing holds, and a pack bound to a project.
  const live = await createWorkflowStore().createWorkflowRun({
    workflow_name: 'live',
    user_message: '',
  });
  await closeDatabase();
  await bindPack(join(root, 'pack'), join(root, 'project'));

  const deps = await connectUpdateDeps(['archon'], {});
  // Engine state is read in-process: no command runs for it.
  const spawned = spyOn(Bun, 'spawn');
  try {
    expect(deps.store).toMatchObject({ kind: 'sqlite', exists: true });
    expect(await deps.runs()).toEqual({ live: [live.id], paused: 0 });
    expect(await deps.discoverSources()).toEqual([
      { source: join(root, 'pack'), cwd: join(root, 'project') },
    ]);
    expect(await deps.currentHold()).toBeNull();
    expect(spawned).not.toHaveBeenCalled();
  } finally {
    spawned.mockRestore();
  }
  // Preflight opened the database read-only.
  await expect(getDatabase().query('DELETE FROM remote_agent_workflow_runs')).rejects.toThrow();

  const writes = await deps.openForWrites();
  const mine = await writes.setHold();
  if (mine.alreadySet) throw new Error('the install was already held');
  expect(await deps.currentHold()).toEqual(mine.hold);
  // The hold is set through the hold operation, recorded as `archon hold set` records it.
  const store = createWorkflowStore();
  expect((await store.listHolds()).holds).toMatchObject([
    { target: { scope: 'install' }, setBy: 'cli', reason: 'archon update' },
  ]);
  // Someone withdraws this update's hold and sets their own.
  await store.withdrawHold({ scope: 'install' });
  const { hold: theirs } = await store.setHold({
    target: { scope: 'install' },
    setBy: 'owner',
    reason: null,
  });
  expect(await writes.withdrawIfSet(mine.setId)).toBe(false);
  expect((await store.listHolds()).holds).toEqual([theirs]);
});

test("withdrawing the update's hold drains what it kept, and startHeld reports what the drain left", async () => {
  await bindPack(join(root, 'pack'), join(root, 'project'));
  const deps = await connectUpdateDeps(['archon'], {});
  const writes = await deps.openForWrites();
  const mine = await writes.setHold();
  if (mine.alreadySet) throw new Error('the install was already held');

  // A start on the trigger file's host, which the update's hold keeps. Its run-as user does
  // not exist, so the drain refuses it, and startHeld names what starts it again.
  const store = createWorkflowStore();
  const receiptId = crypto.randomUUID();
  await store.acceptStartReceipt({
    receipt: {
      id: receiptId,
      sourceInstanceId: 'stage',
      deliveryId: null,
      contentDigest: receiptId,
      receivedAt: new Date().toISOString(),
      occurredAt: null,
      sourceActor: null,
    },
    outcome: 'matched',
    bindings: [
      {
        bindingId: 'stage',
        bindingRevision: null,
        hostId: 'host',
        runAsUserId: 'operator',
        resource: 'stage',
        capacity: 1,
        overlap: 'queue',
        launch: { cwd: root, workflowName: 'stage', inputs: {}, isolation: { kind: 'in-place' } },
      },
    ],
  });
  expect((await store.listHeldStarts()).map(start => start.holds.length)).toEqual([1]);

  expect(await writes.withdrawIfSet(mine.setId)).toBe(true);
  // The withdrawal drained the host: the start is no longer waiting.
  expect(await store.listHeldStarts()).toEqual([]);
  const startId = (await store.getStartReceipt(receiptId))?.bindings[0]?.startId ?? '';
  expect(await writes.startHeld()).toEqual([
    expect.stringContaining(`archon start retry --start ${startId}`),
  ]);
});

test("a drain that cannot run after the update's withdrawal is reported, and the hold is withdrawn", async () => {
  const deps = await connectUpdateDeps(['archon'], {});
  const writes = await deps.openForWrites();
  const mine = await writes.setHold();
  if (mine.alreadySet) throw new Error('the install was already held');
  // Which hosts to drain cannot be read, so the drain throws before its first host.
  await writeFile(join(root, 'home', 'trigger-host.json'), 'not json');

  expect(await writes.withdrawIfSet(mine.setId)).toBe(true);
  expect(await deps.currentHold()).toBeNull();
  expect(await writes.startHeld()).toEqual([
    expect.stringMatching(
      /^The hold is withdrawn, but the drain after it could not run.*\n {2}The cause: The trigger host file/
    ),
  ]);
});

test('a home with no database yet is read as empty and left without one', async () => {
  const deps = await connectUpdateDeps(['archon'], {});
  expect(deps.store).toMatchObject({ kind: 'sqlite', exists: false });
  expect(await deps.runs()).toEqual({ live: [], paused: 0 });
  expect(await deps.currentHold()).toBeNull();
  await closeDatabase();
  await expect(Bun.file(join(root, 'home', 'archon.db')).exists()).resolves.toBe(false);
});

test('a trigger file that does not read refuses discovery instead of being skipped', async () => {
  await bindPack(join(root, 'pack'), join(root, 'project'));
  await writeFile(join(root, 'home', 'triggers', 'broken.json'), 'not json');
  const deps = await connectUpdateDeps(['archon'], {});
  await expect(deps.discoverSources()).rejects.toThrow('broken.json');
});

test("a release install reads Archon's own releases", async () => {
  const deps = await connectUpdateDeps(['archon'], {});
  const answer = async (input: string | URL | Request) =>
    String(input).endsWith('/releases/latest')
      ? new Response(null, {
          status: 302,
          headers: { location: '/coleam00/Archon/releases/tag/v0.20.0' },
        })
      : new Response('bytes');
  const fetched = spyOn(globalThis, 'fetch').mockImplementation(
    Object.assign(answer, { preconnect: fetch.preconnect })
  );
  try {
    expect(await deps.latestRelease()).toBe('v0.20.0');
    await deps.release('v0.20.0').file('checksums.txt');
    expect(fetched.mock.calls.map(([input]) => String(input))).toEqual([
      'https://github.com/coleam00/Archon/releases/latest',
      'https://github.com/coleam00/Archon/releases/download/v0.20.0/checksums.txt',
    ]);
  } finally {
    fetched.mockRestore();
  }
});

test.skipIf(process.platform === 'win32')(
  'a release binary reached through a link is read as the file the link leads to now',
  async () => {
    // A Homebrew layout: `brew upgrade` installs the new keg, repoints the link and removes
    // the old keg, whose file this process would have been started from.
    const prefix = join(root, 'prefix');
    const keg = (version: string) => join(prefix, 'Cellar', 'archon', version, 'bin', 'archon');
    const link = join(prefix, 'bin', 'archon');
    for (const version of ['0.19.0', '0.20.0']) {
      await mkdir(join(keg(version), '..'), { recursive: true });
      await writeFile(keg(version), `archon v${version}`, { mode: 0o755 });
    }
    await mkdir(join(prefix, 'bin'));
    await symlink(keg('0.19.0'), link);

    const deps = await connectUpdateDeps([link], {}, true);
    const before = deps.revision();
    expect(before).toBe(engineFingerprint(keg('0.19.0'), true));
    await rm(link);
    await symlink(keg('0.20.0'), link);
    await rm(join(prefix, 'Cellar', 'archon', '0.19.0'), { recursive: true });

    expect(deps.revision()).toBe(engineFingerprint(keg('0.20.0'), true));
    expect(deps.revision()).not.toBe(before);
    expect(deps.installation()).toBe(await realpath(keg('0.20.0')));
    await closeDatabase();
  }
);
