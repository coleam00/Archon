import { readFileSync, realpathSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import ts from 'typescript';
import { isMockModuleCall } from './check-mock-modules';

export const TEST_ISOLATION_DIRECTIVE = '// @archon-test-isolated';

/**
 * Marks a test file as part of the Windows set: the files CI runs on Windows for a push to
 * `dev` (`bun run test --windows`). It may sit on any line of the file's leading `//` comment
 * lines, so it can follow `TEST_ISOLATION_DIRECTIVE`, which must be line 1.
 */
export const WINDOWS_TEST_DIRECTIVE = '// @archon-test-windows';

/**
 * Marks a test file as scheduled-only: a normal run (`bun run test`, `check:changed`, the test
 * jobs of a pull request or a push) skips it, and CI's daily scheduled run on `dev` runs it
 * (`bun run test --scheduled`). Naming the file runs it as usual. Placed like
 * `WINDOWS_TEST_DIRECTIVE`.
 */
export const SCHEDULED_TEST_DIRECTIVE = '// @archon-test-scheduled';

/**
 * Marks a test file that can run against a real PostgreSQL server: CI's `postgres-parity` job
 * runs the set (`bun run test --postgres`). A normal run still includes the file, where its
 * PostgreSQL cases skip or it uses SQLite. Placed like `WINDOWS_TEST_DIRECTIVE`.
 */
export const POSTGRES_TEST_DIRECTIVE = '// @archon-test-postgres';

/**
 * The variable a test file reads for the URL of its scratch PostgreSQL server.
 * `test-inventory.test.ts` refuses a test file that names it without `POSTGRES_TEST_DIRECTIVE`.
 */
export const POSTGRES_TEST_URL_ENV = 'ARCHON_TEST_PG_URL';

/** The sets a file-level marker puts a test file in; each runs with `bun run test --<set>`. */
export const TEST_SET_DIRECTIVES = {
  windows: WINDOWS_TEST_DIRECTIVE,
  scheduled: SCHEDULED_TEST_DIRECTIVE,
  postgres: POSTGRES_TEST_DIRECTIVE,
} as const;
export type TestSet = keyof typeof TEST_SET_DIRECTIVES;

/** The set a `--<set>` argument names, when it is the whole argument list. */
export function testSetFlag(args: readonly string[]): TestSet | undefined {
  if (args.length !== 1) return undefined;
  return (Object.keys(TEST_SET_DIRECTIVES) as TestSet[]).find(set => args[0] === `--${set}`);
}

/**
 * Why the set cannot run in this environment, or `undefined` when it can. Without a server the
 * PostgreSQL cases skip, so the set would pass having proved nothing.
 */
export function testSetRefusal(
  set: TestSet,
  env: NodeJS.ProcessEnv = process.env
): string | undefined {
  if (set !== 'postgres' || env[POSTGRES_TEST_URL_ENV]) return undefined;
  return [
    `The postgres set needs a server, and ${POSTGRES_TEST_URL_ENV} is not set.`,
    'Name a scratch PostgreSQL server whose user may create databases, never a live one:',
    `${POSTGRES_TEST_URL_ENV}=postgres://<user>@<scratch host>:<port>/postgres bun run test --postgres`,
  ].join('\n');
}

/**
 * The line `package-tests.ts` ends each group with, as `update-test-weights.ts` reads it back
 * from a CI log: package, first selector and wall seconds, which feed `partitionTestGroups`.
 * The CPU and memory fields after them are for people comparing runs.
 */
export const GROUP_TIMING_LINE =
  /◀ (@[\w-]+\/[\w-]+) (\S+) (\d+(?:\.\d+)?)s(?: cpu \S+ rss \S+)?\s*$/;

/** The consecutive `//` lines a test file's source starts with. */
function leadingCommentLines(source: string): string[] {
  const lines = source.replace(/^\uFEFF/, '').split(/\r?\n/);
  const end = lines.findIndex(line => !line.startsWith('//'));
  return end === -1 ? lines : lines.slice(0, end);
}

/** Whether a test file's source carries the set's directive in its leading comment lines. */
export function hasTestSetDirective(source: string, set: TestSet): boolean {
  return leadingCommentLines(source).includes(TEST_SET_DIRECTIVES[set]);
}

/** The files among `files` (relative to `directory`) that carry the set's directive. */
export function selectTestSetFiles(
  directory: string,
  files: readonly string[],
  set: TestSet
): string[] {
  return files.filter(file =>
    hasTestSetDirective(readFileSync(join(directory, file), 'utf8'), set)
  );
}

/**
 * `groups` without the `excluded` files, for a normal run that skips the scheduled set. A group
 * that selects none of them comes back unchanged, so its selectors, and the weight its first
 * selector keys in `test-weights.json`, stay. A group that selects one is narrowed to the other
 * files it selects, and dropped when none remain. `files` is every test file the package has.
 */
export function withoutTestFiles(
  groups: readonly string[][],
  files: readonly string[],
  excluded: readonly string[]
): string[][] {
  if (excluded.length === 0) return [...groups];
  const skip = new Set(excluded);
  return groups.flatMap(group => {
    const selected = files.filter(file => group.some(selector => file.includes(selector)));
    if (!selected.some(file => skip.has(file))) return [group];
    const kept = selected.filter(file => !skip.has(file));
    return kept.length > 0 ? [kept] : [];
  });
}

/**
 * The groups a normal run of a package has, without its scheduled-only files, and those files.
 * Each group's first selector is its key in `test-weights.json`.
 */
export function normalTestGroups(
  packageDirectory: string,
  manifest: unknown
): { groups: string[][]; scheduled: string[] } {
  const files = discoverPackageTestFiles(packageDirectory);
  const scheduled = selectTestSetFiles(packageDirectory, files, 'scheduled');
  return {
    groups: withoutTestFiles(
      resolvePackageTestGroups(packageDirectory, manifest),
      files,
      scheduled
    ),
    scheduled,
  };
}

function readTestSource(packageDirectory: string, file: string): string {
  try {
    return readFileSync(join(packageDirectory, file), 'utf8').replace(/^\uFEFF/, '');
  } catch (cause) {
    throw new Error(`Cannot read test file ${file}: ${String(cause)}`, { cause });
  }
}

/**
 * A set marker shares the leading comment lines with the isolation directive, which only
 * counts on line 1. A file with a marker above the directive would silently lose its own
 * process, so the directive anywhere else in those lines is refused. Checked for every file
 * before grouping, so a file a manifest group names is held to it too.
 */
function assertIsolationDirectivesPlaced(packageDirectory: string, files: readonly string[]): void {
  const misplaced = files.filter(file =>
    leadingCommentLines(readTestSource(packageDirectory, file))
      .slice(1)
      .includes(TEST_ISOLATION_DIRECTIVE)
  );
  if (misplaced.length > 0) {
    throw new Error(
      `These tests carry "${TEST_ISOLATION_DIRECTIVE}" below line 1, where it has no effect; move it to line 1: ${misplaced.join(', ')}`
    );
  }
}

export function resolvePackageTestGroups(
  packageDirectory: string,
  declaration: unknown,
  selectedFiles?: readonly string[]
): string[][] {
  if (typeof declaration !== 'object' || declaration === null || Array.isArray(declaration)) {
    throw new Error('Package test declaration must be an object');
  }
  const candidates = selectedFiles ?? discoverPackageTestFiles(packageDirectory);
  assertIsolationDirectivesPlaced(packageDirectory, candidates);
  const groups = 'testGroups' in declaration ? declaration.testGroups : undefined;
  if (groups !== undefined) {
    if (
      !Array.isArray(groups) ||
      groups.length === 0 ||
      !groups.every(
        (group): group is string[] =>
          Array.isArray(group) &&
          group.length > 0 &&
          group.every(
            (selector): selector is string => typeof selector === 'string' && selector.length > 0
          )
      )
    )
      throw new Error('testGroups must contain nonempty arrays of string selectors');
    const files = candidates;
    const selects = (group: string[], file: string) =>
      group.some(selector => file.includes(selector));
    const declared =
      selectedFiles === undefined
        ? groups
        : groups.map(group => selectedFiles.filter(file => selects(group, file)));
    // Declared groups only pin files that need a shared process; every other test is grouped
    // by discovery, so adding a test never means editing the manifest.
    const undeclared = files.filter(file => !groups.some(group => selects(group, file)));
    return undeclared.length === 0
      ? declared
      : [...declared, ...groupDiscoveredTestFiles(packageDirectory, undeclared)];
  }

  return groupDiscoveredTestFiles(packageDirectory, candidates);
}

/**
 * Whether loading a module calls `mock.module()`. A call inside a function counts as offered, not
 * made: a test that calls such a function, or a helper that passes one to a hook such as
 * `beforeEach`, is not seen, and that test needs the directive by hand.
 */
function mocksOnLoad(path: string, source: string): boolean {
  // Parsing every module would be slow, and few contain the text.
  if (!source.includes('mock.module(')) return false;
  const visit = (node: ts.Node): boolean =>
    isMockModuleCall(node) || (!ts.isFunctionLike(node) && ts.forEachChild(node, visit) === true);
  return visit(ts.createSourceFile(path, source, ts.ScriptTarget.Latest));
}

/** The repository's code files a module imports: static, re-exported, required and dynamic. */
function importedFiles(path: string, source: string): string[] {
  const loader = /\.[jt]sx$/.test(path) ? 'tsx' : 'ts';
  let imports: Bun.Import[];
  try {
    imports = new Bun.Transpiler({ loader }).scanImports(source);
  } catch (cause) {
    throw new Error(`Cannot read the imports of ${path}: ${String(cause)}`, { cause });
  }
  return imports.flatMap(({ path: specifier }) => {
    if (/^(?:node|bun):/.test(specifier)) return [];
    let resolved: string;
    try {
      resolved = Bun.resolveSync(specifier, dirname(path));
    } catch {
      // Bun reports an import that does not resolve when the test loads it.
      return [];
    }
    const isCode = /\.(?:[cm]?[jt]s|[jt]sx)$/.test(resolved);
    return isCode && !/[\\/]node_modules[\\/]/.test(resolved) ? [resolved] : [];
  });
}

/**
 * Finds the nearest module a test file imports, at any depth, that replaces a module while it
 * loads. The returned function reads each module once, however many test files reach it.
 */
function mockingHelperFinder(): (testFile: string) => string | undefined {
  const modules = new Map<string, { imports: string[]; mocks: boolean }>();
  const read = (path: string): { imports: string[]; mocks: boolean } => {
    let module = modules.get(path);
    if (module === undefined) {
      const source = readFileSync(path, 'utf8');
      module = { imports: importedFiles(path, source), mocks: mocksOnLoad(path, source) };
      modules.set(path, module);
    }
    return module;
  };
  return testFile => {
    // A set iterates over what is added to it on the way, so this walks breadth-first.
    const reached = new Set(read(testFile).imports);
    for (const path of reached) {
      const { imports, mocks } = read(path);
      if (mocks) return path;
      for (const imported of imports) reached.add(imported);
    }
    return undefined;
  };
}

function groupDiscoveredTestFiles(packageDirectory: string, files: readonly string[]): string[][] {
  if (files.length === 0) throw new Error('Test discovery found no tests under src');
  // Module resolution returns real paths.
  const root = realpathSync(packageDirectory);
  const findMockingHelper = mockingHelperFinder();
  const isolated: string[][] = [];
  const shared: string[] = [];
  const unmarkedMocks: string[] = [];
  const unmarkedHelperMocks: string[] = [];
  for (const file of files) {
    const source = readTestSource(packageDirectory, file);
    if (source.split(/\r?\n/, 1)[0] === TEST_ISOLATION_DIRECTIVE) {
      isolated.push([file]);
      continue;
    }
    if (source.includes('mock.module(')) {
      unmarkedMocks.push(file);
      continue;
    }
    const helper = findMockingHelper(join(root, file));
    if (helper === undefined) shared.push(file);
    else {
      const name = relative(root, helper).replaceAll('\\', '/');
      unmarkedHelperMocks.push(`${file} (through ${name})`);
    }
  }
  // A module replaced in the shared process would leak into every other unmarked file.
  const refusals: string[] = [];
  if (unmarkedMocks.length > 0) {
    refusals.push(
      `These tests call mock.module() but do not start with "${TEST_ISOLATION_DIRECTIVE}": ${unmarkedMocks.join(', ')}`
    );
  }
  if (unmarkedHelperMocks.length > 0) {
    refusals.push(
      `These tests replace a module through a helper they import but do not start with "${TEST_ISOLATION_DIRECTIVE}": ${unmarkedHelperMocks.join(', ')}`
    );
  }
  if (refusals.length > 0) throw new Error(refusals.join('\n'));
  return shared.length > 0 ? [...isolated, shared] : isolated;
}

export function discoverPackageTestFiles(packageDirectory: string): string[] {
  return [
    ...new Set(
      new Bun.Glob('src/**/*.{test,spec}.{ts,tsx}').scanSync({
        cwd: packageDirectory,
        onlyFiles: true,
        dot: true,
      })
    ),
  ]
    .map(path => path.replaceAll('\\', '/'))
    .sort();
}

/** How many of a package's test groups may run at once; 1 when the manifest does not say. */
export function resolvePackageTestConcurrency(declaration: unknown): number {
  if (typeof declaration !== 'object' || declaration === null || Array.isArray(declaration)) {
    throw new Error('Package test declaration must be an object');
  }
  const concurrency = 'testConcurrency' in declaration ? declaration.testConcurrency : undefined;
  if (concurrency === undefined) return 1;
  if (typeof concurrency !== 'number' || !Number.isInteger(concurrency) || concurrency < 1) {
    throw new Error('testConcurrency must be a positive integer');
  }
  return concurrency;
}

/** One slice of a suite that CI spreads across `count` runners: `index` is 1-based. */
export interface TestPart {
  index: number;
  count: number;
}

/** Reads `ARCHON_TEST_PART` (`<index>/<count>`); unset means the whole suite. */
export function parseTestPart(value: string | undefined): TestPart | undefined {
  if (value === undefined || value === '') return undefined;
  const match = /^(\d+)\/(\d+)$/.exec(value);
  const index = match === null ? Number.NaN : Number(match[1]);
  const count = match === null ? Number.NaN : Number(match[2]);
  if (!(index >= 1 && index <= count)) {
    throw new Error(`ARCHON_TEST_PART must be <index>/<count> with 1 <= index <= count: ${value}`);
  }
  return { index, count };
}

/**
 * Splits groups into `count` parts of about equal measured time, each part's groups slowest
 * first. Every group lands in exactly one part, so the parts together run the whole suite
 * whatever the weights say; stale or missing weights cost only balance. A group is weighed by
 * its first selector. A group with no recorded weight is a fast one (`recordedWeights`) or one
 * added since the last refresh, and counts as one second.
 *
 * Slowest first also shortens a single part run with `testConcurrency` above 1: a long group
 * started last would otherwise finish alone after every other worker is idle.
 */
export function partitionTestGroups(
  groups: readonly string[][],
  weights: Readonly<Record<string, number>>,
  count: number
): string[][][] {
  const weightOf = (group: string[]): number => weights[group[0]] ?? 1;
  const ordered = [...groups].sort(
    (a, b) => weightOf(b) - weightOf(a) || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)
  );
  const parts = Array.from({ length: count }, () => ({ total: 0, groups: [] as string[][] }));
  for (const group of ordered) {
    const lightest = parts.reduce((min, part) => (part.total < min.total ? part : min));
    lightest.groups.push(group);
    lightest.total += weightOf(group);
  }
  return parts.map(part => part.groups);
}

/** The shortest group time `test-weights.json` records; a faster group barely moves the split. */
const RECORDED_WEIGHT_SECONDS = 5;

/**
 * The entries of `measured` (first selector to seconds) worth recording: at least
 * `RECORDED_WEIGHT_SECONDS`, for a group that `groups` still has.
 */
export function recordedWeights(
  measured: Readonly<Record<string, number>>,
  groups: readonly string[][]
): Record<string, number> {
  const keys = new Set(groups.map(group => group[0]));
  return Object.fromEntries(
    Object.entries(measured).filter(
      ([selector, seconds]) => seconds >= RECORDED_WEIGHT_SECONDS && keys.has(selector)
    )
  );
}
