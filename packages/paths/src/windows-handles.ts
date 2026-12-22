/**
 * Windows reports a name it cannot touch yet as EPERM, EBUSY or EACCES: another
 * process holds a handle that denies delete sharing, or the file was unlinked
 * while open and stays delete-pending until the last handle closes. An operation
 * on a file other processes or callers share retries those codes for up to
 * `deadlineMs` of elapsed time, then rethrows the original error. The bound is
 * time, not attempts, because a loaded runner makes each attempt slower. The
 * retry never changes what the operation decides. Off Windows the codes mean what
 * they say, so the first error is rethrown at once.
 */
import { createLogger } from './logger';

const log = createLogger('windows-handles');

const handleCodes = ['EPERM', 'EBUSY', 'EACCES'];
/** How long a Windows handle error is retried before the original error is rethrown. */
const deadlineMs = 2000;
const sleepMs = 10;

export interface HandleRetryClock {
  now(): number;
  sleep(ms: number): Promise<void>;
  sleepSync(ms: number): void;
}

const systemClock: HandleRetryClock = {
  now: () => Date.now(),
  sleep: ms => Bun.sleep(ms),
  sleepSync: ms => Bun.sleepSync(ms),
};

export interface HandleRetryResult<T> {
  value: T;
  /** How many handle errors were retried before the operation succeeded. */
  retries: number;
}

export async function retryWindowsHandles<T>(
  operation: string,
  path: string,
  attempt: () => Promise<T>,
  clock: HandleRetryClock = systemClock
): Promise<HandleRetryResult<T>> {
  const retry = new HandleRetry(operation, path, clock);
  for (;;) {
    try {
      return retry.succeeded(await attempt());
    } catch (error) {
      retry.failed(error);
      await clock.sleep(sleepMs);
    }
  }
}

/** The synchronous {@link retryWindowsHandles}; it blocks the thread while it waits. */
export function retryWindowsHandlesSync<T>(
  operation: string,
  path: string,
  attempt: () => T,
  clock: HandleRetryClock = systemClock
): HandleRetryResult<T> {
  const retry = new HandleRetry(operation, path, clock);
  for (;;) {
    try {
      return retry.succeeded(attempt());
    } catch (error) {
      retry.failed(error);
      clock.sleepSync(sleepMs);
    }
  }
}

/** One call's retry decisions, shared by both forms so only how they sleep differs. */
class HandleRetry {
  private readonly codes: string[] = [];
  private readonly startedAt: number;

  constructor(
    private readonly operation: string,
    private readonly path: string,
    private readonly clock: HandleRetryClock
  ) {
    this.startedAt = clock.now();
  }

  succeeded<T>(value: T): HandleRetryResult<T> {
    const { operation, path, codes } = this;
    if (codes.length > 0) log.debug({ operation, path, codes }, 'fs.windows_handle_retry');
    return { value, retries: codes.length };
  }

  /** Throws `error` unless it is a Windows handle error still inside the deadline. */
  failed(error: unknown): void {
    const code = handleCodes.find(candidate => hasCode(error, candidate));
    if (process.platform !== 'win32' || !code) throw error;
    const elapsedMs = this.clock.now() - this.startedAt;
    if (elapsedMs >= deadlineMs) {
      const { operation, path, codes } = this;
      log.warn(
        {
          operation,
          path,
          attempts: codes.length + 1,
          codes: [...new Set([...codes, code])],
          elapsedMs,
        },
        'fs.windows_handle_retry_exhausted'
      );
      throw error;
    }
    this.codes.push(code);
  }
}

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code;
}
