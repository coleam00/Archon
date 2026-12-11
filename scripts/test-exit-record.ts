import { appendFileSync, existsSync, readFileSync } from 'node:fs';

/**
 * How one `bun test` process ended, recorded from inside it by the test preload and read by
 * the package runner (`package-tests.ts`) once the process has exited.
 *
 * Exit code 1 alone does not say whether a test failed, code called `process.exit(1)`, or
 * another process ended the test process (on Windows, `TerminateProcess(handle, 1)`, which is
 * what `process.kill` and `terminateWindowsTree` do). Bun reports the first itself; the other
 * two leave a log with passing tests and no summary (#7539). The record tells them apart.
 *
 * The end of a run is marked from a preload `afterAll`, not `process.on('exit')`: Bun does
 * not emit `exit` when `bun test` ends on its own, only when code calls `process.exit`.
 */
export const TEST_EXIT_RECORD_ENV = 'ARCHON_TEST_EXIT_RECORD';

type TestExitEntry =
  | { kind: 'started' }
  /** `code` is the argument as passed, so `process.exit()` records `undefined`. */
  | { kind: 'exit-called'; code: string; stack: string }
  | { kind: 'finished' };

/**
 * Opens the record named by `TEST_EXIT_RECORD_ENV`, or returns undefined when the variable is
 * unset or empty. Each entry is appended synchronously, so an outside kill cannot lose one
 * already written.
 */
export function openTestExitRecord(
  env: NodeJS.ProcessEnv
): ((entry: TestExitEntry) => void) | undefined {
  const path = env[TEST_EXIT_RECORD_ENV];
  if (!path) return undefined;
  return entry => {
    appendFileSync(path, `${JSON.stringify(entry)}\n`);
  };
}

function parseEntry(line: string): TestExitEntry {
  const entry: unknown = JSON.parse(line);
  if (typeof entry === 'object' && entry !== null && 'kind' in entry) {
    if (entry.kind === 'started' || entry.kind === 'finished') return { kind: entry.kind };
    if (
      entry.kind === 'exit-called' &&
      'code' in entry &&
      typeof entry.code === 'string' &&
      'stack' in entry &&
      typeof entry.stack === 'string'
    ) {
      return { kind: 'exit-called', code: entry.code, stack: entry.stack };
    }
  }
  throw new Error(`Unreadable test exit record entry: ${line}`);
}

/**
 * One sentence on how a failed test process ended, or undefined when Bun has reported the
 * failure itself (the run reached its end) or the process never loaded the preload.
 */
export function describeTestProcessEnd(
  path: string,
  exitCode: number,
  signalCode: string | null
): string | undefined {
  if (!existsSync(path)) return undefined;
  const entries = readFileSync(path, 'utf8').split('\n').filter(Boolean).map(parseEntry);
  const exitCall = entries.find(entry => entry.kind === 'exit-called');
  if (exitCall !== undefined)
    return `process.exit(${exitCall.code}) was called:\n${exitCall.stack}`;
  if (entries.length === 0 || entries.some(entry => entry.kind === 'finished')) return undefined;
  return `the test process ended without reaching the end of its run (exit code ${String(exitCode)}, signal ${signalCode ?? 'none'}): another process ended it (on Windows, TerminateProcess) or the runtime aborted, so Bun printed no result for the test that was running`;
}
