import { appendFileSync, mkdtempSync, readdirSync, readFileSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';

/**
 * The one record of how a test run ended, shared by the runners a run nests
 * (`validate.ts`, `check-changed.ts`, `repo-tests.ts`, `package-tests.ts`).
 *
 * A package's runner is a process of its own, often under Bun's parallel run, which returns one
 * exit code for all of them. So each runner records its failing tests in a directory the outermost
 * command made, and that command prints them as one list at the end of its own output. The list
 * also names an owner whose runner started and never finished: a killed runner reports nothing.
 */

/** Names the directory a nested runner records in. Blank or unset: the runner is the outermost. */
export const TEST_RESULTS_ENV = 'ARCHON_TEST_RESULTS';

const RUNNING = '.running';
const FINISHED = '.finished';

export interface TestResults {
  /** Goes into the environment of a child that is itself a runner, so it records here. */
  env: Record<typeof TEST_RESULTS_ENV, string>;
  /** Marks an owner as running. A parent starts it before its process, so a dead one is seen. */
  start(owner: string): void;
  /** Adds lines from `describeGroupOutcome`, which the list prints as they are. */
  addFailures(owner: string, lines: readonly string[]): void;
  finish(owner: string): void;
}

/** The name a package is recorded under, from its directory. */
export function packageOwner(directory: string): string {
  return `packages/${basename(directory)}`;
}

function resultsIn(directory: string): TestResults {
  const file = (owner: string, state: string) =>
    join(directory, `${encodeURIComponent(owner)}${state}`);
  const append = (owner: string, lines: readonly string[]) =>
    appendFileSync(file(owner, RUNNING), lines.map(line => `${line}\n`).join(''));
  return {
    env: { [TEST_RESULTS_ENV]: directory },
    start: owner => append(owner, []),
    addFailures: append,
    finish: owner => renameSync(file(owner, RUNNING), file(owner, FINISHED)),
  };
}

function failureLines(directory: string): string[] {
  return readdirSync(directory)
    .sort()
    .flatMap(name => {
      const lines = readFileSync(join(directory, name), 'utf8').split('\n').filter(Boolean);
      if (!name.endsWith(RUNNING)) return lines;
      const owner = decodeURIComponent(name.slice(0, -RUNNING.length));
      return [
        ...lines,
        `✖ ${owner}: its test runner ended before it finished, so some of its tests did not run`,
      ];
    });
}

/**
 * Runs `run` with the record its runners share and returns its exit code. The outermost call
 * makes the directory, prints every recorded failure last, and removes it; its code is 1 when
 * `run` returned 0 and something is listed. A nested call only records.
 */
export async function withTestResults(
  run: (results: TestResults) => Promise<number>
): Promise<number> {
  const shared = process.env[TEST_RESULTS_ENV];
  if (shared) return await run(resultsIn(shared));
  const directory = mkdtempSync(join(tmpdir(), 'archon-test-results-'));
  let code: number;
  let failures: string[];
  try {
    code = await run(resultsIn(directory));
  } finally {
    // Also when `run` throws: what failed before that is still worth its line.
    failures = failureLines(directory);
    if (failures.length > 0) console.log(['\n=== Failing tests ===', ...failures].join('\n'));
    await removeTempTree(directory);
  }
  return code === 0 && failures.length > 0 ? 1 : code;
}
