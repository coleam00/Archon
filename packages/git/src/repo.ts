import { GitFailure, RemoteUnreadableError } from './errors';
import { gitCredentialOptions, sanitizeGitError } from './credentials';
import { inspectRemoteBranch, ConfiguredBaseBranchNotFoundError } from './remote-branches';
import { existsSync } from 'fs';
import { readdir } from 'fs/promises';
import { join } from 'path';
import { createLogger } from '@archon/paths';
import { execFileAsync } from './exec';
import { fetchWithRetry } from './fetch';
import { GIT_CLONE_TIMEOUT_MS } from './git-timeouts';
import { waitOutGitLocks } from './lock-wait';
import { PREVIOUS_REMOTE } from './remote-urls';
import { getCurrentBranchStrict, getDefaultBranch } from './branch';
import { isMaskedRemote, maskRemoteCredentials, parseGitRemote } from '@archon/paths/git-remote';
import type {
  RepoPath,
  BranchName,
  GitResult,
  WorkspaceSyncResult,
  WorkspaceSyncMode,
  WorkspaceSyncState,
  WorktreePath,
} from './types';
import { toRepoPath } from './types';

/** Lazy-initialized logger (deferred so test mocks can intercept createLogger) */
let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('git');
  return cachedLog;
}

/**
 * Fetch `branch` into its remote-tracking ref, and probe the remote when the fetch fails: one
 * that does not have the branch throws the typed `ConfiguredBaseBranchNotFoundError`, and one
 * that cannot be read a `RemoteUnreadableError` with the fetch's own message and kind. Any
 * other failure propagates as it is.
 */
export async function fetchBranch(
  repoPath: RepoPath,
  remote: string,
  branch: BranchName,
  options: { timeout?: number; env?: NodeJS.ProcessEnv } = {}
): Promise<void> {
  try {
    // Name the destination: a bare branch updates `<remote>/<branch>` only when the remote's
    // fetch refspec covers it, which a single-branch clone's does not for any other branch.
    await fetchWithRetry(
      repoPath,
      [remote, `+refs/heads/${branch}:refs/remotes/${remote}/${branch}`],
      options
    );
  } catch (error) {
    const inspection = await inspectRemoteBranch(
      { kind: 'local', repoPath, remote, env: options.env },
      branch
    ).catch((inspectionError: unknown) => {
      getLog().warn(
        { err: inspectionError, repoPath, remote },
        'workspace.fetch_failure_inspection_failed'
      );
      return null;
    });
    if (inspection?.status === 'available' && !inspection.exists)
      throw new ConfiguredBaseBranchNotFoundError(branch, remote, undefined, { cause: error });
    if (inspection?.status === 'unavailable' && error instanceof GitFailure)
      throw new RemoteUnreadableError(error.kind, error.message, error);
    throw error;
  }
}

/**
 * Find the root of the git repository containing the given path
 * Returns null if not in a git repository
 */
export async function findRepoRoot(startPath: string): Promise<RepoPath | null> {
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['-C', startPath, 'rev-parse', '--show-toplevel'],
      {
        timeout: 10000,
      }
    );
    return toRepoPath(stdout.trim());
  } catch (error) {
    const err = error as Error & { stderr?: string };
    const missing = !existsSync(startPath);
    // A missing start path also reads as no repository; callers rely on this
    // function to refuse it rather than treat it as a folder. That refusal is
    // expected, so only a failure on an existing path is logged as unexpected.
    if (error instanceof GitFailure && error.kind === 'not_repository' && !missing) return null;
    if (!missing) getLog().error({ startPath, err, stderr: err.stderr }, 'find_repo_root_failed');
    throw new Error(`Failed to find repo root for ${startPath}: ${err.message}`, { cause: error });
  }
}

/**
 * List the immediate child directories of `rootPath` that are themselves git
 * repositories (contain a `.git` directory or file). One level only — no
 * recursion. Used to surface the contained repos of a folder project (a
 * multi-repo root). Returns the child names (basenames), sorted.
 *
 * Never throws: returns [] if `rootPath` can't be read (missing, not a
 * directory, permission denied) — the caller treats "no child repos" and
 * "unreadable root" identically.
 */
export async function listChildRepos(rootPath: string): Promise<string[]> {
  let names: string[];
  try {
    names = await readdir(rootPath);
  } catch (error) {
    // An unreadable/missing root is an anomaly for a registered folder project —
    // log at warn (not debug) so it's visible, then return [] (callers treat
    // "no child repos" and "unreadable root" the same, but the log distinguishes).
    getLog().warn({ rootPath, err: error as Error }, 'git.child_repos_read_failed');
    return [];
  }
  // existsSync follows symlinks and matches both a `.git` directory (normal
  // clone) and a `.git` file (worktree/submodule pointer).
  return names.filter(name => existsSync(join(rootPath, name, '.git'))).sort();
}

/**
 * Which remote a repository's work reads from when none is configured: `origin` when it
 * exists (standard Git convention), else the sole remote; `none` when it has no remote, and
 * `ambiguous` when several non-origin remotes leave the choice to `worktree.remote`.
 * Git errors (not a repo, permission denied) propagate.
 */
export type RemoteChoice =
  | { kind: 'remote'; name: string }
  | { kind: 'none' }
  | { kind: 'ambiguous'; remotes: string[] };

export async function chooseRemote(repoPath: RepoPath): Promise<RemoteChoice> {
  const { stdout } = await execFileAsync('git', ['-C', repoPath, 'remote'], { timeout: 10000 });
  // Split on LF or CRLF (Windows git) and trim each entry defensively
  const listed = stdout
    .split(/\r?\n/)
    .map(r => r.trim())
    .filter(r => r.length > 0);
  // Counting the remote a follow holds for a moment would make a sole other remote ambiguous.
  const remotes = listed.length === 1 ? listed : listed.filter(r => r !== PREVIOUS_REMOTE);
  if (remotes.length === 0) return { kind: 'none' };
  if (remotes.includes('origin')) return { kind: 'remote', name: 'origin' };
  if (remotes.length === 1) return { kind: 'remote', name: remotes[0] };
  return { kind: 'ambiguous', remotes };
}

/**
 * The default remote's name, or null when `chooseRemote` finds none or an ambiguous set.
 * Callers can override via `worktree.remote` in `.archon/config.yaml`.
 */
export async function getDefaultRemote(repoPath: RepoPath): Promise<string | null> {
  const choice = await chooseRemote(repoPath);
  return choice.kind === 'remote' ? choice.name : null;
}

/**
 * Sync workspace with its remote.
 * Fetches the base branch from the remote, then updates local state according to mode.
 *
 * Modes:
 * - fast-forward (default): fetch, classify state, and fast-forward only when safe.
 * - fetch-only: fetch and classify without touching the working tree.
 * - reset: fetch and hard-reset to <remote>/<branch>. This is destructive and must be
 *   requested explicitly by callers that own the checkout.
 *
 * Branch resolution:
 * - If baseBranch is provided: Uses that branch (from config). Fails with actionable
 *   error if the branch doesn't exist - no silent fallback.
 * - If baseBranch is omitted: Auto-detects the default branch via git.
 *
 * @param workspacePath - Path to the workspace (canonical repo, not worktree)
 * @param baseBranch - Optional base branch name (e.g., 'main', 'develop'). If omitted, auto-detects default branch
 * @param options - Optional settings:
 *   - `mode`: sync mode. Defaults to non-destructive fast-forward.
 *   - `remote` (default 'origin'): git remote name to fetch from.
 * @returns Branch used plus whether sync was performed
 * @throws Error with actionable message if configured branch doesn't exist
 */
export async function syncWorkspace(
  workspacePath: RepoPath,
  baseBranch?: BranchName,
  options?: {
    mode?: WorkspaceSyncMode;
    remote?: string;
    /**
     * What every remote read (default-branch detection, the fetch) authenticates with; this
     * process's env when unset.
     */
    env?: NodeJS.ProcessEnv;
  }
): Promise<WorkspaceSyncResult> {
  const mode = options?.mode ?? 'fast-forward';
  const remote = options?.remote ?? 'origin';
  const branchToSync = baseBranch ?? (await getDefaultBranch(workspacePath, remote, options?.env));

  await fetchWorkspaceBranch(workspacePath, branchToSync, remote, baseBranch, options?.env);

  let previousHead: string;
  if (mode !== 'reset') {
    const { state, head } = await classifyWorkspaceState(workspacePath, branchToSync, remote);
    previousHead = head;

    if (mode === 'fetch-only' || state !== 'behind') {
      return unchangedSyncResult(branchToSync, mode, state, previousHead);
    }

    const currentBranch = await getCurrentBranchStrict(workspacePath);
    if (currentBranch !== branchToSync) {
      return unchangedSyncResult(branchToSync, mode, state, previousHead);
    }

    try {
      await execFileAsync(
        'git',
        ['-C', workspacePath, 'merge', '--ff-only', `${remote}/${branchToSync}`],
        {
          timeout: 30000,
        }
      );
    } catch (error) {
      const err = error as Error;
      throw new Error(`Fast-forward to ${remote}/${branchToSync} failed: ${err.message}`, {
        cause: err,
      });
    }
  } else {
    previousHead = await readShortSha(workspacePath, 'HEAD');
    // Hard-reset local working tree to match the remote — only safe for Archon-managed
    // clones, never for a user's local working directory. Two runs starting on one
    // project reset the same clone at once; the second waits for the first's index lock.
    try {
      await waitOutGitLocks(
        () =>
          execFileAsync(
            'git',
            ['-C', workspacePath, 'reset', '--hard', `${remote}/${branchToSync}`],
            {
              timeout: 30000,
            }
          ),
        { event: 'workspace_sync_reset', path: workspacePath }
      );
    } catch (error) {
      const err = error as Error;
      throw new Error(`Reset to ${remote}/${branchToSync} failed: ${err.message}`, { cause: err });
    }
  }

  const newHead = await readShortSha(workspacePath, 'HEAD');

  return {
    branch: branchToSync,
    synced: true,
    mode,
    state: 'in_sync',
    previousHead,
    newHead,
    updated: previousHead !== newHead && previousHead !== '',
  };
}

async function fetchWorkspaceBranch(
  workspacePath: RepoPath,
  branchToSync: BranchName,
  remote: string,
  baseBranch: BranchName | undefined,
  env: NodeJS.ProcessEnv | undefined
): Promise<void> {
  try {
    await fetchBranch(workspacePath, remote, branchToSync, { timeout: 60000, env });
  } catch (error) {
    const err = error as Error;
    // Only a configured base is reported as a missing base branch; a default branch that
    // cannot be fetched is an ordinary sync failure.
    if (baseBranch && error instanceof ConfiguredBaseBranchNotFoundError) throw error;
    throw new Error(`Sync fetch from ${remote}/${branchToSync} failed: ${err.message}`, {
      cause: error,
    });
  }
}

function unchangedSyncResult(
  branch: BranchName,
  mode: WorkspaceSyncMode,
  state: WorkspaceSyncState,
  head: string
): WorkspaceSyncResult {
  return {
    branch,
    synced: true,
    mode,
    state,
    previousHead: head,
    newHead: head,
    updated: false,
  };
}

async function readShortSha(workspacePath: RepoPath, ref: string): Promise<string> {
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['-C', workspacePath, 'rev-parse', '--short=8', ref],
      { timeout: 10000 }
    );
    return stdout.trim();
  } catch (error) {
    getLog().warn({ err: error as Error, workspacePath, ref }, 'workspace.short_sha_read_failed');
    return '';
  }
}

async function readSha(workspacePath: RepoPath, ref: string): Promise<string> {
  const { stdout } = await execFileAsync('git', ['-C', workspacePath, 'rev-parse', ref], {
    timeout: 10000,
  });
  return stdout.trim();
}

async function hasTrackedModifications(workspacePath: RepoPath): Promise<boolean> {
  const { stdout } = await execFileAsync(
    'git',
    ['-C', workspacePath, 'status', '--porcelain', '--untracked-files=no'],
    { timeout: 10000 }
  );
  return stdout.trim().length > 0;
}

async function isAncestor(
  workspacePath: RepoPath,
  ancestor: string,
  descendant: string
): Promise<boolean> {
  try {
    await execFileAsync(
      'git',
      ['-C', workspacePath, 'merge-base', '--is-ancestor', ancestor, descendant],
      { timeout: 10000 }
    );
    return true;
  } catch (error) {
    const err = error as Error & { code?: number | string; exitCode?: number; stderr?: string };
    const exitCode = err.exitCode ?? err.code;
    if (exitCode === 1 || exitCode === '1') {
      return false;
    }
    getLog().error(
      { err, workspacePath, ancestor, descendant, stderr: err.stderr },
      'workspace.merge_base_check_failed'
    );
    throw new Error(`Failed to compare git ancestry in ${workspacePath}: ${err.message}`, {
      cause: error,
    });
  }
}

/**
 * The commit where `a` and `b` meet in the repository at `cwd`, or null when they share no
 * history, which git says by exit 1. Any other failure throws: git did not answer.
 */
export async function mergeBase(
  cwd: RepoPath | WorktreePath,
  a: string,
  b: string
): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('git', ['-C', cwd, 'merge-base', a, b]);
    return stdout.trim();
  } catch (error) {
    if (error instanceof GitFailure && error.code === 1) return null;
    throw error;
  }
}

/**
 * The checkout's state against the remote branch, with its HEAD as eight hex digits, read
 * once. A dirty checkout's HEAD may be unborn, so it reads as '' there rather than failing.
 */
async function classifyWorkspaceState(
  workspacePath: RepoPath,
  branchToSync: BranchName,
  remote = 'origin'
): Promise<{ state: WorkspaceSyncState; head: string }> {
  if (await hasTrackedModifications(workspacePath)) {
    return { state: 'dirty', head: await readShortSha(workspacePath, 'HEAD') };
  }

  const localSha = await readSha(workspacePath, 'HEAD');
  const remoteRef = `${remote}/${branchToSync}`;
  const remoteSha = await readSha(workspacePath, remoteRef);
  const head = localSha.slice(0, 8);

  if (localSha === remoteSha) {
    return { state: 'in_sync', head };
  }
  if (await isAncestor(workspacePath, localSha, remoteSha)) {
    return { state: 'behind', head };
  }
  if (await isAncestor(workspacePath, remoteSha, localSha)) {
    return { state: 'ahead', head };
  }
  return { state: 'diverged', head };
}

/**
 * Clone a repository to a target path.
 * Uses execFileAsync (no shell interpolation) for safety.
 *
 * @param url - Repository URL (e.g., https://github.com/owner/repo.git)
 * @param targetPath - Local path to clone into
 * @param options - Optional request-scoped HTTP credentials
 * @returns GitResult<void>
 */
export interface CloneCredentials {
  username: string;
  password: string;
}

export interface CloneRepositoryOptions {
  credentials?: CloneCredentials;
}

function normalizeCloneSource(url: string): string {
  if (url.startsWith('/') || url.startsWith('~') || url.startsWith('.')) return url;

  // A `git@` remote is cloned over HTTPS, where forge credentials apply. Any other
  // SSH user is a deliberate login, so that remote stays SSH.
  const parsed = parseGitRemote(url);
  if (
    parsed.kind === 'git' &&
    parsed.remote.form === 'scp' &&
    parsed.remote.sshUser !== undefined
  ) {
    const { sshUser, host, path } = parsed.remote;
    return sshUser === 'git' ? `https://${host}/${path}` : url;
  }

  const firstSlash = url.indexOf('/');
  if (firstSlash <= 0 || url.includes('://')) return url;

  const authority = url.slice(0, firstSlash);
  const isBareHost =
    authority === 'localhost' ||
    authority.includes('.') ||
    /^[^:]+:\d+$/.test(authority) ||
    /^\[[^\]]+\](?::\d+)?$/.test(authority);
  return isBareHost ? `https://${url}` : url;
}

export function validateCloneUrl(
  url: string
): { ok: true; url: string; httpUrl: URL | null } | { ok: false; error: string } {
  if (isMaskedRemote(url)) {
    return {
      ok: false,
      error: 'Repository URL has its credentials hidden as ***. Enter the original URL',
    };
  }
  const cloneSource = normalizeCloneSource(url);
  if (!/^\s*https?:/i.test(cloneSource)) {
    return { ok: true, url: cloneSource, httpUrl: null };
  }
  if (cloneSource.includes('\\')) {
    return { ok: false, error: 'Invalid HTTP(S) repository URL' };
  }

  let parsed: URL;
  try {
    parsed = new URL(cloneSource);
  } catch {
    return { ok: false, error: 'Invalid HTTP(S) repository URL' };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: 'Invalid HTTP(S) repository URL' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: 'Repository URL must not include credentials' };
  }
  if (parsed.search || parsed.hash) {
    return { ok: false, error: 'Invalid HTTP(S) repository URL' };
  }
  return { ok: true, url: parsed.href, httpUrl: parsed };
}

function stderrOf(error: unknown): string {
  return error instanceof Error && 'stderr' in error && typeof error.stderr === 'string'
    ? error.stderr
    : '';
}

/**
 * Git reports these causes only as stderr lines, not exit codes. Anchoring each
 * match to its line keeps a URL, path, or branch name from changing the result.
 * An HTTP 403 matches on curl's status text ending a fatal line, whatever prefix
 * precedes it. Git ends most SSH and file:// failures with "Could not read from
 * remote repository." whatever the cause, so that line must not be matched. The
 * cause only chooses the guidance a GitResult reports; it never decides retry.
 */
function reportedCause(error: unknown): 'missing' | 'denied' | 'no_space' | undefined {
  const stderr = stderrOf(error);
  if (/^(?:fatal: repository '.*' not found|ERROR: Repository not found\.)\r?$/m.test(stderr))
    return 'missing';
  if (
    /^fatal: (?:Authentication failed for|could not read (?:Username|Password) for) '/m.test(
      stderr
    ) ||
    /^fatal: .*The requested URL returned error: 403\r?$/m.test(stderr)
  )
    return 'denied';
  if (/: No space left on device\r?$/m.test(stderr)) return 'no_space';
  return undefined;
}

/**
 * The transport reasons that hold no server path, each matched in full. Transport text in
 * general does not qualify: curl names the CA file's path when it cannot load one.
 */
const PUBLIC_TRANSPORT_REASONS = [
  /^Could not resolve host: [^\s/\\]+$/,
  /^Failed to connect to [^\s/\\]+ port \d+(?: after \d+ ms)?: [A-Za-z' ]+$/,
  /^The requested URL returned error: \d{3}$/,
  /^SSL certificate problem: [A-Za-z -]+$/,
];

/**
 * Git's reason for a failure when it is one of the known forms that hold no server path, else
 * undefined. An unknown form is withheld, never cleaned. Like `reportedCause` it only words a
 * report; it never decides retry or control flow.
 */
function publicReason(error: unknown): string | undefined {
  if (error instanceof GitFailure && error.kind === 'timeout') return 'git timed out';
  if (reportedCause(error) === 'missing') return 'repository not found';
  const reason = /^fatal: unable to access '.*': (.+?)\r?$/m.exec(stderrOf(error))?.[1];
  return reason !== undefined && PUBLIC_TRANSPORT_REASONS.some(form => form.test(reason))
    ? reason
    : undefined;
}

export async function cloneRepository(
  url: string,
  targetPath: RepoPath,
  options?: CloneRepositoryOptions
): Promise<GitResult<void>> {
  const validatedUrl = validateCloneUrl(url);
  if (!validatedUrl.ok) {
    return { ok: false, error: { code: 'unknown', message: validatedUrl.error } };
  }
  const parsedUrl = validatedUrl.httpUrl;
  if (options?.credentials && !parsedUrl) {
    return {
      ok: false,
      error: { code: 'unknown', message: 'Authenticated clones require an HTTP(S) repository URL' },
    };
  }
  const cloneUrl = validatedUrl.url;

  try {
    const args = ['clone', cloneUrl, targetPath];
    const { args: authArgs, env } = gitCredentialOptions(parsedUrl, options?.credentials);
    args.unshift(...authArgs);

    // GIT_TERMINAL_PROMPT=0 turns any missing-creds scenario into an
    // immediate, readable error instead of a hung stdin credential prompt.
    await execFileAsync('git', args, {
      timeout: GIT_CLONE_TIMEOUT_MS,
      env,
    });
    return { ok: true, value: undefined };
  } catch (error) {
    const sanitizedMessage = sanitizeGitError(error, options?.credentials);
    const shownUrl = maskRemoteCredentials(cloneUrl);
    getLog().error(
      { url: shownUrl, targetPath, errorMessage: sanitizedMessage },
      'clone_repository_failed'
    );
    const cause = reportedCause(error);
    if (cause === 'missing') return { ok: false, error: { code: 'not_a_repo', path: shownUrl } };
    if (cause === 'denied')
      return { ok: false, error: { code: 'permission_denied', path: shownUrl } };
    if (cause === 'no_space') return { ok: false, error: { code: 'no_space', path: targetPath } };
    return {
      ok: false,
      error: { code: 'unknown', message: sanitizedMessage, publicReason: publicReason(error) },
    };
  }
}

/**
 * Sync a repository to match a remote branch.
 * Runs sequential fetch + reset --hard. If fetch fails, reset is skipped.
 * Uses execFileAsync (no shell interpolation) for safety.
 *
 * @param repoPath - Path to the local repository
 * @param branch - Branch to sync to (e.g., 'main')
 * @param remote - Remote name to fetch from (default: 'origin')
 * @returns GitResult<void>
 */
export async function syncRepository(
  repoPath: RepoPath,
  branch: BranchName,
  remote = 'origin'
): Promise<GitResult<void>> {
  try {
    await fetchWithRetry(repoPath, [remote], { timeout: 60000 });
  } catch (error) {
    const err = error as Error & { stderr?: string };
    getLog().error({ err, repoPath, branch, remote }, 'sync_repository_fetch_failed');
    if (error instanceof GitFailure && error.kind === 'not_repository') {
      return { ok: false, error: { code: 'not_a_repo', path: repoPath } };
    }
    const cause = reportedCause(error);
    if (cause === 'denied')
      return { ok: false, error: { code: 'permission_denied', path: repoPath } };
    if (cause === 'no_space') return { ok: false, error: { code: 'no_space', path: repoPath } };
    return {
      ok: false,
      error: {
        code: 'unknown',
        message: `Fetch failed: ${err.message}`,
        publicReason: publicReason(error),
      },
    };
  }

  try {
    await execFileAsync('git', ['reset', '--hard', `${remote}/${branch}`], {
      cwd: repoPath,
      timeout: 30000,
    });
  } catch (error) {
    const err = error as Error;
    if (
      stderrOf(err).startsWith(`fatal: ambiguous argument '${remote}/${branch}': unknown revision`)
    ) {
      return { ok: false, error: { code: 'branch_not_found', branch } };
    }
    getLog().error({ err, repoPath, branch, remote }, 'sync_repository_reset_failed');
    return { ok: false, error: { code: 'unknown', message: `Reset failed: ${err.message}` } };
  }

  return { ok: true, value: undefined };
}
