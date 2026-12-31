import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_TEST_TIMEOUT_MS } from '@archon/paths/test-utils';
import { TEST_RESULTS_ENV, type TestResults } from './test-results';

/** One transpiler cache for every test process, whatever home a test gives its child. */
export const TEST_TRANSPILER_CACHE = join(
  import.meta.dir,
  '..',
  'node_modules',
  '.cache',
  'bun-transpiler'
);

export function bunTestCommand(selectors: readonly string[]): string[] {
  return ['bun', 'test', '--timeout', String(DEFAULT_TEST_TIMEOUT_MS), ...selectors];
}

const gitConfigFiles: string[] = [];
process.on('exit', () => {
  for (const file of gitConfigFiles) rmSync(file, { force: true });
});

/**
 * A global git config of its own for one test process. Git processes in tests read it, and
 * the product code under test writes it (`git config --global safe.directory`). Shared, it
 * is the operator's real ~/.gitconfig: on a Windows runner a reader that overlaps a writer
 * in a parallel suite fails with "unable to access ... Permission denied" (#2924). It has
 * to be in the environment the test process starts with: on Windows, Bun.spawn children
 * do not inherit a variable the process set after startup, so a preload cannot provide it.
 */
function privateGitConfig(): string {
  const file = join(tmpdir(), `archon-test-gitconfig-${process.pid}-${gitConfigFiles.length}`);
  gitConfigFiles.push(file);
  return file;
}

/** The only command-scoped git config a test process starts with. */
export const NO_AUTO_MAINTENANCE = "'maintenance.auto=false'";

/**
 * Environment for a `bun test` process. Tests never send telemetry: a test that
 * starts a real CLI or engine with a temp `ARCHON_HOME` would otherwise mint a
 * fresh install id per run and report it as a real install. A test that covers
 * telemetry itself re-enables it by setting the variable in its own child env.
 *
 * Bun keeps its runtime transpiler cache under the home directory (`USERPROFILE` on
 * Windows, `HOME` elsewhere), so a test that gives its child a scratch home would start
 * that child cold and have it write a fresh cache into the scratch home. On windows-latest
 * that is measurably slower per spawn and adds small-file writes to the OS disk that
 * already saturates under the parallel suite (#3294). Pinning the path keeps every such
 * child warm; a caller's own setting wins.
 *
 * Git in tests runs with automatic maintenance off. Every commit otherwise starts a detached
 * `git maintenance run --auto`, and from git 2.54 that prunes a `.git/worktrees/<name>` with
 * no `locked` or `gitdir` file yet: the state `git worktree add` is in right after its mkdir,
 * so an add straight after a commit can fail with "could not open .../locked" (#6628). The
 * detached process can also delete lock files while a test copies a fresh repo. It goes in
 * GIT_CONFIG_PARAMETERS, the variable behind `git -c`: unlike a global config file it
 * survives a test pointing GIT_CONFIG_GLOBAL at its own file, and unlike GIT_CONFIG_COUNT it
 * survives a test setting its own count.
 *
 * The harness owns that variable: an inherited value is dropped. Inside an Archon agent node
 * it resets every credential helper and names the run's git-credential-archon, so a test's
 * git child would ignore the test's own helpers and reach the run's real GitHub credential
 * (#7631). A test that needs entries of its own sets them itself.
 *
 * The run's results directory is blanked: a test may start a runner itself, and that runner's
 * deliberate failures must not land in the real run's list. `results` is only for a child that
 * is itself a runner of this run, never for a `bun test` process.
 */
export function bunTestEnv(
  env: NodeJS.ProcessEnv = process.env,
  results?: TestResults
): NodeJS.ProcessEnv {
  return {
    ...env,
    GIT_CONFIG_GLOBAL: privateGitConfig(),
    GIT_CONFIG_PARAMETERS: NO_AUTO_MAINTENANCE,
    ARCHON_TELEMETRY_DISABLED: env.ARCHON_TELEMETRY_DISABLED ?? '1',
    BUN_RUNTIME_TRANSPILER_CACHE_PATH:
      env.BUN_RUNTIME_TRANSPILER_CACHE_PATH ?? TEST_TRANSPILER_CACHE,
    [TEST_RESULTS_ENV]: '',
    ...results?.env,
  };
}
