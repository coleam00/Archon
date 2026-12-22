/** The record each event watcher keeps of the set it runs, and what is read from it. */
import { describe, expect, test } from 'bun:test';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { currentProcessOwner } from '@archon/paths/process-owner';
import { trackTempRoots } from '@archon/paths/test-utils';
import type { EventSetSnapshot } from './event-set';
import {
  eventWatcherRecorder,
  eventWatcherStanding,
  latestBindingReads,
  readEventWatchers,
} from './event-watchers';
import type { ObservedSourceReport } from './source-plugins';

const trackTempRoot = trackTempRoots();
const directory = () =>
  join(trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-event-watchers-'))), 'event-watchers');

const set = (seen: string): EventSetSnapshot => ({
  sources: [],
  files: [{ file: '/e/bindings/a.json', seen, state: 'loaded' }],
  faults: [],
});
const report = (bindings: ObservedSourceReport['bindings']): ObservedSourceReport => ({
  source: 'forge',
  cause: 'interval',
  waits: 0,
  labels: 1,
  openedIssues: 0,
  reads: 1,
  receipts: [],
  replayed: [],
  conflicts: 0,
  unserved: [],
  unservedBindings: [],
  bindings,
});
const { host } = currentProcessOwner;
const endedPid = (): number => Bun.spawnSync([process.execPath, '--version']).pid;

/** A record another watcher left, as its file holds it. */
async function leave(path: string, name: string, over: object): Promise<void> {
  await mkdir(path, { recursive: true });
  const now = new Date().toISOString();
  await writeFile(
    join(path, `${name}.json`),
    JSON.stringify({
      ...{ host, pid: endedPid(), instance: name, kind: 'job', startedAt: now, at: now },
      ...{ files: [], notices: [], bindings: [], ...over },
    })
  );
}

describe('a watcher record', () => {
  test('holds the set and the last read and failure of each binding, and takes over an ended watcher', async () => {
    const path = directory();
    const read = {
      sourceInstanceId: 'forge',
      bindingId: 'old',
      lastRead: '2026-01-01T00:00:00.000Z',
    };
    await leave(path, 'ended', { bindings: [read] });
    await leave(path, 'elsewhere', { host: 'another-host', bindings: [] });

    const recorder = eventWatcherRecorder('watch', [], path);
    await recorder.runs(set('one'));
    await recorder.pass(set('two'), [report([{ bindingId: 'a', error: 'no access' }])]);
    await recorder.pass(set('two'), [report([{ bindingId: 'a' }])]);

    // The ended one of this host is gone, with its reads kept; another host's is not ours to end.
    expect((await readdir(path)).sort()).toEqual(
      [`${currentProcessOwner.instance}.json`, 'elsewhere.json'].sort()
    );
    const records = await readEventWatchers(path);
    const own = records.find(({ watcher }) => watcher.pid === process.pid)?.watcher;
    expect(own).toMatchObject({ kind: 'watch', files: [{ seen: 'two', state: 'loaded' }] });
    const latest = latestBindingReads(records.map(({ watcher }) => watcher));
    expect(latest('forge', 'old')).toEqual(read);
    // A later clean read leaves the last failure on record beside it.
    expect(latest('forge', 'a')).toMatchObject({
      lastRead: expect.any(String),
      lastFailure: { error: 'no access' },
    });
  });

  test('counts as running until the watcher ends it, and an ended process as ended', async () => {
    const path = directory();
    const recorder = eventWatcherRecorder('server', [], path);
    await recorder.pass(set('one'), []);
    const own = async () => (await readEventWatchers(path))[0]?.watcher;
    const standing = async () => {
      const watcher = await own();
      return watcher && eventWatcherStanding(watcher);
    };
    expect(await standing()).toBe('running');
    await recorder.stop();
    expect(await standing()).toBe('ended');

    const quiet = { ...(await own()), stoppedAt: undefined, host: 'another-host' };
    const at = Date.parse(quiet.at ?? '');
    const judged = (ms: number) =>
      eventWatcherStanding(quiet as Parameters<typeof eventWatcherStanding>[0], new Date(at + ms));
    expect([judged(1_000), judged(600_000)]).toEqual(['running', 'unconfirmed']);
  });

  test('of a newer Archon reads: a key, a kind and a state this one does not know', async () => {
    const path = directory();
    await leave(path, 'newer', {
      ...{ kind: 'cluster', future: true },
      files: [{ file: '/e/a.json', seen: 'x', state: 'paused', future: 1 }],
    });
    await writeFile(join(path, 'damaged.json'), '{');
    const records = await readEventWatchers(path);
    expect(records.map(({ watcher }) => [watcher.kind, watcher.files[0]?.state])).toEqual([
      ['cluster', 'paused'],
    ]);
  });

  test('that cannot be written fails no pass', async () => {
    const path = directory();
    await writeFile(path, 'a file where the directory should be');
    const recorder = eventWatcherRecorder('once', [], path);
    await recorder.pass(set('one'), []);
    expect(await readFile(path, 'utf8')).toBe('a file where the directory should be');
  });
});
