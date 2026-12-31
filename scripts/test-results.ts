import { appendFileSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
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
 * One command can run an owner more than once, and the list keeps what every run recorded.
 */

/** Names the directory a nested runner records in. Blank or unset: the runner is the outermost. */
export const TEST_RESULTS_ENV = 'ARCHON_TEST_RESULTS';

/** One line of an owner's file, which is only ever appended to, so no run erases another's. */
type RunEvent = 'started' | 'finished' | { failures: readonly string[] };

export interface TestResults {
  /** Goes into the environment of a child that is itself a runner, so it records here. */
  env: Record<typeof TEST_RESULTS_ENV, string>;
  /**
   * Begins one run of an owner. Whoever starts the owner's process calls it, before the process
   * and exactly once per run: a second start before a finish means that the earlier run died.
   */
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
  const append = (owner: string, event: RunEvent) =>
    appendFileSync(join(directory, encodeURIComponent(owner)), `${JSON.stringify(event)}\n`);
  return {
    env: { [TEST_RESULTS_ENV]: directory },
    start: owner => append(owner, 'started'),
    addFailures: (owner, failures) => append(owner, { failures }),
    finish: owner => append(owner, 'finished'),
  };
}

/** The lines of every run of one owner, with one more for each run that never finished. */
function ownerFailures(owner: string, events: readonly RunEvent[]): string[] {
  const died = `✖ ${owner}: its test runner ended before it finished, so some of its tests did not run`;
  const lines: string[] = [];
  let running = false;
  for (const event of events) {
    if (typeof event === 'object') {
      lines.push(...event.failures);
      continue;
    }
    if (event === 'started' && running) lines.push(died);
    running = event === 'started';
  }
  return running ? [...lines, died] : lines;
}

function failureLines(directory: string): string[] {
  return readdirSync(directory)
    .sort()
    .flatMap(name => {
      const recorded = readFileSync(join(directory, name), 'utf8').split('\n').filter(Boolean);
      return ownerFailures(
        decodeURIComponent(name),
        recorded.map((line): RunEvent => JSON.parse(line))
      );
    });
}

/**
 * Runs `run` with the record its runners share and returns its exit code. The outermost call
 * makes the directory, prints every recorded failure last, and removes it; its code is 1 when
 * `run` returned 0 and something is listed. A nested call only records.
 *
 * `owner` is the one owner this process runs itself, if any. The outermost call starts it; a
 * nested call does not, because the parent that started this process already did.
 */
export async function withTestResults(
  run: (results: TestResults) => Promise<number>,
  owner?: string
): Promise<number> {
  const shared = process.env[TEST_RESULTS_ENV];
  if (shared) return await run(resultsIn(shared));
  const directory = mkdtempSync(join(tmpdir(), 'archon-test-results-'));
  let code: number;
  let failures: string[];
  try {
    const results = resultsIn(directory);
    if (owner !== undefined) results.start(owner);
    code = await run(results);
  } finally {
    // Also when `run` throws: what failed before that is still worth its line.
    failures = failureLines(directory);
    if (failures.length > 0) console.log(['\n=== Failing tests ===', ...failures].join('\n'));
    await removeTempTree(directory);
  }
  return code === 0 && failures.length > 0 ? 1 : code;
}
