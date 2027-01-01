import { afterEach, beforeEach, expect, type Mock, spyOn, test } from 'bun:test';
import type { StartReceiptInspection } from '@archon/workflows/resource-start-store';
import {
  nextPreparationRetry,
  type PreparationRetry,
} from '@archon/workflows/schemas/preparation-retry';
import { followRetries } from './preparation-retries';

let told: Mock<typeof console.error>;
beforeEach(() => {
  told = spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  told.mockRestore();
});

/** A receipt of one start on a clock that only moves while the command sleeps. */
function waitingStart() {
  let now = Date.parse('2027-01-01T00:00:00.000Z');
  const clock = {
    now: () => new Date(now),
    sleep: async (ms: number) => {
      now += ms;
    },
  };
  const binding = { bindingId: 'b', startId: 's', status: 'pending', error: 'the fetch failed' };
  let retry: PreparationRetry | null = null;
  const fail = (): void => {
    retry = nextPreparationRetry(retry, clock.now()) ?? null;
  };
  fail();
  const receipt = () => ({ id: 'r', damagedBindings: [], bindings: [{ ...binding, retry }] });
  const store = { getStartReceipt: async () => receipt() as unknown as StartReceiptInspection };
  const begin = (): void => {
    binding.status = 'rejected';
  };
  return { clock, store, fail, begin };
}

test('says each failed preparation once and prepares the start again at its time, until it is settled', async () => {
  const { clock, store, fail, begin } = waitingStart();
  const prepared: string[] = [];
  await followRetries(
    store,
    ['r'],
    async () => {
      prepared.push(clock.now().toISOString());
      if (prepared.length === 1) fail();
      else begin();
    },
    clock
  );
  expect(prepared).toEqual(['2027-01-01T00:00:15.000Z', '2027-01-01T00:01:15.000Z']);
  expect(told).toHaveBeenCalledTimes(2);
});

test('stops waiting for a start that something else keeps when it is due', async () => {
  const { clock, store } = waitingStart();
  let tries = 0;
  await followRetries(
    store,
    ['r'],
    async () => {
      tries += 1;
    },
    clock
  );
  expect(tries).toBe(1);
});
