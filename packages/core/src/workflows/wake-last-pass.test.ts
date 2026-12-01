import { afterEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import {
  readWakeLastPass,
  recordWakePass,
  WAKER_STALE_AFTER_MS,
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
  test('records its wake part beside what the job watcher recorded, and makes the directory', async () => {
    const directory = track(await mkdtemp(join(tmpdir(), 'archon-wake-last-pass-')));
    const path = join(directory, 'schedules', 'last-pass.json');
    await recordWakePass(true, [], path);
    const first = await readWakeLastPass(path);
    expect(first.kind === 'read' && first.pass).toMatchObject({
      pid: process.pid,
      ok: true,
      parts: { wake: { ok: true, errors: [] } },
    });

    const watched = {
      at: '2026-11-24T12:00:00.000Z',
      pid: 7,
      ok: true,
      parts: { observe: { at: '2026-11-24T12:00:00.000Z', ok: true, errors: [] } },
      lastFailure: { at: '2026-11-24T11:00:00.000Z', errors: ['earlier'] },
      sources: '/sources.json',
    };
    await writeWakeLastPass(path, watched);
    await recordWakePass(false, ['a continuation failed'], path);
    const merged = await readWakeLastPass(path);
    expect(merged.kind === 'read' && merged.pass).toMatchObject({
      pid: process.pid,
      ok: false,
      parts: {
        observe: watched.parts.observe,
        wake: { ok: false, errors: ['a continuation failed'] },
      },
      lastFailure: watched.lastFailure,
      sources: '/sources.json',
    });
  });
});

describe('whether no waker passes', () => {
  const GONE_PID = 424_242;
  const kill = process.kill.bind(process);
  afterEach(() => mock.restore());
  const goneOnly = (): void => {
    spyOn(process, 'kill').mockImplementation(((pid: number, signal?: number) => {
      if (pid !== GONE_PID) return kill(pid, signal);
      throw Object.assign(new Error('no such process'), { code: 'ESRCH' });
    }) as typeof process.kill);
  };
  const now = new Date('2026-12-02T12:00:00.000Z');
  const ago = (ms: number): string => new Date(now.getTime() - ms).toISOString();

  test('no record is absent, and so is a stale pass of a process that is gone', async () => {
    goneOnly();
    const directory = track(await mkdtemp(join(tmpdir(), 'archon-wake-last-pass-')));
    const path = join(directory, 'last-pass.json');
    expect(await wakerAbsence(now, path)).toEqual({ lastPass: null });
    const at = ago(WAKER_STALE_AFTER_MS);
    await writeWakeLastPass(path, { at, pid: GONE_PID, ok: true, parts: {} });
    expect(await wakerAbsence(now, path)).toEqual({ lastPass: at });
  });

  test('a recent pass, a live recorder and an unreadable record may still pass', async () => {
    goneOnly();
    const directory = track(await mkdtemp(join(tmpdir(), 'archon-wake-last-pass-')));
    const path = join(directory, 'last-pass.json');
    await writeWakeLastPass(path, {
      at: ago(WAKER_STALE_AFTER_MS - 1000),
      pid: GONE_PID,
      ok: true,
      parts: {},
    });
    expect(await wakerAbsence(now, path)).toBeUndefined();
    await writeWakeLastPass(path, { at: ago(3_600_000), pid: process.pid, ok: true, parts: {} });
    expect(await wakerAbsence(now, path)).toBeUndefined();
    await writeFile(path, '{ not json');
    expect(await wakerAbsence(now, path)).toBeUndefined();
  });
});
