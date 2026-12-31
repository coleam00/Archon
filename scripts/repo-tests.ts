import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { bunTestCommand, bunTestEnv } from './bun-test-command';
import {
  discoverPackageTestFiles,
  selectTestSetFiles,
  TEST_SET_DIRECTIVES,
  testSetFlag,
  testSetRefusal,
  type TestSet,
} from './package-test-groups';
import { junitDestination, parseTestArguments } from './package-test-requests';
import {
  describeGroupOutcome,
  runReportedGroup,
  runTestGroup,
  writeCombinedReport,
  type TestReport,
} from './package-test-reports';
import { packageOwner, withTestResults, type TestResults } from './test-results';
import { REPO_ROOT, type WorkspaceManifest, workspacePackages } from './type-check';

/**
 * Runs the repository's tests, from the repository root.
 *
 * With no arguments it walks `ROOT_TEST_PLAN`, which is the work the
 * `bun --filter '*' --parallel test && bun test ./scripts/` chain used to do. The chain had
 * to go because `bun run` appends its arguments to whatever the script expands to, so
 * `bun run test <path>` ran the whole chain and then tacked the path onto its last step,
 * green even when the path was wrong.
 *
 * Every form runs everything it selected, whatever failed before it. The exit code is the first
 * failure's, and the output ends with one list of every failing test (`test-results.ts`).
 *
 * With arguments, an argument that names a path inside a workspace package or inside a
 * root-owned test directory decides where `bun test` runs; every other argument (flags,
 * substring filters, flag values) is forwarded unchanged. Arguments that name several
 * owners run one owner at a time, because each owner needs its own working directory and its
 * own process. When nothing names an owner the run fails: the root cannot guess a working
 * directory, and answering with a full green suite is what made a mistyped path look like a pass.
 *
 * `--plan <shard>` walks only the plan steps of that shard. CI runs each shard on its own
 * runner so they finish side by side. A workspace shard too slow for one runner runs in
 * parts across runners; `ARCHON_TEST_PART` in `package-tests.ts`.
 *
 * `--windows` runs only the test files that carry `WINDOWS_TEST_DIRECTIVE`
 * (`package-test-groups.ts`), across every workspace package and root test directory. It is
 * the Windows set CI runs for a push to `dev`; each file still runs with its own package's
 * isolation groups.
 *
 * `--scheduled` runs only the files that carry `SCHEDULED_TEST_DIRECTIVE`, the same way. The
 * plan leaves those files out, and CI runs them in its daily scheduled run on `dev`.
 *
 * `--postgres` runs only the files that carry `POSTGRES_TEST_DIRECTIVE`, the same way, against
 * the scratch server `POSTGRES_TEST_URL_ENV` names, and refuses to run without one. CI's
 * `postgres-parity` job runs it. The plan runs those files too, without a server.
 */

/**
 * One step of the no-argument run. A `workspace` step runs one package alone; the
 * `workspaces` step runs every package no `workspace` step names, so no package can fall
 * between them.
 */
export type RootTestStep =
  | { kind: 'workspace'; shard: string; package: string }
  | { kind: 'workspaces'; shard: string }
  | { kind: 'root'; shard: string; selectors: readonly string[] };

/**
 * The no-argument run. `scripts/test-inventory.test.ts` reads the same array to prove
 * every tracked test is collected, so execution and inventory cannot drift apart.
 *
 * Root steps run serially: under `bun test --parallel`, `./scripts/` timed out
 * (`docker-safe-directory.test.ts`).
 */
export const ROOT_TEST_PLAN = [
  { kind: 'workspace', shard: 'cli', package: '@archon/cli' },
  { kind: 'workspace', shard: 'core', package: '@archon/core' },
  { kind: 'workspaces', shard: 'packages' },
  { kind: 'root', shard: 'scripts', selectors: ['./scripts/', './.archon/workflows/'] },
] as const satisfies readonly RootTestStep[];

export type TestShard = (typeof ROOT_TEST_PLAN)[number]['shard'];

const TEST_SHARDS: readonly TestShard[] = [
  ...new Set(ROOT_TEST_PLAN.map((step): TestShard => step.shard)),
];

type PackageTestStep = Exclude<RootTestStep, { kind: 'root' }>;
type RootOwnedStep = Extract<RootTestStep, { kind: 'root' }>;

/** The packages one plan step runs: the one it names, or every tested one no step names. */
export function planStepPackages(step: PackageTestStep, root = REPO_ROOT): WorkspaceManifest[] {
  const alone = ROOT_TEST_PLAN.flatMap((other: RootTestStep): string[] =>
    other.kind === 'workspace' ? [other.package] : []
  );
  const packages = workspacePackages(root).filter(({ name, scripts }) =>
    step.kind === 'workspace'
      ? name === step.package
      : scripts?.test !== undefined && !alone.includes(name)
  );
  // With no `--filter`, the step's command would be a bare `bun test` over the whole repository.
  if (packages.length === 0) throw new Error(`The ${step.shard} test step matches no package`);
  return packages;
}

/**
 * The command that runs a step's packages. Each workspace runs its own `test` script, which owns
 * that package's group splitting and concurrency, and its scheduled-only files. Without
 * `--no-exit-on-error`, Bun interrupts every other package when one fails.
 */
export function planStepCommand(step: PackageTestStep, root = REPO_ROOT): string[] {
  const filters = planStepPackages(step, root).flatMap(({ name }) => ['--filter', name]);
  const together = step.kind === 'workspaces' ? ['--parallel', '--no-exit-on-error'] : [];
  return ['bun', ...filters, ...together, 'test'];
}

/**
 * What a root step passes to `bun test`. A step whose directories hold scheduled-only files
 * names every other file by its `./` path instead, and prints how many it leaves out.
 */
export function rootStepSelectors(step: RootOwnedStep, root = REPO_ROOT): string[] {
  const files = rootStepFiles(step, root);
  const scheduled = new Set(selectTestSetFiles(root, files, 'scheduled'));
  if (scheduled.size === 0) return [...step.selectors];
  console.log(
    `${step.selectors.join(' ')}: skipped ${String(scheduled.size)} scheduled-only test file${scheduled.size === 1 ? '' : 's'} (\`bun run test --scheduled\` runs the scheduled set)`
  );
  const kept = files.filter(file => !scheduled.has(file));
  // `bun test` with no path would run every test under the repository root.
  if (kept.length === 0)
    throw new Error(`Every test under ${step.selectors.join(' ')} is scheduled-only`);
  return kept.map(file => `./${file}`);
}

/** Directories the root tests directly. Every other test belongs to a workspace package. */
const ROOT_OWNED_DIRECTORIES = ROOT_TEST_PLAN.flatMap((step: RootTestStep): string[] =>
  step.kind === 'root'
    ? step.selectors.map((selector): string =>
        normalizePath(relative(REPO_ROOT, resolve(REPO_ROOT, selector)))
      )
    : []
);

export interface TestOwner {
  /** How the owner is named in messages, and the identity two arguments are grouped by. */
  label: string;
  cwd: string;
}

const ROOT_OWNER: TestOwner = { label: 'the repository root', cwd: REPO_ROOT };

/** One `bun test` invocation: the directory it runs in and the arguments it receives. */
export interface RequestedRun {
  owner: TestOwner;
  args: string[];
}

interface RoutedArgument {
  owner: TestOwner;
  selector: string;
}

function normalizePath(path: string): string {
  return path.replaceAll('\\', '/');
}

/**
 * Places one argument with the owner that can run it, rewriting the path so it is
 * relative to that owner's working directory. Arguments this cannot place come back
 * `undefined` and are forwarded verbatim. The caller excludes test-name option values.
 *
 * A relative argument is read against the repository root, which is where `bun run test`
 * always runs from. Reading it against some other working directory would let the same
 * argument mean different packages on different invocations.
 */
function routeArgument(argument: string): RoutedArgument | undefined {
  if (argument.startsWith('-')) return undefined;

  const repoPath = normalizePath(relative(REPO_ROOT, resolve(REPO_ROOT, argument)));
  if (repoPath === '' || repoPath.startsWith('../')) return undefined;

  const packageMatch = /^packages\/([^/]+)\/(.+)$/.exec(repoPath);
  if (packageMatch !== null) {
    const packageName = packageMatch[1];
    const packageDirectory = join(REPO_ROOT, 'packages', packageName);
    return existsSync(join(packageDirectory, 'package.json'))
      ? {
          owner: { label: packageOwner(packageDirectory), cwd: packageDirectory },
          selector: packageMatch[2],
        }
      : undefined;
  }

  return ROOT_OWNED_DIRECTORIES.some(
    (directory): boolean => repoPath === directory || repoPath.startsWith(`${directory}/`)
  )
    ? { owner: ROOT_OWNER, selector: `./${repoPath}` }
    : undefined;
}

/** `results` only for a child that is a runner itself; a `bun test` process gets none. */
async function run(command: string[], cwd: string, results?: TestResults): Promise<number> {
  const child = Bun.spawn(command, {
    cwd,
    env: bunTestEnv(process.env, results),
    stdio: ['inherit', 'inherit', 'inherit'],
  });
  return await child.exited;
}

/** Runs tests the root owns, and prints and records which of them failed. */
async function runRootTests(
  owner: TestOwner,
  args: string[],
  results: TestResults
): ReturnType<typeof runTestGroup> {
  results.start(owner.label);
  const ended = await runTestGroup(args, groupArgs => run(bunTestCommand(groupArgs), owner.cwd));
  const group = parseTestArguments(args).positionals[0]?.value ?? 'Test process';
  const failures = describeGroupOutcome(ended.outcome, owner.label, group);
  for (const line of failures) console.log(line);
  results.addFailures(owner.label, failures);
  results.finish(owner.label);
  return ended;
}

/** Runs one package through its own runner, which prints and records which tests failed. */
async function runPackageTests(
  owner: TestOwner,
  args: string[],
  results: TestResults,
  withReport: boolean
): Promise<{ code: number; report?: TestReport }> {
  results.start(owner.label);
  const runPackage = (packageArgs: string[]) =>
    run(['bun', 'run', 'test', ...packageArgs], owner.cwd, results);
  return withReport ? await runReportedGroup(args, runPackage) : { code: await runPackage(args) };
}

/** Runs every owner, one at a time, and returns the first failure's code. */
async function runOwners(
  runs: readonly RequestedRun[],
  results: TestResults,
  destination?: string
): Promise<number> {
  const reports: TestReport[] = [];
  let firstFailure = 0;
  for (const { owner, args } of runs) {
    const { code, report } =
      owner.cwd === REPO_ROOT
        ? await runRootTests(owner, args, results)
        : await runPackageTests(owner, args, results, destination !== undefined);
    if (destination !== undefined && report !== undefined) reports.push(report);
    firstFailure ||= code;
  }
  if (destination !== undefined) writeCombinedReport(resolve(REPO_ROOT, destination), reports);
  return firstFailure;
}

export async function runPlanStep(
  step: RootTestStep,
  results: TestResults,
  root = REPO_ROOT
): Promise<number> {
  if (step.kind === 'root') {
    const owner = { ...ROOT_OWNER, cwd: root };
    return (await runRootTests(owner, rootStepSelectors(step, root), results)).code;
  }
  for (const { path } of planStepPackages(step, root)) results.start(packageOwner(path));
  return await run(planStepCommand(step, root), root, results);
}

async function runPlan(results: TestResults, shard?: TestShard): Promise<number> {
  let firstFailure = 0;
  for (const step of ROOT_TEST_PLAN) {
    if (shard !== undefined && step.shard !== shard) continue;
    const code = await runPlanStep(step, results);
    firstFailure ||= code;
  }
  return firstFailure;
}

/**
 * The shard `--plan <shard>` selects, or `undefined` when the arguments are not a `--plan`
 * request. `bun test` has no `--plan` flag, so the form cannot shadow a forwarded argument.
 */
export function planShard(requested: readonly string[]): TestShard | undefined {
  if (requested[0] !== '--plan') return undefined;
  const shard = TEST_SHARDS.find((candidate): boolean => candidate === requested[1]);
  if (requested.length !== 2 || shard === undefined) {
    throw new Error(`Usage: bun run test --plan <${TEST_SHARDS.join('|')}>`);
  }
  return shard;
}

/**
 * Turns the requested arguments into one run per owner they name, in the order the owners
 * were first named. Arguments this cannot place go to every run, since a flag value or a
 * substring filter is meaningful to whichever owner the placed arguments chose. No named
 * owner means no run: the caller reports that rather than falling back to the full suite.
 */
export function planRequestedRuns(requested: string[]): RequestedRun[] {
  const selectors = new Set(parseTestArguments(requested).positionals.map(token => token.index));
  const routes = requested.map((argument, index) => ({
    argument,
    route: selectors.has(index) ? routeArgument(argument) : undefined,
  }));

  const owners = new Map<string, TestOwner>();
  for (const { route } of routes) {
    if (route !== undefined) owners.set(route.owner.label, route.owner);
  }

  return [...owners.values()].map(
    (owner): RequestedRun => ({
      owner,
      args: routes
        .filter(({ route }): boolean => route === undefined || route.owner.label === owner.label)
        .map(({ argument, route }): string => route?.selector ?? argument),
    })
  );
}

async function runRequested(requested: string[], results: TestResults): Promise<number> {
  const runs = planRequestedRuns(requested);

  if (runs.length === 0) {
    console.error(
      [
        `No argument named a test path this runner can place: ${parseTestArguments(requested)
          .positionals.map(token => token.value)
          .join(' ')}`,
        'Name a path under packages/<name>/, scripts/ or .archon/workflows/, or run',
        '`bun run test <selector>` from the package directory the selector belongs to.',
      ].join('\n')
    );
    return 1;
  }

  const { optionTokens } = parseTestArguments(requested);
  const singleOwnerOption = optionTokens.some(token => token.name === 'test-name-pattern')
    ? 'Name filters require'
    : optionTokens.some(token => token.name === 'shard')
      ? 'Sharding requires'
      : undefined;
  if (runs.length > 1 && singleOwnerOption !== undefined) {
    console.error(
      `${singleOwnerOption} one test owner; selected: ${runs.map(({ owner }) => owner.label).join(', ')}. Run each owner separately.`
    );
    return 1;
  }
  return await runOwners(runs, results, junitDestination(optionTokens));
}

/** The test files a root step's selectors collect, as sorted repository-relative paths. */
export function rootStepFiles(step: { selectors: readonly string[] }, root = REPO_ROOT): string[] {
  return step.selectors
    .flatMap(selector =>
      [
        ...new Bun.Glob('**/*.{test,spec}.{ts,tsx}').scanSync({
          cwd: resolve(root, selector),
          onlyFiles: true,
        }),
      ]
        .filter(file => !normalizePath(file).split('/').includes('node_modules'))
        .map(file => normalizePath(relative(root, resolve(root, selector, file))))
    )
    .sort();
}

/**
 * Every test file, as a sorted repository-relative path: the workspace packages' discovered
 * tests and the root-owned directories' tests.
 */
export function repositoryTestFiles(root = REPO_ROOT): string[] {
  const packageFiles = [...new Bun.Glob('packages/*/package.json').scanSync({ cwd: root })]
    .map(manifest => normalizePath(dirname(manifest)))
    .flatMap(packageDirectory =>
      discoverPackageTestFiles(join(root, packageDirectory)).map(
        file => `${packageDirectory}/${file}`
      )
    );
  const rootFiles = ROOT_TEST_PLAN.flatMap((step: RootTestStep): string[] =>
    step.kind === 'root' ? rootStepFiles(step, root) : []
  );
  return [...packageFiles, ...rootFiles].sort();
}

/** Every test file that carries the set's directive, as a repository-relative path. */
export function testSetFiles(set: TestSet, root = REPO_ROOT): string[] {
  return selectTestSetFiles(root, repositoryTestFiles(root), set);
}

/** The shared package test script: the one that reads `--<set>` for every `TestSet`. */
export const PACKAGE_TEST_RUNNER = 'bun run ../../scripts/package-tests.ts';

function assertSharedPackageRunner(packageDirectory: string, label: string, set: TestSet): void {
  const manifest: unknown = JSON.parse(
    readFileSync(join(packageDirectory, 'package.json'), 'utf8')
  );
  const scripts =
    typeof manifest === 'object' && manifest !== null && 'scripts' in manifest
      ? manifest.scripts
      : undefined;
  const script =
    typeof scripts === 'object' && scripts !== null && 'test' in scripts ? scripts.test : undefined;
  if (typeof script !== 'string' || script.trim() !== PACKAGE_TEST_RUNNER) {
    throw new Error(
      `${label} has tests in the ${set} set, but its test script is not "${PACKAGE_TEST_RUNNER}", the only runner that selects them`
    );
  }
}

/**
 * The runs of a marked set. Each package with a marked file runs its own `--<set>` form,
 * which keeps its isolation groups. Root files run one plan step at a time, in that step's own
 * process as the plan runs them, so two root directories never share mocks.
 * Every file is named by its exact `./` path, never as a substring filter that could pick up
 * an unmarked file.
 *
 * Only the shared package runner reads `--<set>`. A package with marked files and any other
 * test script is refused: Bun would read the flag as nothing and run every file it has.
 */
export function testSetRuns(
  files: readonly string[],
  set: TestSet,
  root = REPO_ROOT
): RequestedRun[] {
  const runs = new Map<string, RequestedRun>();
  for (const file of files) {
    const packageMatch = /^packages\/([^/]+)\//.exec(file);
    if (packageMatch !== null) {
      const label = packageOwner(packageMatch[1]);
      if (runs.has(label)) continue;
      assertSharedPackageRunner(join(root, label), label, set);
      runs.set(label, { owner: { label, cwd: join(root, label) }, args: [`--${set}`] });
      continue;
    }
    const step = ROOT_OWNED_DIRECTORIES.find(directory => file.startsWith(`${directory}/`));
    if (step === undefined) throw new Error(`${file} belongs to no test owner`);
    const run = runs.get(step) ?? { owner: { label: step, cwd: root }, args: [] };
    run.args.push(`./${file}`);
    runs.set(step, run);
  }
  return [...runs.values()];
}

async function runTestSet(set: TestSet, results: TestResults): Promise<number> {
  const refusal = testSetRefusal(set);
  if (refusal !== undefined) {
    console.error(refusal);
    return 1;
  }
  const files = testSetFiles(set);
  if (files.length === 0) {
    // A green run that tested nothing would read as "the set passed".
    console.error(
      `No test file carries ${TEST_SET_DIRECTIVES[set]}, so there is no ${set} set to run.`
    );
    return 1;
  }
  console.log(`The ${set} set: ${String(files.length)} files\n${files.join('\n')}`);
  let runs: RequestedRun[];
  try {
    runs = testSetRuns(files, set);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
  return await runOwners(runs, results);
}

async function main(requested: string[], results: TestResults): Promise<number> {
  const set = testSetFlag(requested);
  if (set !== undefined) return await runTestSet(set, results);
  let shard: TestShard | undefined;
  try {
    shard = planShard(requested);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
  if (shard !== undefined) return await runPlan(results, shard);
  return requested.length > 0 ? await runRequested(requested, results) : await runPlan(results);
}

if (import.meta.main) {
  try {
    // Not `process.exit`: on a pipe it can cut off the list of failing tests written just before.
    process.exitCode = await withTestResults(results => main(Bun.argv.slice(2), results));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
