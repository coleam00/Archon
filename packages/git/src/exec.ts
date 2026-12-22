import { execFile } from 'child_process';
import { engineGitEnv } from './credential-helper-env';
import { gitDeadline, timeLeft } from './git-deadline';
import { type GitRunOptions, toGitFailure } from './git-failure';
import { existsSync } from 'fs';
import { mkdir as fsMkdir } from 'fs/promises';
import { promisify } from 'util';

const promisifiedExecFile = promisify(execFile);

/** The execFile options a call may pass, and its stdin `input`. */
type RunFileOptions = GitRunOptions & { input?: string };
type Output<E extends 'utf8' | 'buffer'> = E extends 'buffer' ? Buffer : string;

/**
 * Common Git-Bash install locations on Windows, scanned in order when
 * `ARCHON_BASH_PATH` is unset. Covers the system-wide installer (also the
 * choco `git.install` target), the 32-bit installer, the user-scope
 * installer, and scoop.
 */
function windowsGitBashCandidates(): string[] {
  const programFiles = process.env.ProgramFiles ?? 'C:\\Program Files';
  const programFilesX86 = process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)';
  const localAppData = process.env.LOCALAPPDATA;
  const userProfile = process.env.USERPROFILE;
  return [
    `${programFiles}\\Git\\bin\\bash.exe`,
    `${programFiles}\\Git\\usr\\bin\\bash.exe`,
    `${programFilesX86}\\Git\\bin\\bash.exe`,
    ...(localAppData ? [`${localAppData}\\Programs\\Git\\bin\\bash.exe`] : []),
    ...(userProfile ? [`${userProfile}\\scoop\\apps\\git\\current\\bin\\bash.exe`] : []),
  ];
}

/**
 * Resolve the bash binary path in a platform-aware way.
 *
 * On Windows, CreateProcess searches System32 BEFORE PATH, so a bare
 * `spawn('bash', ...)` resolves to `C:\Windows\System32\bash.exe` (the WSL
 * launcher). WSL bash has broken `${VAR}` expansion in `-c` mode and uses
 * `/mnt/c/` paths, both of which break workflow bash nodes.
 *
 * Fix: on Windows, scan the common Git-Bash install locations and use the
 * first that exists. `ARCHON_BASH_PATH` overrides for non-standard installs.
 * The override is eagerly validated via `existsSync` so typos surface
 * immediately instead of as an opaque ENOENT inside the first bash-node fire.
 */
export function resolveBashPath(): string {
  const override = process.env.ARCHON_BASH_PATH;
  if (override) {
    if (!existsSync(override)) {
      throw new Error(
        `ARCHON_BASH_PATH points to a path that does not exist: '${override}'. ` +
          'Either unset the env var to fall back to the platform default, or correct the path ' +
          '(on Windows, a common user-scope Git install path is ' +
          "'%LOCALAPPDATA%\\Programs\\Git\\bin\\bash.exe')."
      );
    }
    return override;
  }
  if (process.platform === 'win32') {
    for (const candidate of windowsGitBashCandidates()) {
      if (existsSync(candidate)) return candidate;
    }
    // No candidate exists (Git for Windows not installed, or installed
    // somewhere unusual). Intentional fallback: return the canonical default
    // rather than throwing here, so the exec-site error message names a
    // concrete path alongside the ARCHON_BASH_PATH hint.
    return `${process.env.ProgramFiles ?? 'C:\\Program Files'}\\Git\\bin\\bash.exe`;
  }
  return 'bash';
}

/**
 * Wrapper around child_process.execFile for test mockability.
 *
 * `windowsHide` DEFAULTS TO TRUE, and that default is the whole point of it living
 * here rather than at the call sites.
 *
 * A detached workflow run (`--detach`) is spawned with `detached: true`, which on
 * Windows means DETACHED_PROCESS: the run owner has NO console at all. Every console
 * program it then launches -- git above all, but also `uv`, `bun` and bash nodes --
 * is therefore given a BRAND NEW console by the OS. When Windows Terminal is the
 * default console host, "a new console" is a real terminal window that opens on the
 * user's desktop, takes focus, and closes a second later.
 *
 * Archon calls git several times per node (the `mutates_checkout` status snapshot,
 * worktree plumbing), so an unattended factory loop flashed a window every few
 * seconds for hours. CREATE_NO_WINDOW -- which is what `windowsHide` sets -- gives
 * the child a console it can still write to, with no window attached.
 *
 * It is a DEFAULT rather than a hard-coded true so a caller that genuinely needs a
 * visible console (an interactive prompt) can still opt out by passing false.
 *
 * Every engine git process starts here (`scripts/check-git-exec.ts` refuses one started
 * elsewhere), so this is where a git call gets its bound: the caller's `timeout`, else
 * `GIT_TIMEOUT_MS` (see git-timeouts.ts). Running past it fails as a `GitFailure` of kind
 * `timeout` that names the command, the checkout and the bound.
 */
export function execFileAsync(
  cmd: string,
  args: string[],
  options?: RunFileOptions
): Promise<{ stdout: string; stderr: string }> {
  return runFile(cmd, args, options ?? {}, 'utf8');
}

/**
 * {@link execFileAsync} for output that is not text (blobs, NUL-separated paths): stdout and
 * stderr come back as bytes. A failure is the same `GitFailure`, with git's stderr as text;
 * its `cause` keeps stdout as bytes.
 */
export function execFileBytes(
  cmd: string,
  args: string[],
  options?: RunFileOptions
): Promise<{ stdout: Buffer; stderr: Buffer }> {
  return runFile(cmd, args, options ?? {}, 'buffer');
}

async function runFile<E extends 'utf8' | 'buffer'>(
  cmd: string,
  args: string[],
  options: RunFileOptions,
  encoding: E
): Promise<{ stdout: Output<E>; stderr: Output<E> }> {
  const { input, ...callerOptions } = options;
  // A git call always runs under a deadline: the caller's bound, else the default. The
  // credential-helper probe, the command and the inspection of its failure share it.
  const deadline = cmd === 'git' ? gitDeadline(callerOptions.timeout) : undefined;
  const execOptions = deadline
    ? {
        ...callerOptions,
        env: await engineGitEnv(args, { ...callerOptions, deadline }),
        timeout: await timeLeft(deadline, args, callerOptions),
      }
    : callerOptions;
  const pending = promisifiedExecFile(cmd, args, { windowsHide: true, ...execOptions, encoding });
  let inputError: Error | undefined;
  if (input !== undefined) {
    pending.child.stdin?.on('error', error => {
      inputError = error;
    });
    pending.child.stdin?.end(input);
  }
  const result = await pending.catch(async (cause: unknown) => {
    if (cause instanceof TypeError || cause instanceof RangeError) throw cause;
    if (!deadline) throw cause;
    // A byte-mode failure still reports git's stderr as text; stdout stays bytes on the cause.
    if (cause instanceof Error && 'stderr' in cause && Buffer.isBuffer(cause.stderr))
      cause.stderr = cause.stderr.toString('utf8');
    throw await toGitFailure(cause, args, execOptions, deadline);
  });
  if (inputError) throw Object.assign(inputError, { stdout: result.stdout, stderr: result.stderr });
  // The explicit `encoding` makes execFile return exactly this type for both fields.
  return { stdout: result.stdout as Output<E>, stderr: result.stderr as Output<E> };
}

/** Wrapper around fs.mkdir for test mockability */
export async function mkdirAsync(path: string, options?: { recursive?: boolean }): Promise<void> {
  await fsMkdir(path, options);
}
