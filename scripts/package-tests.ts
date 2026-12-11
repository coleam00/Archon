import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  parseTestPart,
  partitionTestGroups,
  resolvePackageTestConcurrency,
  resolvePackageTestGroups,
  discoverPackageTestFiles,
  selectTestSetFiles,
  testSetFlag,
  withoutTestFiles,
  type TestSet,
} from './package-test-groups';
import { bunTestCommand, bunTestEnv } from './bun-test-command';
import { parseTestArguments, resolveRequestedTestGroups } from './package-test-requests';
import { runReportedGroup, writeCombinedReport, type TestReport } from './package-test-reports';
import { describeTestProcessEnd, TEST_EXIT_RECORD_ENV } from './test-exit-record';

/**
 * Runs one package's tests, from that package's directory.
 *
 * A package splits its suite into groups that each get a fresh `bun test` process,
 * because mocks leak between files inside a single process. Expressing those groups
 * as `bun test ... && bun test ...` directly in the `test` script has a trap: `bun run`
 * appends its arguments to whatever the script expands to, so `bun run test <path>`
 * runs the whole chain and then tacks the path onto the last group. Going through this
 * runner makes the argument mean what it says.
 *
 * Execution and inventory share the resolver for manifest groups or file discovery.
 *
 * A package may set `testConcurrency` to run that many groups at once. Each group is still
 * its own process, so isolation is unchanged. Concurrent groups buffer their output and print
 * it whole when they exit, so logs never interleave; a start line names each group, so a hung
 * run shows which groups were in flight.
 *
 * `ARCHON_TEST_PART=<index>/<count>` runs one of `count` parts of the package's groups, split
 * by the measured group times in `test-weights.json` (see `partitionTestGroups`). CI uses it to
 * spread one shard across runners. Each group ends with a
 * `◀ <package> <first selector> <seconds>s cpu <seconds>s rss <megabytes>MB` line.
 * `update-test-weights.ts` reads the wall time back from a CI run to refresh the weights. Wall
 * time moves with machine load; the group process's CPU time (user plus system, its own
 * children included) and peak resident memory do not, so those are what runs compare.
 * When a group fails without reaching the end of its run, so Bun printed no result, a
 * `✖ <package> <first selector>: <how it ended>` line follows: the process was ended from
 * outside, or code called `process.exit` (with the caller's stack). See `test-exit-record.ts`.
 *
 * `--windows` runs only the package's files marked `WINDOWS_TEST_DIRECTIVE`, each named by its
 * exact path, in the package's isolation groups. A package with none runs nothing and passes.
 * `--scheduled` does the same for `SCHEDULED_TEST_DIRECTIVE`. A run without arguments, whole or
 * one `ARCHON_TEST_PART`, leaves the scheduled-only files out and prints how many; a requested
 * run selects them like any other file.
 */

const packageDir = process.cwd();
const manifestPath = join(packageDir, 'package.json');
const manifest: unknown = await Bun.file(manifestPath).json();

type ResourceUsage = NonNullable<ReturnType<Bun.Subprocess['resourceUsage']>>;
/** What the runner learns from a group's process once it has exited. */
interface GroupEnd {
  usage: ResourceUsage | undefined;
  /** How a failed process ended, when Bun printed no result for it (`describeTestProcessEnd`). */
  unreported: string | undefined;
}
/** Runs one group's process; `exited` receives what it left once it has exited. */
type GroupRunner = (args: string[], exited: (end: GroupEnd) => void) => Promise<number>;

/** A group process's env with a fresh exit record, and the reader for once it has exited. */
function groupExitRecord(): {
  env: NodeJS.ProcessEnv;
  read: (child: Bun.Subprocess, code: number) => GroupEnd;
} {
  const dir = mkdtempSync(join(tmpdir(), 'archon-test-exit-'));
  const path = join(dir, 'record.jsonl');
  return {
    env: bunTestEnv({ ...process.env, [TEST_EXIT_RECORD_ENV]: path }),
    read: (child, code) => {
      try {
        return {
          usage: child.resourceUsage(),
          unreported: code === 0 ? undefined : describeTestProcessEnd(path, code, child.signalCode),
        };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  };
}

const run: GroupRunner = async (args, exited) => {
  const record = groupExitRecord();
  const child = Bun.spawn(bunTestCommand(args), {
    cwd: packageDir,
    env: record.env,
    stdio: ['inherit', 'inherit', 'inherit'],
  });
  const code = await child.exited;
  exited(record.read(child, code));
  return code;
};

const requested = Bun.argv.slice(2);
const testSet = testSetFlag(requested);

const part = requested.length === 0 ? parseTestPart(process.env.ARCHON_TEST_PART) : undefined;
const packageName =
  typeof manifest === 'object' && manifest !== null && 'name' in manifest
    ? String(manifest.name)
    : packageDir;
const weights: Record<string, Record<string, number>> = await Bun.file(
  join(import.meta.dir, 'test-weights.json')
).json();
const request =
  requested.length > 0 && testSet === undefined
    ? resolveRequestedTestGroups(packageDir, manifest, requested)
    : undefined;
/**
 * The marked files, as `./` paths: Bun reads a `./` argument as that one file, where a bare
 * path is a substring filter that also runs any file whose path ends the same way.
 */
const testSetGroups = (set: TestSet): string[][] => {
  const marked = selectTestSetFiles(packageDir, discoverPackageTestFiles(packageDir), set);
  if (marked.length === 0) return [];
  return resolvePackageTestGroups(packageDir, manifest, marked)
    .filter(group => group.length > 0)
    .map(group => group.map(file => `./${file}`));
};
/** A normal run's groups: every group without the scheduled-only files, which it reports. */
const normalGroups = (): string[][] => {
  const files = discoverPackageTestFiles(packageDir);
  const scheduled = selectTestSetFiles(packageDir, files, 'scheduled');
  if (scheduled.length > 0) {
    console.log(
      `${packageName}: skipped ${String(scheduled.length)} scheduled-only test file${scheduled.length === 1 ? '' : 's'} (\`bun run test --scheduled\` runs the scheduled set)`
    );
  }
  return withoutTestFiles(resolvePackageTestGroups(packageDir, manifest), files, scheduled);
};
/** Whether every selected group runs even after one fails, as a requested run does. */
const finishEveryGroup = request !== undefined || testSet !== undefined;
const groups =
  (testSet !== undefined ? testSetGroups(testSet) : undefined) ??
  request?.groups ??
  partitionTestGroups(normalGroups(), weights[packageName] ?? {}, part?.count ?? 1)[
    (part?.index ?? 1) - 1
  ];
const concurrency = resolvePackageTestConcurrency(manifest);
if (testSet !== undefined && groups.length === 0) {
  console.log(`${packageName}: no file in the ${testSet} set`);
}
if (part !== undefined) {
  console.log(`Part ${String(part.index)}/${String(part.count)}: ${String(groups.length)} groups`);
}

const selectedFiles = (group: string[]): string[] =>
  parseTestArguments(group).positionals.map(token => token.value);

const singleGroupOption =
  request?.namePattern !== undefined
    ? 'Name filters require'
    : request?.hasShard
      ? 'Sharding requires'
      : undefined;
if (groups.length > 1 && singleGroupOption !== undefined) {
  throw new Error(
    `${singleGroupOption} one isolation group; selected ${groups.length}:\n${groups.map((group, index) => `  ${index + 1}: ${selectedFiles(group).join(' ')}`).join('\n')}\nSelect files from one group or run each group separately.`
  );
}
const reports: TestReport[] = [];

/** ` cpu <s>s rss <MB>MB`, or nothing when Bun could not read the process's usage. */
function formatResourceUsage(usage: ResourceUsage | undefined): string {
  if (usage === undefined) return '';
  const cpuSeconds = Number(usage.cpuTime.user + usage.cpuTime.system) / 1e6;
  return ` cpu ${cpuSeconds.toFixed(1)}s rss ${Math.round(usage.maxRSS / 2 ** 20)}MB`;
}

/**
 * Runs one group and reports how long it took, for `update-test-weights.ts`, the CPU
 * time and peak memory its process used, and how it ended when Bun could not say.
 */
const timed = async (group: string[], runGroup: GroupRunner) => {
  const startedAt = performance.now();
  let end: GroupEnd | undefined;
  const runOnce = (args: string[]) =>
    runGroup(args, exitedEnd => {
      end = exitedEnd;
    });
  let result: number;
  if (request?.reporterOutfile !== undefined) {
    const reported = await runReportedGroup(group, runOnce);
    reports.push(reported.report);
    result = reported.code;
  } else {
    result = await runOnce(group);
  }
  const groupName = `${packageName} ${selectedFiles(group)[0] ?? 'Test process'}`;
  console.log(
    `◀ ${groupName} ${((performance.now() - startedAt) / 1000).toFixed(1)}s${formatResourceUsage(end?.usage)}`
  );
  if (end?.unreported !== undefined) console.log(`✖ ${groupName}: ${end.unreported}`);
  return result;
};

const runBuffered: GroupRunner = async (group, exited) => {
  console.log(`▶ ${selectedFiles(group)[0] ?? 'Test process'}`);
  const record = groupExitRecord();
  const child = Bun.spawn(bunTestCommand(group), {
    cwd: packageDir,
    env: record.env,
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  process.stdout.write(stdout);
  process.stderr.write(stderr);
  exited(record.read(child, code));
  return code;
};

/**
 * Runs the groups `concurrency` at a time and returns the first failure's code. After a
 * failure a full run stops admitting groups; requested runs finish every selected group.
 */
async function runGroups(): Promise<number> {
  if (concurrency === 1) {
    let firstFailure = 0;
    for (const group of groups) {
      const code = await timed(group, run);
      if (firstFailure === 0) firstFailure = code;
      if (code !== 0 && !finishEveryGroup) return code;
    }
    return firstFailure;
  }
  let next = 0;
  let firstFailure = 0;
  const worker = async (): Promise<void> => {
    while ((finishEveryGroup || firstFailure === 0) && next < groups.length) {
      const code = await timed(groups[next++], runBuffered);
      if (firstFailure === 0) firstFailure = code;
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, groups.length) }, worker));
  return firstFailure;
}

// Not `process.exit`: on a pipe it can cut off the buffered group output written just before.
const code = await runGroups();
if (request?.reporterOutfile !== undefined) writeCombinedReport(request.reporterOutfile, reports);
process.exitCode = code;
