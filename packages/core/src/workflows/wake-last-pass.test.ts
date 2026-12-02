import { afterEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import {
  readWakeLastPass,
  recordWakePass,
  wakerAbsence,
  writeWakeLastPass,
} from './wake-last-pass';

const track = trackTempRoots();

describe('reading the wake last-pass record', () => {
  test('no record is none, a valid one reads, and one that fails the schema is unreadable', async () => {
    const directory = track(await mkdtemp(join(tmpdir(), 'archon-wake-last-pass-')));
    const path = join(directory, 'last-pass.json');
    expect(await readWakeLastPass(path)).toEqual({ kind: 'none' });

    const pass = { at: '2026-11-24T12:00:00.000Z', pid: 7, ok: true, parts: {} };
    await writeWakeLastPass(path, pass);
    expect(await readWakeLastPass(path)).toEqual({ kind: 'read', pass });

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
    const path = join(directory, 'schedules', 'waker.last-pass.json');
    await recordWakePass(false, ['a continuation failed'], path);
    // Read raw: the reader drops keys it does not know, so it cannot show a new field.
    const written = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
    expect(Object.keys(written).sort()).toEqual(['at', 'ok', 'parts', 'pid']);
    expect(written).toEqual({
      at: expect.any(String),
      pid: process.pid,
      ok: false,
      parts: { wake: { at: written.at, ok: false, errors: ['a continuation failed'] } },
    });
  });
});

describe('whether no waker passes', () => {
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
  const scanned = (at: string, pid = GONE_PID) => ({
    at,
    pid,
    ok: true,
    parts: { wake: { at, ok: true, errors: [] } },
  });
  const records = async () => {
    const directory = track(await mkdtemp(join(tmpdir(), 'archon-wake-last-pass-')));
    return [join(directory, 'job.json'), join(directory, 'waker.json')] as const;
  };

  test('no record is absent, and a scan by a gone process counts for exactly 15 minutes', async () => {
    gone(GONE_PID);
    const [job, waker] = await records();
    expect(await wakerAbsence(now, [job, waker])).toEqual({ lastPass: null });
    // Exactly at the window it still counts; a millisecond older, and at 16 minutes, it does not.
    await writeWakeLastPass(waker, scanned('2026-12-02T11:45:00.000Z'));
    expect(await wakerAbsence(now, [job, waker])).toBeUndefined();
    await writeWakeLastPass(waker, scanned('2026-12-02T11:44:59.999Z'));
    expect(await wakerAbsence(now, [job, waker])).toEqual({
      lastPass: '2026-12-02T11:44:59.999Z',
    });
    await writeWakeLastPass(waker, scanned('2026-12-02T11:44:00.000Z'));
    expect(await wakerAbsence(now, [job, waker])).toEqual({
      lastPass: '2026-12-02T11:44:00.000Z',
    });
  });

  test('a one-shot that exited four minutes ago keeps it fresh, over a stale job record', async () => {
    gone(GONE_PID, process.pid);
    const [job, waker] = await records();
    await writeWakeLastPass(job, scanned('2026-12-02T10:00:00.000Z'));
    expect(await wakerAbsence(now, [job, waker])).toEqual({
      lastPass: '2026-12-02T10:00:00.000Z',
    });
    // The writer is this process, read as gone: only the pass's age can keep it fresh.
    await recordWakePass(true, [], waker);
    expect(await wakerAbsence(new Date(Date.now() + 4 * 60_000), [job, waker])).toBeUndefined();
  });

  test('a recent record with no continuation scan is no waker', async () => {
    gone(GONE_PID);
    const [job, waker] = await records();
    await writeWakeLastPass(job, {
      at: '2026-12-02T11:59:00.000Z',
      pid: GONE_PID,
      ok: false,
      parts: { observe: { at: '2026-12-02T11:59:00.000Z', ok: false, errors: ['bad sources'] } },
    });
    expect(await wakerAbsence(now, [job, waker])).toEqual({ lastPass: null });
  });

  test('a live recorder, an unreadable record and a shared database may still pass', async () => {
    gone(GONE_PID);
    const [job, waker] = await records();
    await writeWakeLastPass(job, scanned('2026-12-02T10:00:00.000Z', process.pid));
    expect(await wakerAbsence(now, [job, waker])).toBeUndefined();
    await writeFile(job, '{ not json');
    expect(await wakerAbsence(now, [job, waker])).toBeUndefined();
    // With no record at all: absent on this home's database, unknown on a shared one.
    const empty = await records();
    expect(await wakerAbsence(now, empty)).toEqual({ lastPass: null });
    const previous = process.env.DATABASE_URL;
    process.env.DATABASE_URL = 'postgresql://unused.invalid/archon';
    try {
      expect(await wakerAbsence(now, empty)).toBeUndefined();
    } finally {
      if (previous === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = previous;
    }
  });
});
