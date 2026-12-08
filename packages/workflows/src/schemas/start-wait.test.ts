import { describe, expect, test } from 'bun:test';
import { readStartWait, START_WAIT_METADATA_KEY } from './start-wait';

describe('readStartWait', () => {
  const since = '2026-12-07T10:00:00.000Z';
  const pending = (startWait: unknown) => ({
    status: 'pending',
    metadata: { [START_WAIT_METADATA_KEY]: startWait },
  });

  test('reads what a pending start waits for, and a field a newer writer added does not hide it', () => {
    expect(readStartWait(pending({ kind: 'checkout', heldBy: 'run-1', since, extra: 1 }))).toEqual({
      kind: 'checkout',
      heldBy: 'run-1',
      since,
    });
  });

  test('a run that is no longer pending, and a kind this build does not know, wait for nothing', () => {
    expect(
      readStartWait({ ...pending({ kind: 'resource', since }), status: 'cancelled' })
    ).toBeUndefined();
    expect(readStartWait(pending({ kind: 'future_kind', since }))).toBeUndefined();
  });
});
