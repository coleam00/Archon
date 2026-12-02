import { afterEach, describe, expect, mock, setSystemTime, spyOn, test } from 'bun:test';
import { hostname } from 'node:os';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import {
  readWakeLastPass,
  recordWakePass,
  wakerAbsence,
  wakerRecords,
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

describe('whether no waker passes', () => {
  const GONE_PID = 424_242;
  const kill = process.kill.bind(process);
  afterEach(() => {
    mock.restore();
    setSystemTime();
  });
  const gone = (...pids: number[]): void => {
    spyOn(process, 'kill').mockImplementation(((pid: number, signal?: number) => {
      if (!pids.includes(pid)) return kill(pid, signal);
      throw Object.assign(new Error('no such process'), { code: 'ESRCH' });
    }) as typeof process.kill);
  };
  const now = new Date('2026-12-02T12:00:00.000Z');
  const scanned = (at: string, ok = true, pid = GONE_PID, host: string | null = hostname()) => ({
    at,
    pid,
    ...(host === null ? {} : { host }),
    ok,
    parts: { wake: { at, ok, errors: [] } },
  });
  // Literal windows, so a change to either cadence fails here.
  const records = async () => {
    const directory = track(await mkdtemp(join(tmpdir(), 'archon-wake-last-pass-')));
    return {
      recurring: { path: join(directory, 'watch.json'), staleAfterMs: 15_000 },
      once: { path: join(directory, 'once.json'), staleAfterMs: 15 * 60_000 },
    };
  };

  test('a recurring waker counts for three 5-second passes, a one-shot for 15 minutes', async () => {
    const home = track(await mkdtemp(join(tmpdir(), 'archon-wake-last-pass-')));
    expect(wakerRecords(home).map(record => record.staleAfterMs)).toEqual([
      15_000,
      15_000,
      15 * 60_000,
    ]);
    gone(GONE_PID);
    const { recurring, once } = await records();
    expect(await wakerAbsence(now, [recurring, once])).toEqual({ lastPass: null });
    // Exactly at its window a scan still counts; a millisecond older, it does not.
    await writeWakeLastPass(recurring.path, scanned('2026-12-02T11:59:45.000Z'));
    expect(await wakerAbsence(now, [recurring])).toBeUndefined();
    await writeWakeLastPass(recurring.path, scanned('2026-12-02T11:59:44.999Z'));
    expect(await wakerAbsence(now, [recurring])).toEqual({
      lastPass: '2026-12-02T11:59:44.999Z',
    });
    await writeWakeLastPass(once.path, scanned('2026-12-02T11:45:00.000Z'));
    expect(await wakerAbsence(now, [once])).toBeUndefined();
    await writeWakeLastPass(once.path, scanned('2026-12-02T11:44:59.999Z'));
    // Both expired: the later of the two scans is the last pass.
    expect(await wakerAbsence(now, [recurring, once])).toEqual({
      lastPass: '2026-12-02T11:59:44.999Z',
    });
  });

  test('a one-shot that exited four minutes ago keeps it fresh, after expired records', async () => {
    gone(GONE_PID, process.pid);
    const { recurring, once } = await records();
    await writeWakeLastPass(recurring.path, scanned('2026-12-02T10:00:00.000Z'));
    await writeWakeLastPass(once.path, scanned('2026-12-02T10:00:00.000Z'));
    expect(await wakerAbsence(now, [recurring, once])).toEqual({
      lastPass: '2026-12-02T10:00:00.000Z',
    });
    // The pass is written at `now` by this process, read as gone: only its age keeps it fresh.
    setSystemTime(now);
    await recordWakePass('once', true, [], once.path);
    const later = new Date('2026-12-02T12:04:00.000Z');
    expect(await wakerAbsence(later, [recurring, once])).toBeUndefined();
  });

  test('a failed scan and a record with no scan are no coverage', async () => {
    gone(GONE_PID);
    const { recurring, once } = await records();
    await writeWakeLastPass(once.path, scanned('2026-12-02T11:59:00.000Z', false));
    await writeWakeLastPass(recurring.path, {
      at: '2026-12-02T11:59:00.000Z',
      pid: GONE_PID,
      host: hostname(),
      ok: false,
      parts: { observe: { at: '2026-12-02T11:59:00.000Z', ok: false, errors: ['bad sources'] } },
    });
    expect(await wakerAbsence(now, [recurring, once])).toEqual({ lastPass: null });
  });

  test('a live recorder, another or unrecorded host, an unreadable record and a shared database may still pass', async () => {
    gone(GONE_PID);
    const { recurring, once } = await records();
    const stale = '2026-12-02T10:00:00.000Z';
    await writeWakeLastPass(recurring.path, scanned(stale, true, process.pid));
    expect(await wakerAbsence(now, [recurring])).toBeUndefined();
    await writeWakeLastPass(recurring.path, scanned(stale, true, GONE_PID, 'another-host'));
    expect(await wakerAbsence(now, [recurring])).toBeUndefined();
    await writeWakeLastPass(recurring.path, scanned(stale, true, GONE_PID, null));
    expect(await wakerAbsence(now, [recurring])).toBeUndefined();
    await writeFile(recurring.path, '{ not json');
    expect(await wakerAbsence(now, [recurring])).toBeUndefined();
    // With no record at all: absent on this home's database, unknown on a shared one.
    expect(await wakerAbsence(now, [once])).toEqual({ lastPass: null });
    const previous = process.env.DATABASE_URL;
    process.env.DATABASE_URL = 'postgresql://unused.invalid/archon';
    try {
      expect(await wakerAbsence(now, [once])).toBeUndefined();
    } finally {
      if (previous === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = previous;
    }
  });
});
