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
  wakeJobId,
  wakeLastPassPath,
  wakerAbsence,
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

describe('whether no waker can pass', () => {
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
    expect(await wakerAbsence(now, archonHome)).toEqual({ absent: true, lastPass: null });
  });

  test("an installed job's record or a one-shot's of any age keeps it unknown, a failed pass too", async () => {
    gone(GONE_PID);
    for (const ok of [true, false]) {
      const job = await home();
      await writeWakeLastPass(job.job, pass('2026-11-01T00:00:00.000Z', GONE_PID, hostname(), ok));
      expect(await wakerAbsence(now, job.archonHome)).toEqual({
        absent: false,
        record: 'job',
        path: job.job,
      });
      const once = await home();
      await writeWakeLastPass(
        once.once,
        pass('2026-12-02T08:00:00.000Z', GONE_PID, hostname(), ok)
      );
      expect(await wakerAbsence(now, once.archonHome)).toEqual({
        absent: false,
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
    expect(await wakerAbsence(now, archonHome)).toMatchObject({
      absent: false,
      record: 'watch',
      path: watch,
      reason: 'recent',
    });
    await writeWakeLastPass(watch, pass('2026-12-02T11:59:49.999Z'));
    expect(await wakerAbsence(now, archonHome)).toEqual({
      absent: true,
      lastPass: '2026-12-02T11:59:49.999Z',
    });
  });

  test('whether a pass succeeded is not evidence either way', async () => {
    gone(GONE_PID);
    const { archonHome, watch } = await home();
    const stale = '2026-12-02T11:00:00.000Z';
    await writeWakeLastPass(watch, pass(stale, GONE_PID, hostname(), false));
    expect(await wakerAbsence(now, archonHome)).toEqual({ absent: true, lastPass: stale });
    await writeWakeLastPass(watch, pass(stale, process.pid, hostname(), true));
    expect(await wakerAbsence(now, archonHome)).toMatchObject({ absent: false });
  });

  test('a live pid, another or unrecorded host, an unreadable record and a shared database stay unknown', async () => {
    gone(GONE_PID);
    const { archonHome, watch } = await home();
    const stale = '2026-12-02T11:00:00.000Z';
    await writeWakeLastPass(watch, pass(stale, process.pid));
    expect(await wakerAbsence(now, archonHome)).toMatchObject({
      absent: false,
      reason: 'pid_live',
    });
    await writeWakeLastPass(watch, pass(stale, GONE_PID, 'another-host'));
    expect(await wakerAbsence(now, archonHome)).toMatchObject({
      absent: false,
      reason: 'other_host',
    });
    await writeWakeLastPass(watch, pass(stale, GONE_PID, null));
    expect(await wakerAbsence(now, archonHome)).toMatchObject({
      absent: false,
      reason: 'no_host',
    });
    await writeFile(watch, '{ not json');
    expect(await wakerAbsence(now, archonHome)).toEqual({
      absent: false,
      record: 'unreadable',
      path: watch,
    });
    const empty = await home();
    const previous = process.env.DATABASE_URL;
    process.env.DATABASE_URL = 'postgresql://unused.invalid/archon';
    try {
      expect(await wakerAbsence(now, empty.archonHome)).toEqual({ absent: false, record: 'store' });
    } finally {
      if (previous === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = previous;
    }
  });
});
