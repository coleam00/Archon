import { afterEach, describe, expect, test } from 'bun:test';
import {
  type HandleRetryClock,
  retryWindowsHandles,
  retryWindowsHandlesSync,
} from './windows-handles';

const platform = Object.getOwnPropertyDescriptor(process, 'platform');
afterEach(() => {
  if (platform) Object.defineProperty(process, 'platform', platform);
});

/** Runs the rest of the test as if on `name`; `afterEach` restores the real platform. */
function onPlatform(name: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value: name, configurable: true });
}

/** A clock whose sleeps advance virtual time at once, so the deadline never depends on the runner. */
function virtualClock(): HandleRetryClock {
  let time = 0;
  return {
    now: () => time,
    sleep: ms => {
      time += ms;
      return Promise.resolve();
    },
    sleepSync: ms => {
      time += ms;
    },
  };
}

function busy(): Error {
  return Object.assign(new Error('busy'), { code: 'EPERM' });
}

/** Each form with an attempt that throws, so one test body drives both. */
const forms = [
  {
    form: 'async',
    run: async (attempt: () => string, clock: HandleRetryClock) =>
      retryWindowsHandles('rename', 'document', async () => attempt(), clock),
  },
  {
    form: 'sync',
    run: async (attempt: () => string, clock: HandleRetryClock) =>
      retryWindowsHandlesSync('rename', 'document', attempt, clock),
  },
] as const;

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected a rejection');
}

describe('retryWindowsHandles', () => {
  for (const { form, run } of forms) {
    test(`${form}: a Windows handle error that clears before the deadline succeeds`, async () => {
      onPlatform('win32');
      let calls = 0;
      const result = await run(() => {
        if (++calls <= 50) throw busy();
        return 'done';
      }, virtualClock());
      expect(result).toEqual({ value: 'done', retries: 50 });
    });

    test(`${form}: a Windows handle never released fails with the original error, bounded`, async () => {
      onPlatform('win32');
      const error = busy();
      const clock = virtualClock();
      let calls = 0;
      const failure = await rejection(
        run(() => {
          calls++;
          throw error;
        }, clock)
      );
      expect(failure).toBe(error);
      expect(calls).toBe(201);
      expect(clock.now()).toBe(2000);
    });

    test(`${form}: off Windows a handle code is rethrown at once`, async () => {
      onPlatform('linux');
      const error = busy();
      let calls = 0;
      const failure = await rejection(
        run(() => {
          calls++;
          throw error;
        }, virtualClock())
      );
      expect(failure).toBe(error);
      expect(calls).toBe(1);
    });
  }
});
