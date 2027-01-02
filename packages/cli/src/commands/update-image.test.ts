import { expect, it } from 'bun:test';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import type { Store, UpdateDeps, UpdateFlags } from './update';
import { parseUpdateFlags } from './update-entry';
import { mountPointOf, updateImage } from './update-image';
import type { InstallHold } from './update-report';

const track = trackTempRoots();
const THEIRS: InstallHold = { setBy: 'ops', setAt: '2026-12-09T08:00:00.000Z', setId: 'theirs' };

/**
 * A Docker install on a real scratch home, so the record is the file a new container reads.
 * `state` is what changes between two calls: the image's build, the hold, the live runs, the
 * checks that fail. `calls` is every write and every check, in order.
 */
function dockerInstall(store: Store = { kind: 'sqlite', path: '/home/archon.db', exists: true }) {
  const home = track(mkdtempSync(join(tmpdir(), 'archon-update-image-')));
  const state = {
    build: 'image-a',
    hold: null as InstallHold | null,
    live: [] as string[],
    failing: new Set<string>(),
    lost: new Set<string>(),
  };
  const calls: string[] = [];
  let sets = 0;
  let clock = Date.parse('2026-12-09T10:00:00.000Z');
  const unused = (): never => {
    throw new Error('a Docker update does not ask this');
  };
  const deps: UpdateDeps = {
    exec: async argv => {
      const name = argv.filter(arg => arg !== '--json').join(' ');
      calls.push(name);
      return { code: state.failing.has(name) ? 1 : 0, stdout: '', stderr: '' };
    },
    archon: (...args) => args,
    store,
    currentHold: async () => state.hold,
    runs: async () => ({ live: state.live, paused: 0 }),
    revision: () => state.build,
    discoverSources: async () => [{ source: '/packs/factory', cwd: '/projects/site' }],
    openForWrites: async () => ({
      setHold: async () => {
        if (state.hold !== null) return { hold: state.hold, alreadySet: true };
        calls.push('hold');
        sets += 1;
        const setId = `set-${String(sets)}`;
        state.hold = { setBy: 'updater', setAt: new Date(clock).toISOString(), setId };
        return { hold: state.hold, alreadySet: false, setId };
      },
      withdrawIfSet: async setId => {
        if (state.hold?.setId !== setId) return false;
        calls.push(`withdraw ${setId}`);
        state.hold = null;
        return true;
      },
      startHeld: async () => [],
    }),
    backupHome: async dir => {
      calls.push('backup');
      return {
        ok: true,
        result: {
          path: join(dir, 'archon-backup-fake'),
          takenAt: new Date(clock).toISOString(),
          database: { quickCheck: 'ok', bytes: 1 },
          files: [],
          unclassified: [],
          notHeld: [],
        },
      };
    },
    latestRelease: async () => 'v0.22.0',
    upgradingPages: async () => [],
    announce: async () => undefined,
    sleep: async ms => {
      clock += ms;
    },
    now: () => new Date(clock),
    wakeJob: unused,
    installation: unused,
    services: unused,
    release: unused,
    installedPlugins: unused,
    archonOnPath: unused,
  };
  const flags: UpdateFlags = {
    dryRun: false,
    backupDir: '/backups',
    waitMinutes: 1,
    pollSeconds: 30,
    restartSeconds: 60,
    databaseBackedUp: false,
    workflowSources: [],
    given: [],
  };
  /** One `archon update`; what it did is in `calls`, which starts empty. */
  const update = (overrides: Partial<UpdateFlags> = {}, release: string | null = null) => {
    calls.length = 0;
    return updateImage(
      { ...flags, ...overrides },
      {
        // The same version before and after: only the build tells two images apart.
        version: '0.21.2',
        release,
        home,
        invokedFrom: '/app',
        onMount: async path => !state.lost.has(path),
        connect: async () => deps,
      }
    );
  };
  /** The record as the next container reads it; undefined when there is none. */
  const record = (): string | undefined => {
    try {
      return readFileSync(join(home, 'prepared-update.json'), 'utf8');
    } catch {
      return undefined;
    }
  };
  return { home, state, calls, update, record };
}
const CHECKS = [
  'doctor',
  'trigger check',
  'validate workflows --all',
  'validate workflows --workflow-source /packs/factory',
];

it('holds and backs up, and on the new image checks and lifts its own hold', async () => {
  const { state, calls, update, record } = dockerInstall();
  expect(await update()).toMatchObject({ ok: true, stage: 'prepared' });
  expect(calls).toEqual(['hold', 'backup']);

  state.build = 'image-b';
  expect(await update()).toMatchObject({
    ok: true,
    stage: 'finished',
    backup: join('/backups', 'archon-backup-fake'),
  });
  expect(calls).toEqual([...CHECKS, 'withdraw set-1']);
  expect(record()).toBeUndefined();
});

it('changes nothing and checks nothing while the image is the same', async () => {
  const { state, calls, update, record } = dockerInstall();
  await update();
  const prepared = record();
  expect(await update()).toMatchObject({ ok: false, stage: 'unchanged' });
  expect(calls).toEqual([]);
  expect(state.hold?.setId).toBe('set-1');
  expect(prepared).toBeDefined();
  expect(record()).toBe(prepared);
});

it('keeps its hold while a check fails, and lifts it on the call that passes', async () => {
  const { state, calls, update } = dockerInstall();
  await update();
  state.build = 'image-b';
  state.failing.add('trigger check');
  expect(await update()).toMatchObject({ ok: false, stage: 'stopped' });
  expect(calls).toEqual(CHECKS);
  expect(state.hold?.setId).toBe('set-1');

  state.failing.clear();
  expect(await update()).toMatchObject({ ok: true, stage: 'finished' });
  expect(state.hold).toBeNull();
});

it('completes a first call made under a hold someone else set, and leaves that hold', async () => {
  const { state, calls, update } = dockerInstall();
  state.hold = THEIRS;
  await update();
  state.build = 'image-b';
  expect(await update()).toMatchObject({ ok: true, stage: 'finished' });
  expect(calls).toEqual(CHECKS);
  expect(state.hold).toEqual(THEIRS);
});

it('starts a new update, with hold and backup, once the earlier one was given up', async () => {
  const { state, calls, update } = dockerInstall();
  await update();
  state.hold = null;
  state.build = 'image-b';
  expect(await update()).toMatchObject({ ok: true, stage: 'prepared' });
  expect(calls).toEqual(['hold', 'backup']);
});

it('never lifts a hold someone else set between the calls, and backs up under it', async () => {
  const { state, calls, update } = dockerInstall();
  await update();
  state.hold = THEIRS;
  state.build = 'image-b';
  expect(await update()).toMatchObject({ ok: true, stage: 'prepared' });
  expect(calls).toEqual(['backup']);
  state.build = 'image-c';
  expect(await update()).toMatchObject({ ok: true, stage: 'finished' });
  expect(state.hold).toEqual(THEIRS);
});

it('asks for the PostgreSQL backup before the hold, and prepares once it is confirmed', async () => {
  const { calls, update, record } = dockerInstall({ kind: 'postgresql' });
  expect(await update()).toMatchObject({ ok: false, stage: 'stopped' });
  expect(calls).toEqual([]);
  expect(record()).toBeUndefined();

  expect(await update({ databaseBackedUp: true })).toMatchObject({
    ok: true,
    stage: 'prepared',
    backup: null,
  });
  expect(calls).toEqual(['hold']);
});

it('names the backup folder and the wait again in the command that goes on', async () => {
  const { home, state, update } = dockerInstall();
  state.live = ['run-1'];
  const named = { 'backup-dir': '/mnt/backups', 'wait-minutes': '2' };
  const report = await update(parseUpdateFlags(named, home, '/', 'docker'));
  expect(report.stage).toBe('stopped');
  expect(report.next.join()).toMatch(/--backup-dir \S*backups\S* --wait-minutes 2/);
});

it('goes on under its own hold after a first call that stopped in the wait', async () => {
  const { state, calls, update } = dockerInstall();
  state.live = ['run-1'];
  expect(await update()).toMatchObject({ ok: false, stage: 'stopped' });
  expect(calls).toEqual(['hold']);

  state.live = [];
  expect(await update()).toMatchObject({ ok: true, stage: 'prepared' });
  expect(calls).toEqual(['backup']);
  state.build = 'image-b';
  await update();
  expect(state.hold).toBeNull();
});

it('takes no hold on the image of the latest release', async () => {
  const { calls, update } = dockerInstall();
  expect(await update({}, 'v0.22.0')).toMatchObject({ ok: true, stage: 'current' });
  expect(calls).toEqual([]);
});

it.each(['the home', 'the backup folder'])(
  'refuses before the hold when %s goes with the container',
  async what => {
    const { home, state, calls, update } = dockerInstall();
    state.lost.add(what === 'the home' ? home : '/backups');
    expect(await update()).toMatchObject({ ok: false, stage: 'stopped' });
    expect(calls).toEqual([]);
  }
);

it('names the mount that holds a path, and the root for what goes with the container', () => {
  const mountinfo = [
    '620 510 0:61 / / rw,relatime - overlay overlay rw',
    '621 620 0:64 / /proc rw,nosuid - proc proc rw',
    '630 620 254:1 /volumes/a/_data /.archon rw,relatime - ext4 /dev/vda1 rw',
    '631 620 254:1 /volumes/b/_data /home/appuser rw,relatime - ext4 /dev/vda1 rw',
    '632 620 254:1 /srv /mnt/my\\040backups rw,relatime - ext4 /dev/vda1 rw',
    '',
  ].join('\n');
  expect(mountPointOf(mountinfo, '/.archon')).toBe('/.archon');
  expect(mountPointOf(mountinfo, '/home/appuser/.archon-backups')).toBe('/home/appuser');
  expect(mountPointOf(mountinfo, '/mnt/my backups/archon')).toBe('/mnt/my backups');
  expect(mountPointOf(mountinfo, '/.archon-backups')).toBe('/');
});
