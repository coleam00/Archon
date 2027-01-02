import { describe, expect, test } from 'bun:test';
import type { LastStart } from '../triggers/native-schedule';
import { lastRunOf, type JobResult, type LastRun } from './schedule-command';

const AT = '2026-12-11T03:00:00.000Z';
const ok: JobResult = { recorded: true, ok: true, at: AT, text: 'did its work' };
const failed: JobResult = { recorded: true, ok: false, at: AT, text: 'the disk is full' };
const none: JobResult = { recorded: false, reason: 'no record' };
const exited = (code: number | null): LastStart => ({ state: 'exited', code });
const refused: LastStart = { state: 'refused', reason: 'code signing' };

describe('how the last run of a job that ends is judged', () => {
  const healthy = { executable: '/bin/archon', executableMissing: false, registered: true };
  const cases: [string, LastStart | undefined, JobResult, LastRun['outcome'], string?][] = [
    ['its own success', exited(0), ok, 'succeeded'],
    ['its own success, when the scheduler forgot the start', undefined, ok, 'succeeded'],
    ['its own failure, though it exited 0', exited(0), failed, 'failed', 'the disk is full'],
    ['its own reason for a failed exit', exited(1), failed, 'failed', 'the disk is full'],
    ['a failed exit after an earlier success', exited(1), ok, 'failed', 'exit code 1'],
    ['a failed exit with no record', exited(1), none, 'failed', 'exit code 1'],
    ['a killed job after an earlier success', exited(null), ok, 'failed'],
    ['a start that never ran the job', refused, ok, 'failed', 'code signing'],
    // The record is of an earlier run: this one never ran.
    ['a start that never ran, over an earlier failure', refused, failed, 'failed', 'code signing'],
    // Task Scheduler alone gives the time of a start, which says if the result is of that one.
    [
      'an unrecorded start after an earlier success',
      { state: 'unrecorded', reason: 'not recorded', at: '2026-12-12T03:00:00.000Z' },
      ok,
      'unknown',
      'not recorded',
    ],
    [
      'an unrecorded start that the job recorded itself',
      { state: 'unrecorded', reason: 'not recorded', at: '2026-12-11T02:59:59.000Z' },
      ok,
      'succeeded',
    ],
    ['a start nobody can date', { state: 'unrecorded', reason: 'no access' }, ok, 'unknown'],
    ['a job that runs now', { state: 'running' }, failed, 'running'],
    ['exit 0 and no record', exited(0), none, 'unknown', 'no record'],
    ['nothing known at all', undefined, none, 'unknown', 'no record'],
  ];
  for (const [name, lastStart, result, outcome, reason] of cases)
    test(name, () => {
      const status = { ...healthy, ...(lastStart ? { lastStart } : {}) };
      expect(lastRunOf(status, result)).toMatchObject({
        outcome,
        ...(reason === undefined ? {} : { reason: expect.stringContaining(reason) }),
      });
    });

  test('a job that cannot run is failed, and one the scheduler does not hold is unknown, however good its record is', () => {
    const last = { lastStart: exited(0) };
    expect(lastRunOf({ ...healthy, ...last, executableMissing: true }, ok).outcome).toBe('failed');
    expect(lastRunOf({ ...healthy, ...last, registered: false }, ok).outcome).toBe('unknown');
  });
});
