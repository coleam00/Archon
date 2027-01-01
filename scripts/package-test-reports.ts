import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import { SaxesParser } from 'saxes';
import { namesConsoleReporter, parseTestArguments } from './package-test-requests';

const countFields = ['tests', 'assertions', 'failures', 'skipped', 'errors', 'time'] as const;
type Counts = Record<(typeof countFields)[number], number>;
export interface TestReport {
  counts: Counts;
  suites: string;
}

/** A test Bun's report lists as failed. */
export interface ReportedFailure {
  /** The test file, as Bun names it. */
  file: string;
  /** The describe blocks and the test name, outermost first, joined with ` > `. */
  name: string;
  /** The first line of Bun's failure message. */
  message: string;
}

/**
 * How one reported group run ended, read from Bun's JUnit report rather than its console: on
 * Windows the end of `bun test`'s console output, the `(fail)` lines and summary included,
 * can be missing from the CI log even when the run passes (#7539).
 */
export type GroupOutcome =
  | { kind: 'passed' }
  | { kind: 'named'; failures: readonly ReportedFailure[] }
  /** Bun exited non-zero, but its report names no failing test. */
  | { kind: 'unnamed'; exitCode: number }
  /** Bun did not write a report, or wrote one the runner cannot read. */
  | { kind: 'no-report'; exitCode: number; unreadable?: string }
  /** The request named a console reporter, so the failed run had no report to read. */
  | { kind: 'unreported'; exitCode: number };

function parseReport(xml: string): TestReport & { failures: ReportedFailure[] } {
  let attrs: Record<string, string> | undefined;
  const failures: ReportedFailure[] = [];
  // Bun nests a describe block as a <testsuite> inside its file's <testsuite>. Its `classname`
  // lists those blocks innermost first, so the name is built from the nesting instead.
  const suites: string[] = [];
  let testcase: Omit<ReportedFailure, 'message'> | undefined;
  const parser = new SaxesParser();
  parser.on('opentag', tag => {
    attrs ??= tag.attributes;
    if (tag.name === 'testsuite') suites.push(String(tag.attributes.name ?? ''));
    if (tag.name === 'testcase') {
      testcase = {
        file: String(tag.attributes.file ?? ''),
        name: [...suites.slice(1), String(tag.attributes.name ?? '')].join(' > '),
      };
    }
    if (tag.name === 'failure' && testcase !== undefined) {
      failures.push({ ...testcase, message: String(tag.attributes.message ?? '').split('\n')[0] });
    }
  });
  parser.on('closetag', tag => {
    if (tag.name === 'testsuite') suites.pop();
    if (tag.name === 'testcase') testcase = undefined;
  });
  parser.write(xml).close();
  // Bun owns this XML envelope. Keep suite bodies intact, including escaped failure text.
  const envelope =
    /^\s*(?:<\?xml[^?]*\?>\s*)?<testsuites\b([^>]*)>([\s\S]*)<\/testsuites>\s*$/.exec(xml);
  if (envelope === null) throw new Error('Bun wrote an unsupported JUnit report');
  const counts: Counts = { tests: 0, assertions: 0, failures: 0, skipped: 0, errors: 0, time: 0 };
  for (const field of countFields) {
    counts[field] = Number(attrs?.[field] ?? 0);
    if (
      !Number.isFinite(counts[field]) ||
      counts[field] < 0 ||
      (field !== 'time' && !Number.isInteger(counts[field]))
    ) {
      throw new Error(`Invalid JUnit ${field} count`);
    }
  }
  return {
    counts,
    suites: envelope[2],
    failures,
  };
}

function escapeAttribute(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll("'", '&apos;');
}

export function runnerErrorReport(message: string, name: string): TestReport {
  return {
    counts: { tests: 1, assertions: 0, failures: 0, skipped: 0, errors: 1, time: 0 },
    suites: `<testsuite name="runner" tests="1" errors="1"><testcase name="${escapeAttribute(name)}"><error message="${escapeAttribute(message)}" /></testcase></testsuite>`,
  };
}

export function writeCombinedReport(destination: string, reports: TestReport[]): void {
  const totals = countFields.map(
    field => `${field}="${reports.reduce((sum, report) => sum + report.counts[field], 0)}"`
  );
  writeFileSync(
    destination,
    `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites name="bun test" ${totals.join(' ')}>\n${reports.map(report => report.suites).join('\n')}\n</testsuites>\n`
  );
}

type ReportedRun = { code: number; report: TestReport; outcome: GroupOutcome };

/** The result of a run whose report Bun did not write, or wrote unreadably. */
function unreadReportRun(error: unknown, code: number, groupName: string): ReportedRun {
  const missing = error instanceof Error && 'code' in error && error.code === 'ENOENT';
  if (code === 0 && missing) {
    // Bun emits no report for successful zero-file runs; it exposes no separate result flag.
    console.error(
      'Bun exited 0 without a JUnit report; retaining its exit code and reporting no results.'
    );
    return {
      code,
      report: {
        counts: { tests: 0, assertions: 0, failures: 0, skipped: 0, errors: 0, time: 0 },
        suites: '',
      },
      outcome: { kind: 'passed' },
    };
  }
  const unreadable = missing ? undefined : error instanceof Error ? error.message : String(error);
  const message = `Unable to read Bun JUnit report: ${unreadable ?? 'Bun wrote none'}. Bun exited ${code} (see child output for diagnostics)`;
  return {
    code: code || 1,
    report: runnerErrorReport(message, groupName),
    outcome: { kind: 'no-report', exitCode: code, unreadable },
  };
}

/** The result of a run, read from the report at `reportPath` and Bun's exit code. */
function readReportedRun(reportPath: string, code: number, groupName: string): ReportedRun {
  let parsed: ReturnType<typeof parseReport>;
  try {
    parsed = parseReport(readFileSync(reportPath, 'utf8'));
  } catch (error) {
    return unreadReportRun(error, code, groupName);
  }
  const { failures, ...report } = parsed;
  if (code === 0) return { code, report, outcome: { kind: 'passed' } };
  // Bun can omit load failures even when another test fails. Retain the process outcome.
  const failure = runnerErrorReport(
    `Bun exited ${code} (see child output for diagnostics)`,
    groupName
  );
  for (const field of countFields) report.counts[field] += failure.counts[field];
  report.suites += `\n${failure.suites}\n`;
  return {
    code,
    report,
    outcome:
      failures.length > 0 ? { kind: 'named', failures } : { kind: 'unnamed', exitCode: code },
  };
}

/**
 * Runs one group with Bun's JUnit reporter writing to a private file, and reads back its
 * counts, its suites for a combined report, and how it ended.
 */
export async function runReportedGroup(
  args: string[],
  run: (args: string[]) => Promise<number>
): Promise<ReportedRun> {
  const groupName =
    parseTestArguments(args)
      .positionals.map(token => token.value)
      .join(' ') || 'Test process';
  const root = mkdtempSync(join(tmpdir(), 'archon-test-report-'));
  const reportPath = join(root, 'junit.xml');
  const options = ['--reporter=junit', `--reporter-outfile=${reportPath}`];
  const terminator = args.indexOf('--');
  const insertion = terminator < 0 ? args.length : terminator;
  try {
    const code = await run([...args.slice(0, insertion), ...options, ...args.slice(insertion)]);
    return readReportedRun(reportPath, code, groupName);
  } finally {
    await removeTempTree(root);
  }
}

/**
 * Runs one group with its private report, or without one when its arguments name a console
 * reporter. Either way the outcome says how it ended.
 */
export async function runTestGroup(
  args: string[],
  run: (args: string[]) => Promise<number>
): Promise<{ code: number; outcome: GroupOutcome; report?: TestReport }> {
  if (!namesConsoleReporter(parseTestArguments(args).optionTokens)) {
    return await runReportedGroup(args, run);
  }
  const code = await run(args);
  return {
    code,
    outcome: code === 0 ? { kind: 'passed' } : { kind: 'unreported', exitCode: code },
  };
}

/**
 * The lines that say how a group ended, for the runner's own stdout: the channel
 * that reaches the CI log when the end of Bun's console output does not. `owner` names the
 * package or test directory, `group` the group's first selector. A passed group has none.
 */
export function describeGroupOutcome(
  outcome: GroupOutcome,
  owner: string,
  group: string
): string[] {
  switch (outcome.kind) {
    case 'passed':
      return [];
    case 'named':
      return outcome.failures.map(
        failure => `✖ ${owner} ${failure.file} > ${failure.name}: ${failure.message}`
      );
    case 'unnamed':
      return [
        `✖ ${owner} ${group}: Bun exited ${outcome.exitCode} and its JUnit report names no failing test. The error was outside any test (a file that failed to load, an unhandled error between tests); only Bun's console output above reports it, and on Windows its end can be missing.`,
      ];
    case 'no-report':
      return [
        outcome.unreadable === undefined
          ? `✖ ${owner} ${group}: Bun exited ${outcome.exitCode} without writing its JUnit report, so the run did not reach its end: code called process.exit, a file failed to load, or another process ended it.`
          : `✖ ${owner} ${group}: Bun exited ${outcome.exitCode} and its JUnit report is unreadable: ${outcome.unreadable}`,
      ];
    case 'unreported':
      return [
        `✖ ${owner} ${group}: Bun exited ${outcome.exitCode}. The request named a console reporter, so only Bun's console output above names the failing tests.`,
      ];
  }
}
