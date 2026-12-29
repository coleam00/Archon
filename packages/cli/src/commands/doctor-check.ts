import { createLogger } from '@archon/paths';
import type { MergedConfig } from '@archon/core';

export type CheckResult =
  | { label: string; status: 'pass'; message: string }
  | {
      label: string;
      /**
       * `warn` is a defect the operator should see that is not a failure: the
       * install works, but something about it is wrong or worth knowing. It does
       * not count toward the exit code.
       */
      status: 'warn' | 'fail' | 'skip';
      message: string;
      /**
       * Each a command or instruction the check itself knows for what it found; empty when it
       * knows none. Never cut out of another text: a message that says a fix is built from it.
       */
      fixes: readonly string[];
    };

/** What a result that is not a pass says: what is wrong, and each fix as a value. */
export type Problem = Pick<Exclude<CheckResult, { status: 'pass' }>, 'message' | 'fixes'>;

/**
 * What a result says about a caught error: its message, put into words by `describe`, and the
 * repairs the error holds as `fixes` (see `errorWithFixes`). The one place that reads a caught
 * error for a result, so no check can print an error's advice and drop its fixes.
 */
export function problemOf(
  error: unknown,
  describe: (message: string) => string = message => message
): Problem {
  const message = describe(error instanceof Error ? error.message : String(error));
  if (!(error instanceof Error && 'fixes' in error && Array.isArray(error.fixes)))
    return { message, fixes: [] };
  return { message, fixes: error.fixes.filter(fix => typeof fix === 'string') };
}

/** Builds the results of the check that prints as `label`. */
export function resultsOf(label: string) {
  const problem =
    (status: 'warn' | 'fail' | 'skip') =>
    (message: string, fixes: readonly string[]): CheckResult => ({ label, status, message, fixes });
  return {
    pass: (message: string): CheckResult => ({ label, status: 'pass', message }),
    warn: problem('warn'),
    fail: problem('fail'),
    skip: problem('skip'),
  };
}

let cachedLog: ReturnType<typeof createLogger> | undefined;
export function doctorLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('cli.doctor');
  return cachedLog;
}

export async function loadMergedConfig(cwd: string): Promise<MergedConfig> {
  // Lazy import so doctor doesn't pull the full @archon/core graph for an
  // unrelated check.
  const { loadConfig } = await import('@archon/core');
  return loadConfig(cwd);
}
