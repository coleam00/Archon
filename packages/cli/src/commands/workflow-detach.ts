import { getArchonHome, BUNDLED_IS_BINARY } from '@archon/paths';
import { dirname, join } from 'node:path';
import { mkdirSync, openSync, closeSync, readFileSync, writeSync } from 'node:fs';
import { spawn, type ChildProcess } from 'node:child_process';
import { detachedChildEnv } from '../utils/detached-run-control';
import { RUN_JOB_ESCAPE_BUN_CONFIG_ARG } from '../utils/run-job-escape';
import { getLog } from './workflow-shared';
import {
  DETACHED_RESUME_RECEIPT_ENV,
  DETACHED_RESUME_RECEIPT_FD,
  waitForDetachedResumeReceipt,
} from '../utils/detached-resume-receipt';
import type { RunOperationDeps } from '@archon/core/operations/run-operations';
import type { RunContinuation } from '@archon/core/operations/run-resume-refusal';

const DETACHED_LOG_TAIL_MAX_CHARS = 4_000;
const DETACHED_LOG_TAIL_MAX_LINES = 40;

function readDetachedLogTail(path: string): string | null {
  try {
    const content = readFileSync(path, 'utf8');
    const lines = content.slice(-DETACHED_LOG_TAIL_MAX_CHARS).split('\n');
    const tail = lines.slice(-DETACHED_LOG_TAIL_MAX_LINES).join('\n').trim();
    return tail.length > 0 ? tail : null;
  } catch {
    return null;
  }
}

function detachedStartupExitError(
  code: number | null,
  signal: NodeJS.Signals | null,
  logPath: string | null
): Error {
  const reason = code === null ? `signal ${signal ?? 'unknown'}` : `exit code ${String(code)}`;
  const tail = logPath ? readDetachedLogTail(logPath) : null;
  const diagnostic = tail ? `\n\nChild output (${logPath}):\n${tail}` : '';
  return new Error(`Detached workflow child exited during startup with ${reason}.${diagnostic}`);
}

/**
 * Build the argv for the detached re-invoke. Pure (no spawn / no process reads)
 * so both the dev (bun + entry script) and compiled-binary (execPath only)
 * branches are unit-testable — the binary branch is otherwise unreachable in
 * tests because `BUNDLED_IS_BINARY` is a module-level const. Appends `--cwd <cwd>`
 * (last-wins) plus any extra flags.
 */
export function buildDetachedRunCmd(
  isBinary: boolean,
  execPath: string,
  argv: string[],
  cwd: string,
  extraArgs: string[],
  execArgv: readonly string[] = []
): string[] {
  // The escape broker disables project startup hooks with an explicit Bun config.
  // Keep only that cwd-independent config; caller config paths belong to the launch cwd.
  const baseCmd = isBinary
    ? [execPath]
    : [execPath, ...execArgv.filter(arg => arg === RUN_JOB_ESCAPE_BUN_CONFIG_ARG), argv[1]];
  // User args always start at argv[2] in BOTH modes. A Bun single-file
  // executable does have an argv[1] — the virtual entry path
  // (`/$bunfs/root/<name>`, `B:/~BUN/root/<name>.exe` on Windows) — so slicing
  // from 1 in binary mode leaked that path in as the child's first token and
  // the child died with `Unknown command: B:/~BUN/root/archon-...exe` (#2248).
  // cli.ts's own parser reads `process.argv.slice(2)` unconditionally, which is
  // the contract this must match.
  // --cwd is appended after them (parseArgs last-wins) so the child resolves the same
  // absolute working dir regardless of any relative --cwd the caller passed.
  return [...baseCmd, ...argv.slice(2), '--cwd', cwd, ...extraArgs];
}

function closeDetachedRunLog(logFd: number | undefined): void {
  if (logFd !== undefined) {
    try {
      closeSync(logFd);
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'EBADF') return;
      getLog().warn({ err: error }, 'cli.detached_run_log_close_failed');
    }
  }
}

/** Where a detached run's owner process writes its stdout and stderr. */
export function detachedRunLogPath(archonHome: string, conversationId: string): string {
  return join(archonHome, 'logs', `detached-run-${conversationId}.log`);
}

function openDetachedRunLog(conversationId: string) {
  let logPath: string | null = null;
  let logFd: number | undefined;
  try {
    logPath = detachedRunLogPath(getArchonHome(), conversationId);
    mkdirSync(dirname(logPath), { recursive: true });
    logFd = openSync(logPath, 'a');
    writeSync(
      logFd,
      `\n--- detached workflow invocation: ${conversationId} at ${new Date().toISOString()} ---\n`
    );
  } catch (error) {
    closeDetachedRunLog(logFd);
    getLog().warn({ err: error as Error }, 'cli.detached_run_log_open_failed');
    logPath = null;
    logFd = undefined;
  }
  return { logPath, logFd };
}

async function confirmDetachedResume(
  child: ChildProcess,
  logPath: string | null
): Promise<RunContinuation> {
  const pipe = child.stdio[DETACHED_RESUME_RECEIPT_FD];
  if (!pipe || !('readable' in pipe)) {
    child.unref();
    throw new Error('Detached resume acceptance pipe was not created.');
  }
  try {
    return await waitForDetachedResumeReceipt(child, pipe, (code, signal) =>
      detachedStartupExitError(code, signal, null)
    );
  } catch (error) {
    const tail = logPath ? readDetachedLogTail(logPath) : null;
    throw new Error(
      `Detached resume acceptance was not confirmed. ${error instanceof Error ? error.message : String(error)}` +
        (logPath ? `\nChild output (${logPath}):\n${tail ?? '(no output recorded)'}` : ''),
      { cause: error }
    );
  }
}

/**
 * Continue an admitted resume in a detached owner process, the CLI's `continueRun`: the child
 * (`workflow run --internal-resume-run <id>`, `continueResumedRun`) owns all state mutation and
 * execution in its own process group, so killing the shell that launched it cannot strand the
 * run mid-resume. This resolves with the child's receipt: `ok` once the engine admitted the
 * run, or the refusal the child met first.
 *
 * The child is named by run id, never by this process's argv: an item target was resolved
 * here, and the child must not select again. It is spawned in the command's `cwd`, never the
 * run's working path: a container run's working path is a distro path the host cannot spawn in.
 * The child reads nothing from that directory, and the CLI's project gate skips it, so a
 * resume works from any directory.
 */
export function cliContinueRun(cwd: string): RunOperationDeps['continueRun'] {
  return async run => {
    const argv = [process.argv[0], process.argv[1], 'workflow', 'run'];
    const cmd = buildDetachedRunCmd(
      BUNDLED_IS_BINARY,
      process.execPath,
      argv,
      cwd,
      ['--internal-resume-run', run.id],
      process.execArgv
    );
    return spawnDetachedOwner(
      cmd,
      cwd,
      run.id,
      { [DETACHED_RESUME_RECEIPT_ENV]: '1' },
      confirmDetachedResume
    );
  };
}

/**
 * Spawn `cmd` as a detached run owner with `env` on top of this process's, its output in a
 * log of its own, and resolve with what `started` makes of the child once it is spawned. A
 * receipt pipe is opened when `env` asks the child for one.
 */
async function spawnDetachedOwner<T>(
  cmd: string[],
  cwd: string,
  conversationId: string,
  env: NodeJS.ProcessEnv,
  started: (child: ChildProcess, logPath: string | null) => Promise<T>
): Promise<T> {
  const { logPath, logFd } = openDetachedRunLog(conversationId);
  const receipt = env[DETACHED_RESUME_RECEIPT_ENV] === '1';

  try {
    // Node's spawn with `detached: true` puts the child in its own process
    // group so it survives the parent's exit. Bun.spawn + unref() does NOT
    // detach on Windows — the child was killed ~1s in (at worktree_creating)
    // when the launching shell/console tore down. `detached: true` is the
    // standard fix, also used by setup-spawn.ts's trySpawn(); if a kill-on-close Job
    // Object wrapper ever defeats it, a `start /b` breakaway fallback is the
    // next step. `windowsHide` keeps the child headless.
    const child = spawn(cmd[0], cmd.slice(1), {
      cwd,
      env: {
        ...detachedChildEnv(true),
        ...env,
      },
      stdio: [
        'ignore',
        logFd ?? 'ignore',
        logFd ?? 'ignore',
        ...(receipt ? ['pipe' as const] : []),
      ],
      detached: true,
      windowsHide: true,
    });
    // Unlike Bun.spawn, Node's spawn does NOT throw synchronously on a bad
    // executable or cwd — the failure arrives as an async 'error' event, which
    // would crash the CLI as an uncaught exception without this listener.
    child.on('error', (error: Error) => {
      getLog().error(
        { err: error, execPath: cmd[0], conversationId },
        'cli.detached_run_spawn_failed'
      );
    });
    // pid is set synchronously iff the OS-level spawn succeeded (same check as
    // setup-spawn.ts's trySpawn) — fail fast instead of acking a run that never started.
    if (child.pid === undefined) {
      throw new Error(`Failed to start detached workflow child (executable: ${cmd[0]})`);
    }
    return await started(child, logPath);
  } finally {
    // The child inherits its own dup of the log fd; close the parent's copy so a
    // synchronous spawn failure (bad execPath, invalid cwd) doesn't leak it.
    closeDetachedRunLog(logFd);
  }
}
