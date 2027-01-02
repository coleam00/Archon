/**
 * How a failed git process becomes a {@link GitFailure}: its credentials masked, then its
 * kind classified. Every git process the package starts fails through here. This module must
 * not import `./exec` or `./credential-helper-env`: both use it, and exec.ts imports
 * credential-helper-env.ts.
 */
import { realpath, stat } from 'node:fs/promises';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { redactCredentialText } from '@archon/paths/credential-redaction';
import { maskRemoteCredentials } from '@archon/paths/git-remote';
import { isMissingPathError } from '@archon/paths/missing-path';
import { shellWord } from '@archon/paths/shell-word';
import { GitFailure, type GitFailureKind } from './errors';
import type { GitDeadline } from './git-deadline';
import { packTableIsStale } from './pack-table';
import { execFile } from 'child_process';
import { promisify } from 'util';

const promisifiedExecFile = promisify(execFile);

/** The execFile options a git call runs with; classification reads and reuses them. */
export interface GitRunOptions {
  timeout?: number;
  cwd?: string;
  maxBuffer?: number;
  env?: NodeJS.ProcessEnv;
  windowsHide?: boolean;
  killSignal?: NodeJS.Signals;
  /** Ends the process early. The caller reads `signal.aborted`; the failure is unclassified. */
  signal?: AbortSignal;
}

/**
 * The directory a git call runs in: its `-C` options before the subcommand, taken in turn
 * from `cwd` as git takes them, else `cwd`. Undefined when the call names neither and so runs
 * in the process's own directory.
 */
export function gitCallDirectory(args: readonly string[], cwd?: string): string | undefined {
  let dir = cwd;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '-C') {
      const next = args[++i];
      dir = dir === undefined ? next : resolve(dir, next);
    } else if (arg === '-c') i++;
    else if (!arg.startsWith('-')) break;
  }
  return dir;
}

async function isMissingPath(path: string): Promise<boolean> {
  try {
    await stat(path);
    return false;
  } catch (error) {
    if (isMissingPathError(error)) return true;
    throw error;
  }
}

/**
 * Whether Git's own discovery from `path` would reach a `.git` entry or a bare
 * repository. The walk stops where Git's does: before entering a
 * `GIT_CEILING_DIRECTORIES` entry, and at a filesystem boundary unless
 * `GIT_DISCOVERY_ACROSS_FILESYSTEM` is set. A marker beyond either is not one
 * Git saw, so it must not turn absence into a repository failure.
 */
async function hasRepositoryMarker(path: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  const ceilings = new Set(
    await Promise.all(
      (env.GIT_CEILING_DIRECTORIES ?? '')
        .split(delimiter)
        .filter(entry => isAbsolute(entry))
        .map(entry => realpath(entry).catch(() => entry))
    )
  );
  const acrossFilesystems = ['1', 'true', 'yes', 'on'].includes(
    (env.GIT_DISCOVERY_ACROSS_FILESYSTEM ?? '').toLowerCase()
  );
  let current = await realpath(path);
  const device = (await stat(current)).dev;
  while (true) {
    if (await hasRepositoryMarkerAt(current)) return true;
    const parent = dirname(current);
    if (parent === current || ceilings.has(parent)) return false;
    if (!acrossFilesystems && (await stat(parent)).dev !== device) return false;
    current = parent;
  }
}

async function hasRepositoryMarkerAt(path: string): Promise<boolean> {
  for (const marker of ['.git', 'HEAD']) {
    try {
      const entry = await stat(join(path, marker));
      if (marker === '.git') return true;
      if (entry.isFile() && (await stat(join(path, 'objects'))).isDirectory()) return true;
    } catch (error) {
      if (!isMissingPathError(error)) throw error;
    }
  }
  return false;
}

async function classifyGitFailure(
  cause: unknown,
  args: readonly string[],
  options: GitRunOptions,
  deadline: GitDeadline
): Promise<GitFailureKind> {
  let kind: GitFailureKind = 'unclassified';
  if (
    cause instanceof Error &&
    'killed' in cause &&
    cause.killed === true &&
    'code' in cause &&
    cause.code === null &&
    options.timeout
  )
    kind = 'timeout';
  const path = gitCallDirectory(args, options.cwd);
  const env = options.env ?? process.env;
  // The inspection runs under what is left of the call's deadline; with nothing left the
  // evidence stays unclassified.
  const left = Math.floor(deadline.at - performance.now());
  if (
    path &&
    left > 0 &&
    cause instanceof Error &&
    'code' in cause &&
    (cause.code === 128 || cause.code === 'ENOENT') &&
    !env.GIT_DIR
  ) {
    try {
      // A vanished start path fails `-C` with exit 128 and `cwd` with a spawn
      // ENOENT; either way no repository is there.
      if (await isMissingPath(path)) kind = 'not_repository';
      else if (cause.code === 128 && !(await hasRepositoryMarker(path, env))) {
        // Repository discovery also exits 128 for invalid configuration. Verify
        // Git can load its configuration before treating absence as the cause.
        await promisifiedExecFile('git', ['-C', path, 'config', '--list', '--name-only'], {
          windowsHide: true,
          ...options,
          timeout: left,
        });
        kind = 'not_repository';
      }
    } catch {
      // Failed inspection leaves the original Git evidence unclassified.
    }
  }
  return kind;
}

/**
 * Mask credentials in a failed git command before anything can log, return or wrap it:
 * its message repeats the command line, and git and ssh repeat the address and may echo
 * a token Archon registered or holds in its env.
 */
function maskGitFailure(cause: unknown, args: readonly string[]): void {
  if (!(cause instanceof Error)) return;
  const addresses = args.filter(arg => maskRemoteCredentials(arg) !== arg);
  const fields: Error & { stderr?: unknown; stdout?: unknown; cmd?: unknown } = cause;
  for (const key of ['message', 'stack', 'stderr', 'stdout', 'cmd'] as const) {
    const value = fields[key];
    if (typeof value === 'string') fields[key] = redactCredentialText(value, { addresses });
  }
}

/**
 * The masked, classified {@link GitFailure} for a git process that failed with `cause`, part
 * of a call running under `deadline`.
 */
export async function toGitFailure(
  cause: unknown,
  args: readonly string[],
  options: GitRunOptions,
  deadline: GitDeadline
): Promise<GitFailure> {
  maskGitFailure(cause, args);
  const detail = cause instanceof Error ? cause.message : String(cause);
  const kind = await classifyGitFailure(cause, args, options, deadline);
  const dir = gitCallDirectory(args, options.cwd);
  // A call that failed without a word is an answer, such as an unset config key.
  const said = cause instanceof Error && 'stderr' in cause && Boolean(cause.stderr);
  let report: string | undefined;
  if (kind === 'timeout') report = timeoutReport(args, options, deadline);
  else if (kind === 'unclassified' && said && dir !== undefined)
    report = await stalePackTableReport(dir, options.env, deadline);
  return new GitFailure(kind, report === undefined ? detail : `${detail}\n${report}`, cause);
}

/**
 * What to do about the clone at `dir` when its pack table names packs that are gone: git before
 * 2.56 then misses objects that are there, and its own message reads like a damaged repository. Undefined
 * when the table is sound. A failed call gets this in its message only, never as its kind: it
 * may have failed for another reason.
 */
export async function stalePackTableReport(
  dir: string,
  env: NodeJS.ProcessEnv | undefined,
  deadline: GitDeadline
): Promise<string | undefined> {
  const left = Math.floor(deadline.at - performance.now());
  if (left <= 0) return undefined;
  try {
    // The worktrees of a clone share one table, so git says where it is.
    const { stdout } = await promisifiedExecFile(
      'git',
      [
        ...['-C', dir, 'rev-parse', '--path-format=absolute'],
        ...['--git-path', 'objects/pack/multi-pack-index'],
      ],
      { windowsHide: true, env, timeout: left }
    );
    const table = stdout.replace(/\r?\n$/, '');
    if (!(await packTableIsStale(table))) return undefined;
    // Git writes the table read-only, which Remove-Item refuses without -Force.
    const remove =
      process.platform === 'win32'
        ? `Remove-Item -Force -LiteralPath ${shellWord(table)}`
        : `rm -f ${shellWord(table)}`;
    return (
      "Git's pack table (multi-pack-index) in this clone names packs that are gone. Git before " +
      `2.56 then does not find objects that are there. Delete the table with \`${remove}\`, then start again. ` +
      'Git reads the packs without it.'
    );
  } catch {
    // Failed inspection leaves git's own message as it is.
    return undefined;
  }
}

/**
 * A killed process's message is only "Command failed: <command>", which reads as a git error:
 * say it was stopped at the call's bound (not the slice left for this process), and name the
 * checkout when the command line does not.
 */
function timeoutReport(
  args: readonly string[],
  options: GitRunOptions,
  deadline: GitDeadline
): string {
  const report = `timed out after ${String(deadline.bound)} ms`;
  return gitCallDirectory(args) === undefined && options.cwd
    ? `${report} in ${options.cwd}`
    : report;
}
