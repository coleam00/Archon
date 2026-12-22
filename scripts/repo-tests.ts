import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { archonCliInvocation } from '@archon/paths/cli-command';
import { removeTempTree, skipCompiledBinaryTests } from '@archon/paths/test-utils';
import { bunTestCommand, bunTestEnv } from './bun-test-command';
import { compileArchon } from './compile-archon';
import {
  discoverPackageTestFiles,
  selectTestSetFiles,
  TEST_SET_DIRECTIVES,
  testSetFlag,
  type TestSet,
} from './package-test-groups';
import { junitDestination, parseTestArguments } from './package-test-requests';
import {
  describeGroupOutcome,
  runReportedGroup,
  writeCombinedReport,
} from './package-test-reports';

/**
 * Runs the repository's tests, from the repository root.
 *
 * With no arguments it walks `ROOT_TEST_PLAN`, which is the work the
 * `bun --filter '*' --parallel test && bun test ./scripts/ && bun test ./.archon/scripts/`
 * chain used to do. The chain had to go because `bun run` appends its arguments to
 * whatever the script expands to, so `bun run test <path>` ran the whole chain and then
 * tacked the path onto its last step — green even when the path was wrong.
 *
 * With arguments, an argument that names a path inside a workspace package or inside a
 * root-owned test directory decides where `bun test` runs; every other argument (flags,
 * substring filters, flag values) is forwarded unchanged. Arguments that name several
 * owners run one owner at a time and stop at the first failure, because each owner needs
 * its own working directory and its own process. When nothing names an owner the run
 * fails: the root cannot guess a working directory, and answering with a full green suite
 * is what made a mistyped path look like a pass.
 *
 * `--plan <shard>` walks only the plan steps of that shard. CI runs each shard on its own
 * runner so they finish side by side; `pack` runs only when the change touches the pack
 * (`PACK_INPUTS` in `should-run-test-suite.ts`). A workspace shard too slow
 * for one runner runs in parts across runners; `ARCHON_TEST_PART` in `package-tests.ts`.
 *
 * `--windows` runs only the test files that carry `WINDOWS_TEST_DIRECTIVE`
 * (`package-test-groups.ts`), across every workspace package and root test directory. It is
 * the Windows set CI runs for a push to `dev`; each file still runs with its own package's
 * isolation groups.
 *
 * `--scheduled` runs only the files that carry `SCHEDULED_TEST_DIRECTIVE`, the same way. The
 * plan leaves those files out, and CI runs them in its daily scheduled run on `dev`.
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
 * Root steps run serially. Under `bun test --parallel`, `./scripts/` timed out
 * (`docker-safe-directory.test.ts`) and on Linux CI the git fixtures of
 * `.archon/scripts/__tests__/deliver-checks-harness.ts` failed in every intake test.
 */
export const ROOT_TEST_PLAN = [
  { kind: 'workspace', shard: 'cli', package: '@archon/cli' },
  { kind: 'workspace', shard: 'core', package: '@archon/core' },
  { kind: 'workspaces', shard: 'packages' },
  { kind: 'root', shard: 'scripts', selectors: ['./scripts/'] },
  { kind: 'root', shard: 'pack', selectors: ['./.archon/scripts/'] },
] as const satisfies readonly RootTestStep[];

export type TestShard = (typeof ROOT_TEST_PLAN)[number]['shard'];

const TEST_SHARDS: readonly TestShard[] = [
  ...new Set(ROOT_TEST_PLAN.map((step): TestShard => step.shard)),
];

/**
 * A root-owned run: `bun test` with the pack's preload, which gives the pack scripts these
 * tests import and start the `archon:script` module. Only these runs get it; it asks the
 * CLI `rootTestEnv` names, which no other `bun test` under the repository root has.
 */
export function rootTestCommand(selectors: readonly string[]): string[] {
  const [bun, test, ...rest] = bunTestCommand(selectors);
  return [
    bun as string,
    test as string,
    '--preload',
    './.archon/scripts/__tests__/archon-script-preload.ts',
    ...rest,
  ];
}

/**
 * The command one plan step runs. Each workspace runs its own `test` script, which owns that
 * package's group splitting and concurrency, and its scheduled-only files. A root step whose
 * directories hold scheduled-only files names every other file by its `./` path instead.
 */
export function planStepCommand(step: RootTestStep, root = REPO_ROOT): string[] {
  if (step.kind === 'workspace') return ['bun', '--filter', step.package, 'test'];
  if (step.kind === 'root') {
    const files = rootStepFiles(step, root);
    const scheduled = new Set(selectTestSetFiles(root, files, 'scheduled'));
    if (scheduled.size === 0) return rootTestCommand(step.selectors);
    const kept = files.filter(file => !scheduled.has(file));
    // `bun test` with no path would run every test under the repository root.
    if (kept.length === 0)
      throw new Error(`Every test under ${step.selectors.join(' ')} is scheduled-only`);
    return rootTestCommand(kept.map(file => `./${file}`));
  }
  // A negated filter alone already leaves out the root package, so no `'*'` goes beside it.
  const solo = ROOT_TEST_PLAN.flatMap((other: RootTestStep): string[] =>
    other.kind === 'workspace' ? ['--filter', `!${other.package}`] : []
  );
  return ['bun', ...(solo.length > 0 ? solo : ['--filter', '*']), '--parallel', 'test'];
}

const REPO_ROOT = join(import.meta.dir, '..');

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
          owner: { label: `packages/${packageName}`, cwd: packageDirectory },
          selector: packageMatch[2],
        }
      : undefined;
  }

  return ROOT_OWNED_DIRECTORIES.some(
    (directory): boolean => repoPath === directory || repoPath.startsWith(`${directory}/`)
  )
    ? { owner: { label: 'the repository root', cwd: REPO_ROOT }, selector: `./${repoPath}` }
    : undefined;
}

/**
 * The environment of a root-owned run. Pack tests run the host CLI through
 * `ARCHON_CLI_COMMAND`, the same contract a workflow run gives pack scripts, because the
 * pack may not reach into `packages/`. It always names `cli`, this checkout's test CLI: an
 * inherited value, as inside an Archon run, names another checkout's.
 */
export function rootTestEnv(
  cli: readonly string[],
  env: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv {
  return { ...env, ARCHON_CLI_COMMAND: JSON.stringify(cli) };
}

let testCliDir: string | undefined;
let testCliArgv: Promise<string[]> | undefined;

/**
 * The CLI pack tests run: this checkout's CLI compiled once per root test process, in binary
 * mode, by the recipe the release uses. A pack test pays a binary start per CLI call instead
 * of loading the engine's TypeScript, which under load cost seconds a call. The working
 * tree's untracked pack files are embedded, so a new pack file does not fail the run.
 *
 * Where compiling is off (`skipCompiledBinaryTests`: macOS unless
 * ARCHON_TEST_COMPILED_BINARIES=1, because local compiles there have preceded a stuck
 * syspolicyd), pack tests run this checkout's source CLI instead.
 */
function testCli(): Promise<string[]> {
  testCliArgv ??= (async () => {
    if (skipCompiledBinaryTests()) {
      console.log('Pack tests run the source CLI: compiling the test CLI is off on this host.');
      return archonCliInvocation();
    }
    testCliDir = mkdtempSync(join(tmpdir(), 'archon-test-cli-'));
    const outfile = join(testCliDir, process.platform === 'win32' ? 'archon.exe' : 'archon');
    const head = Bun.spawnSync(['git', 'rev-parse', '--short', 'HEAD'], { cwd: REPO_ROOT });
    console.log(`Compiling the test CLI into ${testCliDir}`);
    await compileArchon({
      entry: join(REPO_ROOT, 'packages/cli/src/cli.ts'),
      outfile,
      version: 'dev',
      commit: head.success ? head.stdout.toString().trim() : 'unknown',
      webDistSha256: '',
      serverSha256: '',
      untracked: 'embed',
    });
    return [outfile];
  })();
  return testCliArgv;
}

/** The repository-relative directory of the pack's tests: the `pack` plan step's selector. */
const PACK_TEST_DIRECTORIES = ROOT_TEST_PLAN.flatMap((step: RootTestStep): string[] =>
  step.kind === 'root' && step.shard === 'pack'
    ? step.selectors.map(selector =>
        normalizePath(relative(REPO_ROOT, resolve(REPO_ROOT, selector)))
      )
    : []
);

/**
 * Whether a root run's path selectors reach the pack's tests. Only those run the CLI that
 * `ARCHON_CLI_COMMAND` names, so only those need the compiled test CLI.
 */
export function runsPackTests(selectors: readonly string[]): boolean {
  return selectors.some(selector => {
    const path = normalizePath(relative(REPO_ROOT, resolve(REPO_ROOT, selector)));
    return PACK_TEST_DIRECTORIES.some(
      directory => path === directory || path.startsWith(`${directory}/`)
    );
  });
}

/**
 * Runs one test command. A run started from the repository root names this checkout's CLI in
 * `ARCHON_CLI_COMMAND`: the compiled test CLI when its `selectors` reach the pack's tests, the
 * source CLI otherwise, so a run without pack tests never compiles.
 */
async function run(
  command: string[],
  cwd: string,
  selectors: readonly string[] = []
): Promise<number> {
  const env =
    cwd === REPO_ROOT
      ? rootTestEnv(runsPackTests(selectors) ? await testCli() : archonCliInvocation())
      : process.env;
  const child = Bun.spawn(command, {
    cwd,
    env: bunTestEnv(env),
    stdio: ['inherit', 'inherit', 'inherit'],
  });
  return await child.exited;
}

async function runPlan(shard?: TestShard): Promise<number> {
  for (const step of ROOT_TEST_PLAN) {
    if (shard !== undefined && step.shard !== shard) continue;
    let selectors: readonly string[] = [];
    if (step.kind === 'root') {
      selectors = step.selectors;
      const skipped = selectTestSetFiles(REPO_ROOT, rootStepFiles(step), 'scheduled').length;
      if (skipped > 0) {
        console.log(
          `${step.selectors.join(' ')}: skipped ${String(skipped)} scheduled-only test file${skipped === 1 ? '' : 's'} (\`bun run test --scheduled\` runs the scheduled set)`
        );
      }
    }
    const code = await run(planStepCommand(step), REPO_ROOT, selectors);
    if (code !== 0) return code;
  }
  return 0;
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

/**
 * Runs one owner with a JUnit report and, for a root owner, prints how it ended. A package
 * owner's own runner (package-tests.ts) has printed those lines for each of its groups;
 * printing them here too would repeat every failure.
 */
async function runReportedOwner(
  owner: TestOwner,
  args: string[],
  runOwner: (ownerArgs: string[]) => Promise<number>
): ReturnType<typeof runReportedGroup> {
  const result = await runReportedGroup(args, runOwner);
  if (owner.cwd !== REPO_ROOT) return result;
  const group = parseTestArguments(args).positionals[0]?.value ?? 'Test process';
  for (const line of describeGroupOutcome(result.outcome, owner.label, group)) console.log(line);
  return result;
}

async function runRequested(requested: string[]): Promise<number> {
  const runs = planRequestedRuns(requested);

  if (runs.length === 0) {
    console.error(
      [
        `No argument named a test path this runner can place: ${parseTestArguments(requested)
          .positionals.map(token => token.value)
          .join(' ')}`,
        'Name a path under packages/<name>/, scripts/ or .archon/scripts/, or run',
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
  const destination = junitDestination(optionTokens);
  const reports = [];
  let code = 0;
  for (const { owner, args } of runs) {
    const runOwner = (ownerArgs: string[]) =>
      run(
        owner.cwd === REPO_ROOT ? rootTestCommand(ownerArgs) : ['bun', 'run', 'test', ...ownerArgs],
        owner.cwd,
        parseTestArguments(ownerArgs).positionals.map(token => token.value)
      );
    if (destination === undefined) {
      code = await runOwner(args);
    } else {
      const result = await runReportedOwner(owner, args, runOwner);
      reports.push(result.report);
      code = result.code;
    }
    if (code !== 0) break;
  }
  if (destination !== undefined) writeCombinedReport(resolve(REPO_ROOT, destination), reports);
  return code;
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
 * Every test file that carries the set's directive, as a repository-relative path: the
 * workspace packages' discovered tests and the root-owned directories' tests.
 */
export function testSetFiles(set: TestSet, root = REPO_ROOT): string[] {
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
  return selectTestSetFiles(root, [...packageFiles, ...rootFiles], set).sort();
}

/** The shared package test script: the one that reads `--windows` and `--scheduled`. */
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
 * process as the plan runs them, so `./scripts/` and `./.archon/scripts/` never share mocks.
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
      const label = `packages/${packageMatch[1]}`;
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

async function runTestSet(set: TestSet): Promise<number> {
  const files = testSetFiles(set);
  if (files.length === 0) {
    // A green run that tested nothing would read as "the set passed".
    console.error(
      `No test file carries ${TEST_SET_DIRECTIVES[set]}, so there is no ${set} set to run.`
    );
    return 1;
  }
  console.log(`The ${set} set: ${String(files.length)} files\n${files.join('\n')}`);
  let firstFailure = 0;
  let runs: RequestedRun[];
  try {
    runs = testSetRuns(files, set);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
  for (const { owner, args } of runs) {
    const command =
      owner.cwd === REPO_ROOT ? rootTestCommand(args) : ['bun', 'run', 'test', ...args];
    const code = await run(command, owner.cwd, args);
    if (firstFailure === 0) firstFailure = code;
  }
  return firstFailure;
}

async function main(requested: string[]): Promise<number> {
  const set = testSetFlag(requested);
  if (set !== undefined) return await runTestSet(set);
  let shard: TestShard | undefined;
  try {
    shard = planShard(requested);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
  if (shard !== undefined) return await runPlan(shard);
  return requested.length > 0 ? await runRequested(requested) : await runPlan();
}

if (import.meta.main) {
  let code: number;
  try {
    code = await main(Bun.argv.slice(2));
  } catch (error) {
    // A test CLI that does not compile fails the run before any root test: falling back to the
    // source CLI would hide a broken release recipe.
    console.error(error instanceof Error ? error.message : String(error));
    code = 1;
  } finally {
    if (testCliDir !== undefined) await removeTempTree(testCliDir);
  }
  process.exit(code);
}
