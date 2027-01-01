import { describe, expect, test } from 'bun:test';
import { nextOverdueAt, type StoredItemWait } from './item-wait';

describe('the next moment a set of waits goes overdue', () => {
  const now = new Date('2026-12-17T12:00:00.000Z');
  const wait = (runId: string, position: number, deadlineAt: string): StoredItemWait => ({
    id: `${runId}-${position}`,
    itemId: 'item-1',
    runId,
    workflowName: 'merge',
    position,
    event: 'check.completed',
    about: 'abc123',
    subject: null,
    sinceCommit: null,
    cannotEndReason: null,
    openedAt: '2026-12-17T11:00:00.000Z',
    deadlineAt,
    closed: null,
  });

  test("is the earliest future set deadline, each set's own earliest wait", () => {
    expect(
      nextOverdueAt(
        [
          wait('run-a', 0, '2026-12-17T12:30:00.000Z'),
          wait('run-a', 1, '2026-12-17T12:10:00.000Z'),
          wait('run-b', 0, '2026-12-17T12:20:00.000Z'),
        ],
        now
      )
    ).toBe(Date.parse('2026-12-17T12:10:00.000Z'));
  });

  test('skips a set already overdue, even when its other waits are later', () => {
    expect(
      nextOverdueAt(
        [
          wait('run-a', 0, '2026-12-17T11:59:00.000Z'),
          wait('run-a', 1, '2026-12-17T12:05:00.000Z'),
          wait('run-b', 0, '2026-12-17T12:20:00.000Z'),
        ],
        now
      )
    ).toBe(Date.parse('2026-12-17T12:20:00.000Z'));
  });

  test('is none when no wait is open', () => {
    expect(nextOverdueAt([], now)).toBeUndefined();
  });
});
