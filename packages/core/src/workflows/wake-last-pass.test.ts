import { afterEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { hostname } from 'node:os';
import { mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import {
  readWakeLastPass,
  recordWakeLastExit,
  recordWakePass,
  wakeJobFailure,
  wakeJobId,
  wakeJobState,
  wakeLastPassPath,
  wakerStanding,
  wakerPassPath,
  writeWakeLastPass,
} from './wake-last-pass';

const track = trackTempRoots();

describe('reading the wake last-pass record', () => {
  test('no record is none, a valid one reads, and one that fails the schema is unreadable', async () => {
    const directory = track(await mkdtemp(join(tmpdir(), 'archon-wake-last-pass-')));
    const path = join(directory, 'last-pass.json');
    expect(await readWakeLastPass(path)).toEqual({ kind: 'none' });

    const retention = {
      at: '2026-11-24T12:00:00.000Z',
      ok: true,
      errors: [],
      runs: 1,
      bytes: 10,
      kept: [],
      unlocated: [],
    };
    const pass = {
      at: '2026-11-24T12:00:00.000Z',
      pid: 7,
      ok: true,
      parts: { retention: { ...retention, events: 7 } },
    };
    await writeWakeLastPass(path, pass);
    expect(await readWakeLastPass(path)).toEqual({ kind: 'read', pass });
    // A record an older watcher wrote, with no event count, still reads.
    const older = { ...pass, parts: { retention } };
    await writeWakeLastPass(path, older);
    expect(await readWakeLastPass(path)).toEqual({ kind: 'read', pass: older });

    await writeFile(path, JSON.stringify({ ...pass, ok: 'yes' }));
    const invalid = await readWakeLastPass(path);
    expect(invalid.kind).toBe('unreadable');
    expect(invalid.kind === 'unreadable' && invalid.reason).toContain('ok');

    await writeFile(path, '{ not json');
    expect((await readWakeLastPass(path)).kind).toBe('unreadable');
  });
});

// A lost `schedules/` directory comes back on the next write, whichever writer makes it.
test('both writers create a missing record directory', async () => {
  const directory = track(await mkdtemp(join(tmpdir(), 'archon-wake-last-pass-')));
  const pass = { at: '2026-12-08T12:20:00.000Z', pid: 7, ok: true, parts: {} };
  const written = join(directory, 'gone', 'schedules', 'job.last-pass.json');
  await writeWakeLastPass(written, pass);
  expect(await readWakeLastPass(written)).toEqual({ kind: 'read', pass });

  const exited = join(directory, 'lost', 'schedules', 'job.last-pass.json');
  const lastExit = { at: pass.at, pid: 7, code: 1, reason: 'store closed' };
  recordWakeLastExit(exited, lastExit);
  const read = await readWakeLastPass(exited);
  expect(read.kind === 'read' && read.pass.lastExit).toEqual(lastExit);
});

describe('a waker that does not follow the job', () => {
  test('records a pass in its own record, in the established shape with only a wake part', async () => {
    const directory = track(await mkdtemp(join(tmpdir(), 'archon-wake-last-pass-')));
    const path = join(directory, 'schedules', 'waker-once.last-pass.json');
    await recordWakePass('once', false, ['a continuation failed'], path);
    // Read raw: the reader drops keys it does not know, so it cannot show a new field.
    const written = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
    expect(Object.keys(written).sort()).toEqual(['at', 'host', 'ok', 'parts', 'pid']);
    expect(written).toEqual({
      at: expect.any(String),
      pid: process.pid,
      host: hostname(),
      ok: false,
      parts: { wake: { at: written.at, ok: false, errors: ['a continuation failed'] } },
    });
  });
});

describe('whether a waker passes', () => {
  const GONE_PID = 424_242;
  const kill = process.kill.bind(process);
  afterEach(() => mock.restore());
  const gone = (...pids: number[]): void => {
    spyOn(process, 'kill').mockImplementation(((pid: number, signal?: number) => {
      if (!pids.includes(pid)) return kill(pid, signal);
      throw Object.assign(new Error('no such process'), { code: 'ESRCH' });
    }) as typeof process.kill);
  };
  const now = new Date('2026-12-02T12:00:00.000Z');
  const pass = (at: string, pid = GONE_PID, host: string | null = hostname(), ok = true) => ({
    at,
    pid,
    ...(host === null ? {} : { host }),
    ok,
    parts: { wake: { at, ok, errors: [] } },
  });
  // A real home with its schedules directory: the rule reads each record at its own path.
  const home = async () => {
    const archonHome = await realpath(track(await mkdtemp(join(tmpdir(), 'archon-wakers-'))));
    await mkdir(join(archonHome, 'schedules'));
    return {
      archonHome,
      job: wakeLastPassPath({ id: wakeJobId(archonHome), archonHome }),
      once: wakerPassPath('once', archonHome),
      watch: wakerPassPath('watch', archonHome),
    };
  };

  test('no record at all proves no waker: no job, no pass and no server', async () => {
    const { archonHome } = await home();
    expect(await wakerStanding(now, archonHome)).toEqual({ standing: 'absent', lastPass: null });
  });

  test("an installed job's record or a one-shot's of any age keeps it unknown, a failed pass too", async () => {
    gone(GONE_PID);
    for (const ok of [true, false]) {
      const job = await home();
      await writeWakeLastPass(job.job, pass('2026-11-01T00:00:00.000Z', GONE_PID, hostname(), ok));
      expect(await wakerStanding(now, job.archonHome)).toEqual({
        standing: 'unknown',
        record: 'job',
        path: job.job,
      });
      const once = await home();
      await writeWakeLastPass(
        once.once,
        pass('2026-12-02T08:00:00.000Z', GONE_PID, hostname(), ok)
      );
      expect(await wakerStanding(now, once.archonHome)).toEqual({
        standing: 'unknown',
        record: 'once',
        path: once.once,
      });
    }
  });

  test('a gone watch or server on this host counts once two passes have gone by', async () => {
    gone(GONE_PID);
    const { archonHome, watch } = await home();
    // Exactly 10 seconds old: a live co-writer may still rewrite it.
    await writeWakeLastPass(watch, pass('2026-12-02T11:59:50.000Z'));
    expect(await wakerStanding(now, archonHome)).toMatchObject({
      standing: 'unknown',
      record: 'watch',
      path: watch,
      reason: 'recent',
    });
    await writeWakeLastPass(watch, pass('2026-12-02T11:59:49.999Z'));
    expect(await wakerStanding(now, archonHome)).toEqual({
      standing: 'absent',
      lastPass: '2026-12-02T11:59:49.999Z',
    });
  });

  test('whether a pass succeeded is not evidence either way', async () => {
    gone(GONE_PID);
    const { archonHome, watch } = await home();
    const stale = '2026-12-02T11:00:00.000Z';
    await writeWakeLastPass(watch, pass(stale, GONE_PID, hostname(), false));
    expect(await wakerStanding(now, archonHome)).toEqual({ standing: 'absent', lastPass: stale });
    await writeWakeLastPass(watch, pass(stale, process.pid, hostname(), true));
    expect(await wakerStanding(now, archonHome)).toMatchObject({ standing: 'unknown' });
  });

  test('a live pid, another or unrecorded host, an unreadable record and a shared database stay unknown', async () => {
    gone(GONE_PID);
    const { archonHome, watch } = await home();
    const stale = '2026-12-02T11:00:00.000Z';
    await writeWakeLastPass(watch, pass(stale, process.pid));
    expect(await wakerStanding(now, archonHome)).toMatchObject({
      standing: 'unknown',
      reason: 'pid_live',
    });
    await writeWakeLastPass(watch, pass(stale, GONE_PID, 'another-host'));
    expect(await wakerStanding(now, archonHome)).toMatchObject({
      standing: 'unknown',
      reason: 'other_host',
    });
    await writeWakeLastPass(watch, pass(stale, GONE_PID, null));
    expect(await wakerStanding(now, archonHome)).toMatchObject({
      standing: 'unknown',
      reason: 'no_host',
    });
    await writeFile(watch, '{ not json');
    expect(await wakerStanding(now, archonHome)).toEqual({
      standing: 'unknown',
      record: 'unreadable',
      path: watch,
    });
    const empty = await home();
    const previous = process.env.DATABASE_URL;
    process.env.DATABASE_URL = 'postgresql://unused.invalid/archon';
    try {
      expect(await wakerStanding(now, empty.archonHome)).toEqual({
        standing: 'unknown',
        record: 'store',
      });
    } finally {
      if (previous === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = previous;
    }
  });

  test('a recent record of a live process on this host proves a waker, whatever record sits beside it', async () => {
    const recent = '2026-12-02T11:59:58.000Z';
    const { archonHome, job, once, watch } = await home();
    await writeWakeLastPass(watch, pass(recent, process.pid, hostname(), false));
    expect(await wakerStanding(now, archonHome)).toEqual({
      standing: 'present',
      record: 'watch',
      path: watch,
      lastPass: recent,
      reason: 'recent',
    });
    await writeWakeLastPass(once, pass(recent));
    expect(await wakerStanding(now, archonHome)).toEqual({
      standing: 'present',
      record: 'once',
      path: once,
    });
    await writeWakeLastPass(job, pass(recent));
    expect(await wakerStanding(now, archonHome)).toEqual({
      standing: 'present',
      record: 'job',
      path: job,
    });
    const previous = process.env.DATABASE_URL;
    process.env.DATABASE_URL = 'postgresql://unused.invalid/archon';
    try {
      expect(await wakerStanding(now, archonHome)).toEqual({
        standing: 'present',
        record: 'store',
      });
    } finally {
      if (previous === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = previous;
    }
    // A pid that is live here says nothing about a record another host wrote.
    const other = await home();
    await writeWakeLastPass(other.watch, pass(recent, process.pid, 'another-host'));
    expect(await wakerStanding(now, other.archonHome)).toMatchObject({
      standing: 'unknown',
      reason: 'other_host',
    });
  });

  test('the wake job keeps failing once its failures span five minutes, or its gone watcher was not replaced', async () => {
    gone(GONE_PID);
    const at = '2026-12-02T11:59:58.000Z';
    const failing = (since: string) => ({ since, at, reason: 'database unavailable' });
    const long = { state: 'failing', since: '2026-12-02T11:54:58.000Z' };
    const oldPass = '2026-12-02T11:54:00.000Z';
    const stopped = { state: 'stopped', since: oldPass };
    for (const [record, expected] of [
      [pass(at, process.pid), undefined],
      [
        { ...pass(at, process.pid, hostname(), false), failing: failing(long.since) },
        { ...long, cause: 'database unavailable' },
      ],
      // One millisecond short of five minutes.
      [{ ...pass(at, process.pid), failing: failing('2026-12-02T11:54:58.001Z') }, undefined],
      [pass(oldPass), stopped],
      // A watcher that failed its last pass is as gone as one that did not.
      [pass(oldPass, GONE_PID, hostname(), false), stopped],
      [{ ...pass(oldPass), restartSeconds: 179 }, stopped],
      // Its next start may still be to come.
      [{ ...pass(oldPass), restartSeconds: 180 }, undefined],
      [pass('2026-12-02T11:55:00.000Z'), undefined],
      [pass(oldPass, process.pid), undefined],
      [pass(oldPass, GONE_PID, 'another-host'), undefined],
      [
        {
          ...pass(at, process.pid),
          lastExit: { at: oldPass, pid: GONE_PID, code: 1, reason: 'store closed' },
        },
        undefined,
      ],
    ] as const) {
      const { archonHome, job } = await home();
      await writeWakeLastPass(job, record);
      const found = await wakeJobFailure(now, archonHome);
      if (expected === undefined) expect(found).toBeUndefined();
      else expect(found).toMatchObject(expected);
    }
  });

  test('a record stands as its latest pass or a later failed exit', () => {
    gone(GONE_PID);
    const at = '2026-12-02T12:00:00.000Z';
    const exit = (when: string) => ({ at: when, pid: GONE_PID, code: 1, reason: 'store closed' });
    expect(wakeJobState(pass(at, process.pid)).state).toBe('passed');
    expect(wakeJobState(pass(at)).state).toBe('stopped');
    expect(wakeJobState(pass(at, process.pid, hostname(), false))).toEqual({ state: 'failed', at });
    expect(
      wakeJobState({ ...pass(at, process.pid), lastExit: exit('2026-12-02T12:00:01.000Z') })
    ).toMatchObject({ state: 'failed', exit: { reason: 'store closed' } });
    expect(
      wakeJobState({ ...pass(at, process.pid), lastExit: exit('2026-12-02T11:59:59.000Z') }).state
    ).toBe('passed');
  });
});
