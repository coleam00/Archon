// @archon-test-isolated
/** Who a start that was not prepared is said to be tried again by, from a scratch home's records. */
import { afterAll, beforeEach, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getTriggerHostPath } from '@archon/paths/archon-paths';
import { currentProcessOwner } from '@archon/paths/process-owner';
import { trackTempRoots } from '@archon/paths/test-utils';
import { eventWatchersPath, type EventWatcherKind } from '../workflows/event-watchers';
import { getTriggersPath } from '../workflows/trigger-files';
import { recordWakePass } from '../workflows/wake-last-pass';
import { startRetrier } from './start-retrier';

const track = trackTempRoots();
const saved = { ...process.env };

beforeEach(async () => {
  process.env.ARCHON_HOME = track(await mkdtemp(join(tmpdir(), 'archon-start-retrier-')));
  process.env.DATABASE_URL = '';
  process.env.ARCHON_TRIGGER_HOST = '';
  await writeFile(
    getTriggerHostPath(),
    JSON.stringify({ hostId: 'host', adoptedHostIds: ['old-host'], fileHostIds: ['file-host'] })
  );
});

afterAll(() => {
  for (const key of ['ARCHON_HOME', 'DATABASE_URL', 'ARCHON_TRIGGER_HOST'])
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
});

const retrier = (hostId: string, serves: readonly string[] = []) =>
  startRetrier(
    { hostWaking: 'wakes_none', drainsHost: id => serves.includes(id) },
    { listQueuedStartsOffHosts: async () => [] },
    hostId
  );

/** A watcher of `kind` that this process, which runs, stands for. */
async function watcher(kind: EventWatcherKind): Promise<void> {
  const now = new Date().toISOString();
  await mkdir(eventWatchersPath(), { recursive: true });
  await writeFile(
    join(eventWatchersPath(), `${kind}.json`),
    JSON.stringify({
      ...currentProcessOwner,
      kind,
      startedAt: now,
      at: now,
      files: [],
      notices: [],
      bindings: [],
    })
  );
}

test('the server that drains the host tries it again', async () => {
  expect(await retrier('host', ['host'])).toEqual({
    by: 'this_server',
    command: 'archon trigger drain --host host',
  });
});

test('with no waker and no server nothing does, and the ways to start a waker are named', async () => {
  expect(await retrier('host')).toEqual({
    by: 'nothing',
    command: 'archon trigger drain --host host',
    wakeWith: expect.arrayContaining([expect.stringContaining('archon ')]),
  });
});

test('no waker is offered for a host this install does not drain', async () => {
  await watcher('watch');
  expect(await retrier('elsewhere')).toEqual({
    by: 'nothing',
    command: 'archon trigger drain --host elsewhere',
  });
});

test('a running wake watch tries it on every host the install drains, a server on its own', async () => {
  await watcher('server');
  expect((await retrier('old-host')).by).toBe('running_process');
  expect((await retrier('file-host')).by).toBe('nothing');
  await watcher('watch');
  expect((await retrier('file-host')).by).toBe('running_process');
});

test('a one-shot waker, whose schedule is not known, leaves it unknown', async () => {
  await watcher('once');
  await recordWakePass('once', true, []);
  expect((await retrier('host')).by).toBe('unknown');
});

test('while the trigger files cannot be read, a host the install keeps is still answered', async () => {
  await rm(getTriggersPath(), { recursive: true, force: true });
  await writeFile(getTriggersPath(), '');
  expect(await retrier('file-host')).toMatchObject({
    by: 'nothing',
    wakeWith: expect.arrayContaining([expect.stringContaining('archon ')]),
  });
  await watcher('watch');
  expect((await retrier('file-host')).by).toBe('running_process');
  // Only the trigger files could name this one.
  expect((await retrier('elsewhere')).by).toBe('unknown');
});

test('a host file that does not read leaves it unknown and still names the drain', async () => {
  await writeFile(getTriggerHostPath(), '{');
  expect(await retrier('host')).toEqual({
    by: 'unknown',
    command: 'archon trigger drain --host host',
  });
});
