import { afterEach, beforeEach, expect, jest, test } from 'bun:test';
import { beginRunExecution, OWNER_SEEN_INTERVAL_MS } from './run-execution';

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

const settle = async (): Promise<void> => {
  for (let tick = 0; tick < 10; tick++) await Promise.resolve();
};

test('says the process is there at once and every interval, one write at a time, until it leaves', async () => {
  const writes: ReturnType<typeof Promise.withResolvers<void>>[] = [];
  const recordOwnerSeen = (id: string): Promise<void> => {
    expect(id).toBe('run-1');
    const write = Promise.withResolvers<void>();
    writes.push(write);
    return write.promise;
  };
  const leave = beginRunExecution({ recordOwnerSeen }, 'run-1');
  expect(writes).toHaveLength(1);
  // The first write still hangs, so the next interval starts none beside it.
  jest.advanceTimersByTime(OWNER_SEEN_INTERVAL_MS);
  expect(writes).toHaveLength(1);
  writes[0]?.resolve();
  await settle();
  jest.advanceTimersByTime(OWNER_SEEN_INTERVAL_MS);
  expect(writes).toHaveLength(2);

  let left = false;
  const leaving = leave().then(() => {
    left = true;
  });
  await settle();
  expect(left).toBe(false);
  writes[1]?.resolve();
  await leaving;
  jest.advanceTimersByTime(3 * OWNER_SEEN_INTERVAL_MS);
  expect(writes).toHaveLength(2);
});

test('a store that fails neither fails the run nor ends the writes', async () => {
  let calls = 0;
  const leave = beginRunExecution(
    {
      recordOwnerSeen: async () => {
        calls += 1;
        throw new Error('database is gone');
      },
    },
    'run-1'
  );
  await settle();
  jest.advanceTimersByTime(OWNER_SEEN_INTERVAL_MS);
  await settle();
  expect(calls).toBe(2);
  await leave();
});
