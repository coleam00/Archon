import { GitFailure } from './errors';
import { readFile, access, stat } from 'fs/promises';
import * as nodePath from 'path';
import { isAbsolute, join, relative, resolve } from 'path';
import {
  createLogger,
  getArchonWorkspacesPath,
  getProjectWorktreesPath,
  isInsideArchonWorkspaces,
  parseOwnerRepo,
  resolveProjectStorageKey,
  resolveRepoProjectIdentity,
  type ProjectStorageIdentity,
} from '@archon/paths';
import { canonicalPath } from '@archon/paths/canonical-path';
import { isMissingPathError } from '@archon/paths/missing-path';
import { shellWord } from '@archon/paths/shell-word';
import { removeTree } from '@archon/paths/writable-tree';
import { readIndexHiding, readRemovalWork, removalWorkReason } from './branch';
import { execFileAsync } from './exec';
import { GIT_TREE_TIMEOUT_MS } from './git-timeouts';
import type { RepoPath, BranchName, WorktreePath, WorktreeInfo } from './types';
import { toRepoPath, toBranchName, toWorktreePath } from './types';
import {
  nothingAt,
  removalStoppedPartway,
  runWorktreeCommand,
  type WorktreeCommand,
} from './worktree-command';

/** Lazy-initialized logger (deferred so test mocks can intercept createLogger) */
let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('git');
  return cachedLog;
}

/**
 * Layout of a worktree base relative to the repository.
 *
 * Two layouts only — worktrees live either co-located with the repo (opt-in)
 * or inside the user's archon workspace area (default for every repo):
 *
 * - `repo-local`       — `<repoRoot>/<override.repoLocal>/`  (opt-in per repo config)
 * - `workspace-scoped` — `~/.archon/workspaces/<owner>/<repo>/worktrees/`  (default)
 *
 * In both layouts the base already includes all repo context, so callers append
 * only the branch name to compose the final worktree path — there is no layout
 * where owner/repo gets tacked on as a separate path segment.
 */
export type WorktreeLayout = 'repo-local' | 'workspace-scoped';

/**
 * Override inputs for `getWorktreeBase()`. All fields are optional.
 */
export interface WorktreeBaseOverride {
  /**
   * Repo-relative path where worktrees should live (e.g. `.worktrees`).
   * Only supported override today. Must be validated as a safe relative path
   * by the caller before reaching this layer.
   */
  repoLocal?: string;
}

/** What a project's worktree base resolves from, besides its repository path. */
export type WorktreeProject = Pick<ProjectStorageIdentity, 'name' | 'storage_key'>;

/**
 * Resolve the `{ owner, repo }` identity used to scope archon-managed worktrees.
 *
 * Precedence:
 *   1. The project's own storage identity: its recorded `storage_key`, or a name in
 *      strict `owner/repo` format (`resolveProjectStorageKey()` in `@archon/paths`)
 *   2. Path segments when `repoPath` is already under `~/.archon/workspaces/owner/repo/`
 *   3. The shared project-identity fallback: `_local/<basename(repoPath)>`
 *
 * 2 and 3 serve only rows an older version wrote without a recorded key: their
 * worktrees are already under that base.
 */
function resolveOwnerRepo(
  repoPath: RepoPath,
  project: WorktreeProject
): { owner: string; repo: string } {
  if (project.storage_key !== null || parseOwnerRepo(project.name)) {
    const key = resolveProjectStorageKey({ ...project, default_cwd: repoPath }, repoPath);
    if (key.kind === 'repo') return key;
  }
  // A bare name is how a repository with no remote is registered, so only a name
  // that tried to be `owner/repo` (or carries ':' / '@', which would break
  // docker-compose short-form volume specs, #1583) is worth a warning.
  if (/[/:@]/.test(project.name))
    getLog().warn({ codebaseName: project.name }, 'worktree.invalid_codebase_name_format');
  if (isInsideArchonWorkspaces(repoPath)) {
    const parts = relative(resolve(getArchonWorkspacesPath()), resolve(repoPath)).split(/[/\\]/);
    if (parts.length >= 2) {
      return { owner: parts[0], repo: parts[1] };
    }
  }
  const identity = resolveRepoProjectIdentity(project.name, repoPath);
  if (!identity) {
    throw new Error(
      `Cannot derive a project identity from path "${repoPath}": basename is empty or a dot segment`
    );
  }
  return identity;
}

/**
 * Get the base directory for worktrees and the resolved layout.
 *
 * Resolution (highest to lowest priority):
 *   1. `override.repoLocal` → `<repoRoot>/<repoLocal>/` (layout: `repo-local`)
 *   2. Otherwise             → `~/.archon/workspaces/<owner>/<repo>/worktrees/`
 *                              (layout: `workspace-scoped`)
 *
 * The `<owner>/<repo>` identity is resolved via `resolveOwnerRepo()` — see its
 * docstring for the precedence. Every repo ends up with a stable workspace-scoped
 * base; there is no `~/.archon/worktrees/owner/repo/` fallback layout.
 */
export function getWorktreeBase(
  repoPath: RepoPath,
  project: WorktreeProject,
  override?: WorktreeBaseOverride
): { base: string; layout: WorktreeLayout } {
  if (override?.repoLocal) {
    return { base: join(repoPath, override.repoLocal), layout: 'repo-local' };
  }
  const { owner, repo } = resolveOwnerRepo(repoPath, project);
  return {
    base: getProjectWorktreesPath(owner, repo),
    layout: 'workspace-scoped',
  };
}

/**
 * Check if a worktree already exists at the given path.
 * A worktree is considered to exist if the directory and a .git entry
 * (file or directory) are both present. Does not validate .git contents.
 *
 * Only returns false for ENOENT (path doesn't exist).
 * Throws for unexpected errors (permission denied, I/O errors, etc.)
 */
export async function worktreeExists(worktreePath: WorktreePath): Promise<boolean> {
  // Step 1: Check if directory exists
  try {
    await access(worktreePath);
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (isMissingPathError(error)) {
      return false;
    }
    getLog().error({ worktreePath, err, code: err.code }, 'worktree.existence_check_failed');
    throw new Error(`Failed to check worktree at ${worktreePath}: ${err.message}`, { cause: err });
  }

  // Step 2: Check if .git entry exists (directory exists at this point)
  try {
    const gitPath = join(worktreePath, '.git');
    await access(gitPath);
    return true;
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (isMissingPathError(error)) {
      // Directory exists but .git is missing — corruption signal
      getLog().warn({ worktreePath }, 'worktree.corruption_detected');
      return false;
    }
    getLog().error({ worktreePath, err, code: err.code }, 'worktree.existence_check_failed');
    throw new Error(`Failed to check worktree at ${worktreePath}: ${err.message}`, { cause: err });
  }
}

/**
 * List worktrees on local branches for a repository.
 * Detached checkouts and symbolic HEAD refs outside refs/heads/ are excluded.
 * Returns array of {path, branch} objects parsed from git worktree list --porcelain
 *
 * Returns [] for a missing repository.
 * Throws for unexpected errors (permission denied, git not found, etc.)
 */
export async function listWorktrees(repoPath: RepoPath): Promise<WorktreeInfo[]> {
  try {
    const stdout = await runWorktreeCommand(repoPath, { run: 'list' });

    const worktrees: WorktreeInfo[] = [];
    let currentPath = '';

    for (const line of stdout.split('\0')) {
      if (line.startsWith('worktree ')) {
        currentPath = toNativeWorktreePath(line.substring(9));
      } else if (line.startsWith('branch refs/heads/')) {
        const branch = line.slice('branch refs/heads/'.length);
        if (currentPath) {
          worktrees.push({ path: toWorktreePath(currentPath), branch: toBranchName(branch) });
        }
      }
    }

    return worktrees;
  } catch (error) {
    // A not_repository failure is never retried, so it arrives here unwrapped.
    if (error instanceof GitFailure && error.kind === 'not_repository') return [];
    getLog().error({ repoPath, err: error }, 'worktree.list_failed');
    throw error;
  }
}

/**
 * Find an existing worktree by branch name pattern.
 * Useful for discovering skill-created worktrees when app receives GitHub event.
 *
 * Matches by exact name first, then by slash-to-dash slugification
 * (e.g., "feature/auth" matches a worktree on branch "feature-auth")
 * since some tools slugify branch names when creating worktree directories.
 */
export async function findWorktreeByBranch(
  repoPath: RepoPath,
  branchPattern: BranchName
): Promise<WorktreePath | null> {
  const worktrees = await listWorktrees(repoPath);

  // Exact match first
  const exact = worktrees.find(wt => wt.branch === branchPattern);
  if (exact) return exact.path;

  // Partial match (e.g., "feature-auth" matches "feature/auth" after slugification)
  const slugified = branchPattern.replace(/\//g, '-');
  const partial = worktrees.find(
    wt => wt.branch.replace(/\//g, '-') === slugified || wt.branch === slugified
  );
  if (partial) return partial.path;

  return null;
}

/**
 * Check if a path is inside a git worktree (vs main repo)
 * Worktrees have a .git FILE, main repos have a .git DIRECTORY
 *
 * Returns false for expected cases (ENOENT, EISDIR - main repo).
 * Throws for unexpected errors since this function is used for critical path decisions.
 */
export async function isWorktreePath(path: string): Promise<boolean> {
  try {
    const gitPath = join(path, '.git');
    const content = await readFile(gitPath, 'utf-8');
    // Worktree .git file contains "gitdir: /path/to/main/.git/worktrees/..."
    return content.startsWith('gitdir:');
  } catch (error) {
    // Expected errors: file doesn't exist (ENOENT) or .git is a directory (EISDIR)
    const err = error as NodeJS.ErrnoException;
    if (err.code === 'ENOENT' || err.code === 'EISDIR') {
      return false;
    }
    // Unexpected error - throw since this affects critical path decisions
    getLog().error({ path, err, code: err.code }, 'worktree_status_check_failed');
    throw new Error(`Cannot determine if ${path} is a worktree: ${err.message}`, { cause: error });
  }
}

/** A git worktree lock, with the reason recorded when it was taken (`''` when none was given). */
export interface WorktreeLock {
  reason: string;
}

/**
 * Release a worktree lock. Throws when the worktree is not locked.
 *
 * There is no counterpart that takes a lock: a worktree Archon creates is locked
 * by `git worktree add --lock`, because taking the lock as a separate step
 * leaves the new checkout adoptable for the length of that gap (#3448).
 */
export async function unlockWorktree(
  repoPath: RepoPath,
  worktreePath: WorktreePath
): Promise<void> {
  await runWorktreeCommand(repoPath, { run: 'unlock', path: worktreePath });
}

/**
 * The command an operator runs, from any directory, to release a worktree's lock. It runs
 * inside the worktree, so it names no repository.
 */
export function unlockWorktreeCommand(worktreePath: WorktreePath): string {
  return `git -C ${shellWord(worktreePath)} worktree unlock .`;
}

/**
 * Read a worktree's lock, or `null` when it is not locked.
 *
 * Reads the `locked` file in the worktree's administrative directory, which
 * git-worktree(1) documents, instead of matching a path against
 * `worktree list --porcelain`: git prints paths in its own spelling (forward
 * slashes on Windows, symlinks resolved on macOS), so the comparison is the
 * unreliable half of that route.
 */
export async function readWorktreeLock(worktreePath: WorktreePath): Promise<WorktreeLock | null> {
  const { gitDir } = await getGitCheckoutIdentity(worktreePath);
  try {
    const reason = await readFile(join(gitDir, 'locked'), 'utf-8');
    return { reason: reason.trim() };
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (isMissingPathError(error)) {
      return null;
    }
    getLog().error({ worktreePath, gitDir, err, code: err.code }, 'worktree.lock_read_failed');
    throw new Error(
      `Cannot read the lock state of the worktree at ${worktreePath}: ${err.message}`,
      {
        cause: err,
      }
    );
  }
}

/** Why `removeWorktree` would refuse a checkout, as `worktreeRemovalBlocker` predicts it. */
export type WorktreeRemovalBlocker = {
  kind: 'absent_but_registered' | 'unregistered' | 'locked' | 'submodules' | 'uncommitted_changes';
  message: string;
};

/**
 * What would keep the checkout at `worktreePath` from being removed from `repoPath`, or null
 * when nothing that can be foreseen would. A checkout that is on disk is refused by `git
 * worktree remove` (without `--force`, as `removeWorktree` runs it) when it is locked, holds
 * an initialized submodule, or holds uncommitted or untracked work. One that is gone while Git
 * still registers it may be on storage that is only unmounted, so it is refused rather than
 * pruned. One on disk that Git does not list, such as the rest of a removal that stopped
 * partway, is refused before anything is asked of it: Git cannot run inside it. Uncommitted
 * work includes an edited file flagged skip-worktree or
 * assume-unchanged (`readRemovalWork`), which `removeWorktree` refuses. A caller that
 * removes several checkouts asks this of each before removing the first, so one refusal
 * removes none. The submodule rule is Git's own
 * (`validate_no_submodules`): a `modules` directory in the worktree's administrative
 * directory, or a gitlink in its index whose checkout is populated.
 */
export async function worktreeRemovalBlocker(
  repoPath: RepoPath,
  worktreePath: WorktreePath
): Promise<WorktreeRemovalBlocker | null> {
  if (!(await checkoutOnDisk(worktreePath))) {
    return (await isWorktreeRegistered(repoPath, worktreePath))
      ? {
          kind: 'absent_but_registered',
          message:
            'it is missing from disk but Git still registers it. If its disk is only unmounted, ' +
            'mount it again. Only if the folder is gone for good, drop its registration: run ' +
            `\`git -C ${shellWord(repoPath)} worktree remove ${shellWord(worktreePath)}\``,
        }
      : null;
  }
  if (!(await isWorktreeRegistered(repoPath, worktreePath)))
    return { kind: 'unregistered', message: 'Git does not list it as a worktree' };
  const lock = await readWorktreeLock(worktreePath);
  if (lock)
    return {
      kind: 'locked',
      message: `it is locked${lock.reason ? ` (${lock.reason})` : ''}; run ${unlockWorktreeCommand(worktreePath)}`,
    };
  if (await containsSubmodules(worktreePath))
    return {
      kind: 'submodules',
      message: 'it contains initialized submodules, which Git will not remove',
    };
  const work = await readRemovalWork(worktreePath);
  if (work !== 'none')
    return { kind: 'uncommitted_changes', message: `it ${removalWorkReason(work)}` };
  return null;
}

/** Whether a checkout is on disk; an error other than its absence propagates. */
function checkoutOnDisk(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
      throw error;
    }
  );
}

async function containsSubmodules(worktreePath: WorktreePath): Promise<boolean> {
  const { gitDir } = await getGitCheckoutIdentity(worktreePath);
  if (await isDirectory(join(gitDir, 'modules'))) return true;
  const { stdout } = await execFileAsync('git', ['-C', worktreePath, 'ls-files', '--stage', '-z'], {
    timeout: GIT_TREE_TIMEOUT_MS,
    maxBuffer: 64 * 1024 * 1024,
  });
  for (const entry of stdout.split('\0')) {
    // `<mode> <object> <stage>\t<path>`; a gitlink's mode is 160000.
    if (!entry.startsWith('160000 ')) continue;
    const path = entry.slice(entry.indexOf('\t') + 1);
    if (await pathExists(join(worktreePath, path, '.git'))) return true;
  }
  return false;
}

async function isDirectory(path: string): Promise<boolean> {
  return stat(path).then(
    info => info.isDirectory(),
    (error: unknown) => {
      if (isMissingPathError(error)) return false;
      throw error;
    }
  );
}

async function pathExists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    (error: unknown) => {
      if (isMissingPathError(error)) return false;
      throw error;
    }
  );
}

/**
 * What a removal Git did not refuse came to. `left`: Git no longer lists the worktree, but
 * something is still at its path; `message` names the path and the cause.
 */
export type WorktreeRemoval = { kind: 'removed' } | { kind: 'left'; message: string };

/**
 * Remove a worktree whole. Without `force`, throws if it holds uncommitted changes: Git refuses
 * the ones its status sees, and this refuses a present file flagged skip-worktree or
 * assume-unchanged, whose edits Git's status and `worktree remove` both miss.
 * `worktreeRemovalBlocker` predicts the refusals it can.
 *
 * Git unregisters a worktree even when it cannot delete every file (a read-only directory
 * does this), and no later call can prove what is left was the worktree. So a removal Git
 * stopped partway is finished here. Its exit code shows that this command did the
 * unregistering: after any other failure, or while Git still lists the worktree, this throws
 * and deletes nothing.
 */
export async function removeWorktree(
  repoPath: RepoPath,
  worktreePath: WorktreePath,
  force: Extract<WorktreeCommand, { run: 'remove' }>['force'] = async () => {
    if ((await readIndexHiding(worktreePath)).flaggedFile) {
      throw new Error(`Worktree ${worktreePath} ${removalWorkReason('flagged_file')}`);
    }
    return 'none';
  }
): Promise<WorktreeRemoval> {
  try {
    await runWorktreeCommand(repoPath, { run: 'remove', path: worktreePath, force });
  } catch (error) {
    if (!removalStoppedPartway(error)) throw error;
    const registered = await isWorktreeRegistered(repoPath, worktreePath).catch(
      (checkError: unknown) => {
        throw new Error(
          `Could not check whether Git still tracks ${worktreePath} after its removal failed: ${(checkError as Error).message}`,
          { cause: error }
        );
      }
    );
    if (registered) throw error;
    try {
      await removeTree(worktreePath);
    } catch (deleteError) {
      return {
        kind: 'left',
        message:
          `Git unregistered the worktree at ${worktreePath} but stopped partway (${(error as Error).message.trim()}), ` +
          `and Archon could not delete the rest (${(deleteError as Error).message})`,
      };
    }
  }
  if (await nothingAt(worktreePath)) return { kind: 'removed' };
  return {
    kind: 'left',
    message: `Retained directory at ${worktreePath}: Git removal left a path on disk`,
  };
}

/**
 * Refresh the stat data in the index of a worktree the caller just created. `git worktree
 * add` writes files and index within the same second, and Git's racy-clean check compares
 * whole seconds, so it re-hashes every such entry on each later `git status`. Read-only
 * callers (`--no-optional-locks`) never write the result back, so the cost repeats. The
 * refresh waits for the clock to leave the second the checkout finished in, so the index it
 * writes is newer than every file. It re-hashes before it marks an entry clean, so it never
 * hides a change. Call it only on a worktree nobody else is using yet.
 */
export async function refreshWorktreeIndex(worktreePath: WorktreePath): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, 1000 - (Date.now() % 1000)));
  await execFileAsync('git', ['-C', worktreePath, 'update-index', '-q', '--refresh'], {
    timeout: 120000,
  });
}

export interface GitCheckoutIdentity {
  gitDir: string;
  commonGitDir: string;
  linkedWorktree: boolean;
}

export class CanonicalRepoPathUnavailableError extends Error {
  constructor(
    readonly checkoutPath: string,
    readonly commonGitDir: string
  ) {
    super(
      `Cannot determine the primary checkout for linked worktree at ${checkoutPath}. ` +
        `Git uses external directory ${commonGitDir}, which does not record the primary checkout path.`
    );
    this.name = 'CanonicalRepoPathUnavailableError';
  }
}

/**
 * Return Git's physical repository identity for a checkout.
 *
 * `--git-dir` and `--git-common-dir` are equal for independent checkouts and
 * differ for linked worktrees. This avoids rebuilding valid Git layouts from
 * pathname conventions (`.git/modules`, linked-superproject modules, or an
 * external `--separate-git-dir`).
 */
export async function getGitCheckoutIdentity(path: string): Promise<GitCheckoutIdentity> {
  const { stdout } = await execFileAsync('git', [
    '-C',
    path,
    'rev-parse',
    '--path-format=absolute',
    '--git-dir',
    '--git-common-dir',
  ]);
  const [gitDir, commonGitDir] = stdout.split(/\r?\n/).filter(line => line.length > 0);
  if (!gitDir || !commonGitDir) {
    throw new Error(`Git returned incomplete repository identity for ${path}`);
  }
  return {
    gitDir,
    commonGitDir,
    linkedWorktree: resolve(gitDir) !== resolve(commonGitDir),
  };
}

async function resolvePrimaryCheckout(
  path: string,
  identity: GitCheckoutIdentity
): Promise<RepoPath> {
  const listing = await runWorktreeCommand({ gitDir: identity.commonGitDir }, { run: 'list' });
  // Git lists the primary checkout first.
  const firstWorktree = listing
    .split('\0')
    .find(field => field.startsWith('worktree '))
    ?.slice('worktree '.length);
  if (firstWorktree && resolve(firstWorktree) !== resolve(identity.commonGitDir)) {
    return toRepoPath(firstWorktree);
  }

  try {
    const { stdout } = await execFileAsync('git', [
      '--git-dir',
      identity.commonGitDir,
      'config',
      '--get',
      'core.worktree',
    ]);
    const primaryCheckout = stdout.trim();
    if (primaryCheckout) {
      return toRepoPath(
        isAbsolute(primaryCheckout)
          ? primaryCheckout
          : resolve(identity.commonGitDir, primaryCheckout)
      );
    }
  } catch {
    // External Git directories do not record a reverse pointer to their primary
    // checkout. Registered-codebase lookup can still match their common Git dir.
  }
  throw new CanonicalRepoPathUnavailableError(path, identity.commonGitDir);
}

/**
 * Get canonical repo path from a worktree path
 * If already canonical, returns the same path
 */
export async function getCanonicalRepoPath(path: string): Promise<RepoPath> {
  if (await isWorktreePath(path)) {
    try {
      const identity = await getGitCheckoutIdentity(path);
      if (!identity.linkedWorktree) return toRepoPath(path);
      return await resolvePrimaryCheckout(path, identity);
    } catch (error) {
      if (error instanceof CanonicalRepoPathUnavailableError) throw error;
      getLog().error({ path, err: error as Error }, 'canonical_path_resolution_failed');
      throw new Error(
        `Cannot determine canonical repo path from worktree at ${path}: ${(error as Error).message}`,
        { cause: error }
      );
    }
  }
  return toRepoPath(path);
}

/**
 * Whether the Git directory a worktree's `.git` file names is gone, as after its repository
 * moved. Git reports that with the same exit code as a repository it will not read.
 */
async function linkTargetMissing(worktreePath: string, gitContent: string): Promise<boolean> {
  try {
    await stat(resolve(worktreePath, gitContent.slice('gitdir:'.length).trim()));
    return false;
  } catch (error) {
    return isMissingPathError(error);
  }
}

/**
 * Verify that the worktree at the given path belongs to the expected repo.
 *
 * Throws if the worktree's parent repo doesn't match the request, or if
 * ownership cannot be determined. The caller relies on the throw-or-return
 * contract: a successful return means the caller may safely adopt the
 * worktree. This is intentionally strict — a permissive fallback here
 * would re-introduce the cross-checkout bug this guard exists to prevent.
 *
 * The failure's kind says whether there was an answer. `ownership_unverified` means there was
 * none: Git timed out, did not start or failed for a reason nobody classified, or the link could
 * not be read, so asking again may work. Every other kind is the answer no: the link or a
 * repository is not there (`not_repository`), the path is no linked worktree
 * (`adoption_refused`), or it is another clone's (`different_clone`).
 *
 * Git's common-directory paths are normalized with `resolve()` before
 * comparison to handle trailing slashes and relative components.
 */
export async function verifyWorktreeOwnership(
  worktreePath: WorktreePath,
  expectedRepo: RepoPath
): Promise<void> {
  let gitContent: string;
  try {
    gitContent = await readFile(join(worktreePath, '.git'), 'utf-8');
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    // EISDIR: .git is a directory — path holds a full checkout, not a
    // worktree. Refusing adoption prevents accidentally treating an
    // unrelated repo at this path as ours.
    if (err.code === 'EISDIR') {
      throw new GitFailure(
        'adoption_refused',
        `Cannot adopt ${worktreePath}: path contains a full git checkout, not a worktree.`,
        err
      );
    }
    // ENOENT: .git file missing despite worktreeExists() reporting true —
    // a TOCTOU race or filesystem corruption. Fail fast.
    // EACCES/EIO/etc.: cannot verify ownership — fail fast rather than
    // defaulting to permissive adoption.
    throw new GitFailure(
      isMissingPathError(err) ? 'not_repository' : 'ownership_unverified',
      `Cannot verify worktree ownership at ${worktreePath}: ${err.message}`,
      err
    );
  }

  if (!gitContent.startsWith('gitdir:')) {
    throw new GitFailure(
      'adoption_refused',
      `Cannot adopt ${worktreePath}: .git pointer is not a git-worktree reference.`
    );
  }

  let worktreeIdentity: GitCheckoutIdentity;
  let expectedIdentity: GitCheckoutIdentity;
  try {
    [worktreeIdentity, expectedIdentity] = await Promise.all([
      getGitCheckoutIdentity(worktreePath),
      getGitCheckoutIdentity(expectedRepo),
    ]);
  } catch (error) {
    const absent =
      (error instanceof GitFailure && error.kind === 'not_repository') ||
      (await linkTargetMissing(worktreePath, gitContent));
    throw new GitFailure(
      absent ? 'not_repository' : 'ownership_unverified',
      `Cannot verify worktree ownership at ${worktreePath}: ${(error as Error).message}`,
      error
    );
  }
  if (!worktreeIdentity.linkedWorktree) {
    // Not a git-worktree pointer (e.g., submodule pointer, or malformed).
    // We cannot confirm this is our worktree, so refuse adoption.
    throw new GitFailure(
      'adoption_refused',
      `Cannot adopt ${worktreePath}: .git pointer is not a git-worktree reference.`
    );
  }

  // Compare resolved common-directory paths: the primary checkout and every
  // linked worktree share this Git identity, while separate clones differ.
  if (resolve(worktreeIdentity.commonGitDir) !== resolve(expectedIdentity.commonGitDir)) {
    throw new GitFailure(
      'different_clone',
      `Worktree at ${worktreePath} belongs to a different clone (${worktreeIdentity.commonGitDir}). ` +
        'Remove it from that clone or use a different codebase registration.'
    );
  }
}

/**
 * Convert a path from `git worktree list` to the form Node builds for the same
 * checkout, which is what Archon uses as a worktree environment's id.
 *
 * Git for Windows prints forward slashes, keeping the drive letter it was given;
 * Archon gives it Node's paths, so normalizing the separators reproduces them.
 * Elsewhere git's absolute path already is Node's form and is returned unchanged.
 */
export function toNativeWorktreePath(
  gitPath: string,
  paths: nodePath.PlatformPath = nodePath
): string {
  return paths.sep === '\\' ? paths.normalize(gitPath) : gitPath;
}

/**
 * Whether two spellings name the same worktree path.
 *
 * Git prints Windows paths with forward slashes and its own drive-letter case,
 * so on win32 both sides are normalized and compared case-insensitively.
 * Symlinks are not resolved here: compare a path Git printed in canonical form
 * (`canonicalPath`) on both sides.
 */
export function isSameWorktreePath(
  a: string,
  b: string,
  paths: nodePath.PlatformPath = nodePath
): boolean {
  const normalize = (value: string): string => {
    const resolved = paths.resolve(value);
    return paths.sep === '\\' ? resolved.toLowerCase() : resolved;
  };
  return normalize(a) === normalize(b);
}

/**
 * Whether Git still lists `worktreePath` as a worktree of `repoPath`.
 *
 * Unlike listWorktrees, this counts detached worktrees and lets a failed
 * `git worktree list` throw: a caller deletes files on a `false`.
 */
export async function isWorktreeRegistered(
  repoPath: RepoPath,
  worktreePath: string
): Promise<boolean> {
  return (await readWorktreeRegistration(repoPath, worktreePath)) !== null;
}

/**
 * Git's registration of `worktreePath` under `repoPath`, or null when it is not
 * listed. `lockReason` is null when unlocked and '' for a lock without a reason.
 *
 * Read from Git's admin entry, so it works after the checkout directory is gone.
 * Git prints symlink-resolved paths, so both sides are compared in their
 * canonical form (`canonicalPath`), which a removed path keeps too.
 */
export async function readWorktreeRegistration(
  repoPath: RepoPath,
  worktreePath: string
): Promise<{ lockReason: string | null } | null> {
  const stdout = await runWorktreeCommand(repoPath, { run: 'list' });
  // Resolved before the loop, so a path whose form cannot be known fails even when Git lists none.
  const target = await canonicalPath(worktreePath);
  // -z ends each field with NUL and each record with an extra NUL.
  for (const record of stdout.split('\0\0')) {
    const fields = record.split('\0');
    const listedPath = fields.find(field => field.startsWith('worktree '));
    if (!listedPath) continue;
    const listed = await canonicalPath(listedPath.slice('worktree '.length));
    if (!isSameWorktreePath(listed, target)) continue;
    const locked = fields.find(field => field === 'locked' || field.startsWith('locked '));
    return { lockReason: locked === undefined ? null : locked.slice('locked '.length) };
  }
  return null;
}
