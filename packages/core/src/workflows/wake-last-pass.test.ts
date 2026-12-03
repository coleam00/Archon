import { afterEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { hostname } from 'node:os';
import { mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import {
  readWakeLastPass,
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

describe('a waker that does not follow the job', () => {
  test('records a pass in its own record, in the established shape with only a wake part', async () => {
    const directory = track(await mkdtemp(join(tmpdir(), 'archon-wake-last-pass-')));
    const path = join(directory, 'schedules', 'waker-once.last-pass.json');
    await recordWakePass('once', false, ['a continuation failed'], path);
    // Read raw: the reader drops keys it does not know, so it cannot show a new field.
    const written = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
    expect(Object.keys(written).sort()).toEqual(['at', 'host', 'ok', 'parts', 'pid', 'writers']);
    expect(written).toEqual({
      at: expect.any(String),
      pid: process.pid,
      host: hostname(),
      ok: false,
      parts: { wake: { at: written.at, ok: false, errors: ['a continuation failed'] } },
      writers: {},
    });
  });

  test('overlapping passes keep every writer', async () => {
    const module = new URL('./wake-last-pass.ts', import.meta.url).href;
    for (let round = 0; round < 3; round++) {
      const directory = track(await mkdtemp(join(tmpdir(), 'archon-wake-last-pass-')));
      const path = join(directory, 'waker-watch.last-pass.json');
      const script = `
        import { recordWakePass } from ${JSON.stringify(module)};
        await recordWakePass('watch', true, [], ${JSON.stringify(path)});
      `;
      const children = [0, 1].map(() =>
        Bun.spawn([process.execPath, '--eval', script], { stdout: 'pipe', stderr: 'pipe' })
      );
      for (const child of children) {
        expect(await child.exited).toBe(0);
        expect(await new Response(child.stderr).text()).toBe('');
      }
      const written = JSON.parse(await readFile(path, 'utf8')) as {
        pid: number;
        writers: Record<string, { pid: number }>;
      };
      expect(new Set([written.pid, ...Object.values(written.writers).map(w => w.pid)])).toEqual(
        new Set(children.map(child => child.pid))
      );
    }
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
    expect(await wakerAbsence(now, archonHome)).toEqual({ lastPass: null });
  });

  test("an installed job's record or a one-shot's of any age keeps it unknown, a failed pass too", async () => {
    gone(GONE_PID);
    for (const ok of [true, false]) {
      const job = await home();
      await writeWakeLastPass(job.job, pass('2026-11-01T00:00:00.000Z', GONE_PID, hostname(), ok));
      expect(await wakerAbsence(now, job.archonHome)).toBeUndefined();
      const once = await home();
      await writeWakeLastPass(
        once.once,
        pass('2026-12-02T08:00:00.000Z', GONE_PID, hostname(), ok)
      );
      expect(await wakerAbsence(now, once.archonHome)).toBeUndefined();
    }
  });

  test('a gone watch or server on this host counts once two passes have gone by', async () => {
    gone(GONE_PID);
    const { archonHome, watch } = await home();
    // Exactly 10 seconds old: a live co-writer may still rewrite it.
    await writeWakeLastPass(watch, pass('2026-12-02T11:59:50.000Z'));
    expect(await wakerAbsence(now, archonHome)).toBeUndefined();
    await writeWakeLastPass(watch, pass('2026-12-02T11:59:49.999Z'));
    expect(await wakerAbsence(now, archonHome)).toEqual({
      lastPass: '2026-12-02T11:59:49.999Z',
    });
  });

  test('a gone writer does not erase a peer still mid-pass', async () => {
    gone(GONE_PID);
    const { archonHome, watch } = await home();
    const stale = '2026-12-02T11:00:00.000Z';
    const sameHost = hostname();
    const writers = {
      [`${sameHost}:${String(GONE_PID)}`]: { at: stale, pid: GONE_PID, host: sameHost },
      [`${sameHost}:${String(process.pid)}`]: { at: stale, pid: process.pid, host: sameHost },
    };
    await writeWakeLastPass(watch, { ...pass(stale, GONE_PID), writers });
    expect(await wakerAbsence(now, archonHome)).toBeUndefined();
    // The same record with no live peer is absent.
    await writeWakeLastPass(watch, {
      ...pass(stale, GONE_PID),
      writers: { [`${sameHost}:${String(GONE_PID)}`]: writers[`${sameHost}:${String(GONE_PID)}`] },
    });
    expect(await wakerAbsence(now, archonHome)).toEqual({ lastPass: stale });
  });

  test('a pass keeps a peer writer it did not write', async () => {
    const directory = track(await mkdtemp(join(tmpdir(), 'archon-wake-last-pass-')));
    const path = join(directory, 'waker-watch.last-pass.json');
    const peer = { at: new Date().toISOString(), pid: 424_242, host: hostname() };
    await writeWakeLastPass(path, {
      ...pass(peer.at, peer.pid),
      writers: { [`${peer.host}:${String(peer.pid)}`]: peer },
    });
    await recordWakePass('watch', true, [], path);
    const written = JSON.parse(await readFile(path, 'utf8')) as {
      pid: number;
      writers: Record<string, unknown>;
    };
    expect(Object.keys(written.writers)).toEqual([`${peer.host}:${String(peer.pid)}`]);
    // The latest writer is the top-level pass, not a second entry in the peers.
    expect(written.pid).toBe(process.pid);
  });

  test('a hostless legacy pass is carried as unknown evidence', async () => {
    const directory = track(await mkdtemp(join(tmpdir(), 'archon-wake-last-pass-')));
    const path = join(directory, 'waker-watch.last-pass.json');
    const legacyAt = '2026-12-02T11:00:00.000Z';
    await writeWakeLastPass(path, pass(legacyAt, 424_242, null));
    await recordWakePass('watch', true, [], path);
    const written = JSON.parse(await readFile(path, 'utf8')) as {
      writers: Record<string, unknown>;
    };
    expect(written.writers).toEqual({
      'unknown:424242': { at: legacyAt, pid: 424_242, host: 'unknown' },
    });
  });

  test('whether a pass succeeded is not evidence either way', async () => {
    gone(GONE_PID);
    const { archonHome, watch } = await home();
    const stale = '2026-12-02T11:00:00.000Z';
    await writeWakeLastPass(watch, pass(stale, GONE_PID, hostname(), false));
    expect(await wakerAbsence(now, archonHome)).toEqual({ lastPass: stale });
    await writeWakeLastPass(watch, pass(stale, process.pid, hostname(), true));
    expect(await wakerAbsence(now, archonHome)).toBeUndefined();
  });

  test('a live pid, another or unrecorded host, an unreadable record and a shared database stay unknown', async () => {
    gone(GONE_PID);
    const { archonHome, watch } = await home();
    const stale = '2026-12-02T11:00:00.000Z';
    await writeWakeLastPass(watch, pass(stale, process.pid));
    expect(await wakerAbsence(now, archonHome)).toBeUndefined();
    await writeWakeLastPass(watch, pass(stale, GONE_PID, 'another-host'));
    expect(await wakerAbsence(now, archonHome)).toBeUndefined();
    await writeWakeLastPass(watch, pass(stale, GONE_PID, null));
    expect(await wakerAbsence(now, archonHome)).toBeUndefined();
    await writeFile(watch, '{ not json');
    expect(await wakerAbsence(now, archonHome)).toBeUndefined();
    const empty = await home();
    const previous = process.env.DATABASE_URL;
    process.env.DATABASE_URL = 'postgresql://unused.invalid/archon';
    try {
      expect(await wakerAbsence(now, empty.archonHome)).toBeUndefined();
    } finally {
      if (previous === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = previous;
    }
  });

  test('a carried hostless writer keeps a gone latest pass unknown', async () => {
    gone(GONE_PID);
    const { archonHome, watch } = await home();
    const stale = '2026-12-02T11:00:00.000Z';
    await writeWakeLastPass(watch, {
      ...pass(stale, GONE_PID),
      writers: { 'unknown:434343': { at: stale, pid: 434_343, host: 'unknown' } },
    });
    expect(await wakerAbsence(now, archonHome)).toBeUndefined();
  });
});
