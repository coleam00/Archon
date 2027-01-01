/**
 * Creating a worktree for a request: adopt one that already exists, or add a
 * locked checkout of the request's branch, finish its setup, and unlock it.
 */

import { GIT_TREE_TIMEOUT_MS } from '@archon/git/git-timeouts';
import { randomUUID } from 'crypto';
import { access, stat, writeFile } from 'fs/promises';
import { join } from 'path';

import {
  CheckoutNotMovedError,
  commitOf,
  execFileAsync,
  ConfiguredBaseBranchNotFoundError,
  fetchBaseBranch,
  chooseRemote,
  getCurrentBranchStrict,
  getGitCheckoutIdentity,
  mkdirAsync,
  recordUntrackedCopies,
  refreshWorktreeIndex,
  syncWorkspace,
  toBranchName,
  toWorktreePath,
} from '@archon/git';
import type { BranchName, RepoPath } from '@archon/git';
import { managedCheckoutPath } from '@archon/paths/archon-paths';
import { canonicalPath } from '@archon/paths/canonical-path';
import { settingsBase, validateWorktreeConfig, type SettingsBase } from '../../worktree-config';
import {
  IsolationFailure,
  MissingLocalBaseError,
  MissingProjectDirectoryError,
} from '../../errors';
import { copyWorktreeFiles } from '../../worktree-copy';
import { assertLinkFilesSupported, linkWorktreeFiles } from '../../worktree-link';
import type {
  IsolationRequest,
  RepoConfigLoader,
  WorktreeCreateConfig,
  WorktreeCreationEnvironment,
  WorktreeSetupExecutor,
} from '../../types';
import { isPRIsolationRequest } from '../../types';
import { findExisting } from './adopt';
import {
  createFromExistingBranch,
  createFromPR,
  createNewBranch,
  fetchPrHead,
  generateBranchName,
  requestedStartPoint,
} from './branches';
import { worktreeBaseFor, worktreePathFor } from './location';
import { releaseSetupLock, rollBackOnFailure } from './setup-lock';
import { copyWarning, linkWarning, localWorkWarnings } from './setup-warnings';
import {
  CREATION_MARKER,
  getForkReviewBranch,
  getLog,
  pathExists,
  setupLockReasonFor,
} from './shared';

type BranchCheckout = { kind: 'checked_out' } & Awaited<ReturnType<typeof createNewBranch>>;

type WorktreeCreationResult =
  | {
      kind: 'created';
      warnings: string[];
      cutFromCommit?: string;
      resolvedBaseBranch?: string;
      creationId: string;
      branchCreated: boolean;
    }
  | { kind: 'adopted'; environment: WorktreeCreationEnvironment };

/**
 * `WorktreeProvider.create()`: create an isolated environment using git worktrees.
 *
 * Config is loaded once; parsed provisioning settings are validated before mutation.
 */
export async function createWorktreeEnvironment(
  request: IsolationRequest,
  loadConfig: RepoConfigLoader,
  setupExecutor: WorktreeSetupExecutor | undefined
): Promise<WorktreeCreationEnvironment> {
  if (!(await projectDirectoryExists(request.canonicalRepoPath))) {
    throw new MissingProjectDirectoryError(request.canonicalRepoPath, request.project.name);
  }

  const repoConfig = await loadRepoConfig(
    request.configRoot ?? request.canonicalRepoPath,
    loadConfig
  );
  validateWorktreeConfig(repoConfig, request.canonicalRepoPath);
  // Here, not in validateWorktreeConfig: core's global config load calls that,
  // and a Windows refusal there would stop every config load.
  assertLinkFilesSupported(repoConfig?.linkFiles);
  if (repoConfig?.postCreate?.length && !setupExecutor) {
    throw new Error('worktree.postCreate requires a worktree setup executor');
  }
  const branchName = toBranchName(generateBranchName(request));
  // envId is, by contract, the worktree filesystem path (see `destroy()` docstring),
  // so the environment's id is this resolved path and never a separately computed one.
  // Canonical (`canonicalPath`), as Git records it: a base reached through a link must not
  // give the record and the runs in it a second spelling of the directory.
  const worktreePath = await canonicalPath(worktreePathFor(request, branchName, repoConfig));

  const existing = await findExisting(request, branchName, worktreePath);
  if (existing) {
    return existing;
  }

  const creation = await createWorktree(
    request,
    worktreePath,
    branchName,
    repoConfig,
    setupExecutor
  );
  if (creation.kind === 'adopted') {
    return creation.environment;
  }

  const checkedOutBranch =
    isPRIsolationRequest(request) && request.isForkPR
      ? getForkReviewBranch(request.identifier)
      : branchName;
  return {
    id: worktreePath,
    provider: 'worktree',
    workingPath: worktreePath,
    branchName: checkedOutBranch,
    status: 'active',
    createdAt: new Date(),
    metadata: {
      provenance: 'created',
      adopted: false,
      creationId: creation.creationId,
      branchCreated: creation.branchCreated,
      request,
      ...(creation.cutFromCommit !== undefined ? { cutFromCommit: creation.cutFromCommit } : {}),
    },
    ...(creation.resolvedBaseBranch !== undefined
      ? { resolvedBaseBranch: creation.resolvedBaseBranch }
      : {}),
    ...(creation.warnings.length > 0 ? { warnings: creation.warnings } : {}),
  };
}

async function loadRepoConfig(
  repoPath: string,
  loadConfig: RepoConfigLoader
): Promise<WorktreeCreateConfig | null> {
  try {
    return await loadConfig(repoPath);
  } catch (error) {
    const err = error as Error;
    getLog().error({ err, repoPath }, 'repo_config_load_failed');
    throw new Error(`Failed to load config: ${err.message}`, { cause: error });
  }
}

/**
 * Whether the registered project path is a directory. An absent path, a
 * non-directory, and a path under a regular file (ENOTDIR) all count as
 * missing, so create() can raise MissingProjectDirectoryError. Other
 * filesystem errors propagate.
 */
async function projectDirectoryExists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    throw error;
  }
}

/**
 * Create the actual worktree.
 * Returns either the newly created worktree's warnings or a worktree adopted
 * after a concurrent creator won the same branch.
 */
async function createWorktree(
  request: IsolationRequest,
  worktreePath: string,
  branchName: BranchName,
  worktreeConfig: WorktreeCreateConfig | null,
  setupExecutor?: WorktreeSetupExecutor
): Promise<WorktreeCreationResult> {
  const repoPath = request.canonicalRepoPath;
  if (await pathExists(worktreePath)) {
    throw new IsolationFailure(
      'path_exists',
      `Cannot create worktree at ${worktreePath}: something already occupies this path (a directory, file or link). ` +
        'It is not a worktree Archon created, so Archon leaves it intact; remove or move it, then retry.'
    );
  }
  const creationId = randomUUID();
  const setupLockReason = setupLockReasonFor(creationId);

  // In both layouts the base already carries repo context — creating it
  // recursively is enough.
  await mkdirAsync(worktreeBaseFor(repoPath, request.project, worktreeConfig), {
    recursive: true,
  });

  const checkout = await checkOutBranch(
    request,
    worktreePath,
    branchName,
    worktreeConfig,
    setupLockReason
  );

  // Reaching here means this call's own `git worktree add` produced the
  // directory and left the setup lock on it. The lock marks the checkout
  // unfinished until setup completes, so no other caller adopts it meanwhile,
  // and the rollback below only ever removes a checkout this attempt created
  // and still holds. Without both, a half-set-up worktree survives with no
  // isolation-environment row tracking it, and the next run on the same branch
  // adopts it as ready (#3448).
  const existingBranch = request.workflowType === 'task' && request.taskBranch?.kind === 'existing';
  const warnings = await rollBackOnFailure(repoPath, worktreePath, setupLockReason, async () => {
    const setupWarnings = await finishWorktreeSetup(
      request,
      repoPath,
      worktreePath,
      worktreeConfig,
      setupExecutor
    );
    if (existingBranch) return setupWarnings;
    const identity = await getGitCheckoutIdentity(worktreePath);
    await writeFile(join(identity.gitDir, CREATION_MARKER), creationId, { flag: 'wx' });
    return setupWarnings;
  });

  // First: `workflow status` shows only a run's latest notice, and this one can wait.
  if (!existingBranch && isManagedClone(request))
    warnings.unshift(...(await localWorkWarnings(repoPath)));
  // Last, for the same reason: this one needs action.
  const lockWarning = await releaseSetupLock(repoPath, worktreePath);
  if (lockWarning) warnings.push(lockWarning);
  if (existingBranch) {
    return {
      kind: 'adopted',
      environment: adoptedExistingBranch(request, worktreePath, branchName, warnings),
    };
  }

  return {
    kind: 'created',
    creationId,
    branchCreated: checkout.branchCreated,
    warnings,
    ...(checkout.cutFromCommit !== undefined ? { cutFromCommit: checkout.cutFromCommit } : {}),
    ...(checkout.resolvedBaseBranch !== undefined
      ? { resolvedBaseBranch: checkout.resolvedBaseBranch }
      : {}),
  };
}

/** Add the locked checkout of the branch the request needs. */
async function checkOutBranch(
  request: IsolationRequest,
  worktreePath: string,
  branchName: BranchName,
  worktreeConfig: WorktreeCreateConfig | null,
  setupLockReason: string
): Promise<BranchCheckout> {
  const repoPath = request.canonicalRepoPath;
  if (request.workflowType === 'task' && request.taskBranch?.kind === 'existing') {
    // Adoption continues the local branch exactly as the prior run left it.
    // Do not fetch, sync, reset, or create a child branch here.
    await createFromExistingBranch(
      repoPath,
      worktreePath,
      request.taskBranch.branch,
      setupLockReason
    );
    return { kind: 'checked_out', branchCreated: false };
  }

  const remote = await checkWorktreeStart(repoPath, worktreeConfig, request);
  const preferredBaseBranch = preferredBase(request, worktreeConfig);

  if (isPRIsolationRequest(request)) {
    if (remote.kind === 'none') {
      throw new Error(
        `Cannot check out PR #${request.identifier}: ${repoPath} has no git remote to fetch it from.`
      );
    }
    await syncWorkspaceBeforeCreate(repoPath, preferredBaseBranch, remote.name, request);
    // For PRs: fetch and checkout the PR branch (actual or synthetic)
    const pr = await createFromPR(request, worktreePath, setupLockReason, remote.name);
    return { kind: 'checked_out', branchCreated: pr.branchCreated };
  }

  // A pull request's head is cut as the task's `fromBranch`; bring it here first. Without
  // a remote, `checkWorktreeStart` has already refused a head that is not here.
  const prHead = request.workflowType === 'task' ? request.prHead : undefined;
  if (prHead && remote.kind === 'remote')
    await fetchPrHead(repoPath, remote.name, prHead, request.remoteEnv);

  // A start commit was read when the run's definitions were captured; fetching again
  // here could cut the code from a newer commit than the definitions.
  const startCommit = request.workflowType === 'task' ? request.startCommit : undefined;
  const baseBranch = startCommit
    ? await ensureStartCommit(repoPath, startCommit, remote, request, preferredBaseBranch?.source)
    : remote.kind === 'remote'
      ? await syncWorkspaceBeforeCreate(repoPath, preferredBaseBranch, remote.name, request)
      : remote.baseBranch;
  // For issues, tasks, threads: create new branch
  const created = await createNewBranch(
    request,
    repoPath,
    worktreePath,
    branchName,
    baseBranch,
    setupLockReason,
    remote
  );
  // A pull request's head is read, never built on: the checkout is detached at the head.
  // The branch cut above stays as the record's `branch_name` and keeps the fetched commit
  // reachable; destroying the worktree deletes it.
  if (prHead) {
    await rollBackOnFailure(repoPath, worktreePath, setupLockReason, () =>
      execFileAsync('git', ['-C', worktreePath, 'checkout', '--quiet', '--detach'], {
        timeout: GIT_TREE_TIMEOUT_MS,
      })
    );
  }
  return { kind: 'checked_out', ...created };
}

/** A task that continues an existing branch adopts the checkout it just materialized. */
function adoptedExistingBranch(
  request: IsolationRequest,
  worktreePath: string,
  branchName: BranchName,
  warnings: string[]
): WorktreeCreationEnvironment {
  getLog().warn(
    {
      worktreePath,
      branchName,
      codebaseId: request.codebaseId,
      workflowType: request.workflowType,
      identifier: request.identifier,
    },
    'worktree_adopted'
  );
  return {
    id: worktreePath,
    provider: 'worktree',
    workingPath: worktreePath,
    branchName,
    status: 'active',
    createdAt: new Date(),
    metadata: { provenance: 'adopted', adopted: true, adoptedFrom: 'branch', request },
    ...(warnings.length ? { warnings } : {}),
  };
}

/**
 * Turn a freshly added worktree into a checkout a run can start from. Returns a warning
 * for each configured file it goes without.
 */
async function finishWorktreeSetup(
  request: IsolationRequest,
  repoPath: RepoPath,
  worktreePath: string,
  worktreeConfig: WorktreeCreateConfig | null,
  setupExecutor?: WorktreeSetupExecutor
): Promise<string[]> {
  // Initialize submodules unless explicitly opted out. The check is free
  // when `.gitmodules` is absent (access-based short-circuit), so repos
  // without submodules pay nothing. Default-on matches git's own intent
  // with `clone --recurse-submodules` / `submodule.recurse`.
  if (worktreeConfig?.initSubmodules !== false) {
    await initSubmodules(worktreePath, request.remoteEnv);
  }

  const { copied, warnings: copyWarnings } = await copyConfiguredFiles(
    repoPath,
    worktreePath,
    worktreeConfig?.copyFiles ?? []
  );
  // Before postCreate, so a setup command that edits a copy leaves it counted as work.
  await recordUntrackedCopies(toWorktreePath(worktreePath), repoPath, copied);
  // Before postCreate, so a setup command (a cache warm-up) writes into the shared path.
  const linkWarnings = await linkConfiguredFiles(
    repoPath,
    worktreePath,
    worktreeConfig?.linkFiles ?? []
  );

  if (worktreeConfig?.postCreate?.length && setupExecutor) {
    await setupExecutor({
      workingPath: worktreePath,
      canonicalRepoPath: repoPath,
      codebaseId: request.codebaseId,
      commands: worktreeConfig.postCreate,
      timeout: worktreeConfig.postCreateTimeout ?? 300_000,
    });
  }

  // Last, so the refresh sees the tree the rest of setup leaves, and while the
  // setup lock is still held: no adopter can start git work in the checkout
  // and contend with the refresh for the index lock.
  await refreshIndex(worktreePath);
  return [...copyWarnings, ...linkWarnings];
}

/**
 * Refresh the index of a worktree this provider just created, once, so checkout
 * observation at each node start does not re-hash the whole tree (see
 * `refreshWorktreeIndex`). A failure leaves observations correct but slower, so it is
 * logged and creation continues.
 */
async function refreshIndex(worktreePath: string): Promise<void> {
  try {
    await refreshWorktreeIndex(toWorktreePath(worktreePath));
  } catch (err) {
    getLog().warn({ err: err as Error, worktreePath }, 'worktree.index_refresh_failed');
  }
}

/** The base inputs a request carries; config comes from the repository. */
type WorktreeBaseInputs = Pick<IsolationRequest, 'landing' | 'baseOverride' | 'baseBranch'>;

/**
 * The remote and base branch a new worktree is cut from, as creation resolves them.
 * With a remote, the branch is undefined when nothing names one, which leaves it to
 * remote default-branch detection; with none, it is the local base creation would cut
 * from. Exported so a run's definition capture reads the same base its worktree is cut from.
 */
export async function resolveWorktreeBase(
  repoPath: RepoPath,
  worktreeConfig: WorktreeCreateConfig | null,
  inputs: WorktreeBaseInputs
): Promise<
  | { remote: string; branch: string | undefined; source?: BaseBranchSource }
  | { remote: undefined; branch: string; source?: BaseBranchSource }
> {
  const remote = await resolveRemote(repoPath, worktreeConfig?.remote);
  const preferred = preferredBase(inputs, worktreeConfig);
  if (remote.kind === 'remote')
    return {
      remote: remote.name,
      branch: preferred?.branch,
      ...(preferred === undefined ? {} : { source: preferred.source }),
    };
  return {
    remote: undefined,
    branch: await resolveLocalBase(repoPath, preferred),
    ...(preferred === undefined ? {} : { source: preferred.source }),
  };
}

/**
 * `start` is a base the start itself carries. A cut gets an item's landing branch as `landing`;
 * the definitions read (`resolveWorktreeBase`) gets it as `baseOverride`, like an operator's
 * `--base`, a trigger file's base or a restart's recorded one, and cannot tell which it is.
 */
export type BaseBranchSource = 'start' | SettingsBase['source'];

/** A base branch a worktree is cut from, and the setting that named it. */
interface PreferredBase {
  branch: string;
  source: BaseBranchSource;
}

/**
 * Base precedence: an item's landing branch (`landing`) or a per-dispatch --base override
 * (`baseOverride`) wins, then what the project's settings name (`settingsBase`). Undefined
 * means auto-detect: the remote's default branch, or with no remote the current branch.
 */
function preferredBase(
  inputs: WorktreeBaseInputs,
  worktreeConfig: WorktreeCreateConfig | null
): PreferredBase | undefined {
  const given = inputs.landing ?? inputs.baseOverride;
  if (given) return { branch: given, source: 'start' };
  return settingsBase(worktreeConfig?.baseBranch, inputs.baseBranch);
}

/**
 * How to fix a base branch that does not exist, worded for the setting that named it; isolation
 * cannot import core's operator declarations, so the operation is named here. `project` names it.
 */
export function baseBranchFix(
  source: BaseBranchSource,
  project?: { id: string; name: string }
): string {
  switch (source) {
    case 'start':
      return "It is the base this start was given: the one its start named, its item's landing branch, its trigger file's base, or for a restart the base its run started from. Create the branch, or start again with a base that exists (on the CLI: `--base <branch>` on `archon workflow run`, or `archon landing record` for an item's landing branch). A trigger file names it as binding.launch.isolation.baseOverride: correct that in a copy and add it again (on the CLI: `archon trigger add <copy>`), or in the pack that wrote the file.";
    case 'worktree_config':
      return 'It is worktree.baseBranch in .archon/config.yaml: create the branch, or change or remove that setting.';
    case 'project':
      return project === undefined
        ? "It is the project's base branch: create it, or change it with projectSet (on the CLI: `archon project set --project <project> --base-branch <branch>`, or `--clear-base-branch` to follow the remote's default branch)."
        : `It is the base branch of project "${project.name}": create it, or change it with projectSet (on the CLI: \`archon project set --project "${project.id}" --base-branch <branch>\`, or \`--clear-base-branch\` to follow the remote's default branch).`;
  }
}

/** Where a new worktree comes from: a remote to fetch the base from, or a local base. */
export type WorktreeStart = { kind: 'remote'; name: string } | { kind: 'none'; baseBranch: string };

/**
 * What a new worktree needs before anything is created: the remote to fetch from, or,
 * with no remote, a local base branch that has a commit and, when the request names
 * one, a start point that resolves to a commit. Creation calls this first, and trigger
 * preparation calls it before admission, so the two cannot disagree. With a remote the
 * base is left to creation, which fetches it; with none nothing is fetched, so local
 * refs are the whole answer, and an item's landing branch, the one thing that could
 * replace the base at run start, needs a remote.
 *
 * Remote resolution: explicit config (worktree.remote) > auto-detect via
 * chooseRemote() > none when the repository has no remote > actionable
 * error when several remotes leave the choice ambiguous.
 */
export async function checkWorktreeStart(
  repoPath: RepoPath,
  worktreeConfig: WorktreeCreateConfig | null,
  request: IsolationRequest
): Promise<WorktreeStart> {
  const remote = await resolveRemote(repoPath, worktreeConfig?.remote);
  if (remote.kind === 'remote') return remote;
  const baseBranch = await resolveLocalBase(repoPath, preferredBase(request, worktreeConfig));
  const startPoint = requestedStartPoint(request);
  if (startPoint !== undefined && !(await commitOf(repoPath, startPoint))) {
    throw new IsolationFailure(
      'no_local_base',
      `Start point '${startPoint}' does not exist in ${repoPath}, which has no git remote. ` +
        'Pass an existing commit or branch with `--from`.'
    );
  }
  return { kind: 'none', baseBranch };
}

async function resolveRemote(
  repoPath: RepoPath,
  configured?: string
): Promise<{ kind: 'remote'; name: string } | { kind: 'none' }> {
  if (configured) {
    getLog().debug({ repoPath, remote: configured }, 'worktree.remote_from_config');
    return { kind: 'remote', name: configured };
  }

  const choice = await chooseRemote(repoPath);
  if (choice.kind === 'ambiguous') {
    throw new Error(
      `Cannot determine git remote for ${repoPath}: no 'origin' remote found and ` +
        `multiple remotes exist (${choice.remotes.join(', ')}). ` +
        'Set worktree.remote in .archon/config.yaml to specify which remote to use.'
    );
  }
  if (choice.kind === 'remote' && choice.name !== 'origin') {
    // Non-standard remote picked up automatically — log at info so the
    // choice is visible when debugging fetch/push behavior.
    getLog().info({ repoPath, remote: choice.name }, 'worktree.remote_auto_detected');
  }
  return choice;
}

/**
 * The base of a worktree in a repository with no remote: the configured base when
 * one is set, else the checkout's current branch. Nothing is fetched or synced, and
 * a detached HEAD with no configured base is refused rather than guessed.
 */
async function resolveLocalBase(repoPath: RepoPath, preferred?: PreferredBase): Promise<string> {
  if (preferred) {
    if (!(await commitOf(repoPath, `refs/heads/${preferred.branch}`))) {
      throw new MissingLocalBaseError(
        `Base branch '${preferred.branch}' does not exist in ${repoPath}, which has no git remote`,
        preferred.source,
        baseBranchFix(preferred.source)
      );
    }
    return preferred.branch;
  }

  const current = await getCurrentBranchStrict(repoPath);
  if (!current) {
    throw new IsolationFailure(
      'no_local_base',
      `Cannot choose a base for a worktree of ${repoPath}: it has no git remote and HEAD is detached. ` +
        'Check out a branch, pass `--base <branch>`, or set worktree.baseBranch in .archon/config.yaml.'
    );
  }
  const cutFromCommit = await commitOf(repoPath, `refs/heads/${current}`);
  if (!cutFromCommit) {
    throw new IsolationFailure(
      'no_local_base',
      `Cannot create a worktree for ${repoPath}: the current branch '${current}' has no commit yet. ` +
        'Commit once, or pass `--base <branch>`.'
    );
  }
  // The fallback is a choice made for the operator, so it is logged; the run records
  // the base and the cut-from commit as it does for any other base.
  getLog().info(
    { repoPath, baseBranch: current, cutFromCommit },
    'worktree.base_from_current_branch'
  );
  return current;
}

/**
 * The base branch of a start commit, once the commit is in this repository. The run's
 * definitions were read where it was launched, which with `--project` can be another clone
 * than this registered one; then the base branch is fetched here too. A commit the fetch
 * does not bring (the branch was rewritten since), or one missing from a repository with no
 * remote to fetch from, refuses rather than cut from another.
 */
async function ensureStartCommit(
  repoPath: RepoPath,
  startCommit: { commit: string; branch: BranchName },
  remote: WorktreeStart,
  request: IsolationRequest,
  /** The setting that named the base when the definitions were read with these inputs. */
  source: BaseBranchSource | undefined
): Promise<string> {
  const present = async (): Promise<boolean> =>
    (await commitOf(repoPath, startCommit.commit)) !== undefined;
  if (await present()) return startCommit.branch;
  if (remote.kind === 'remote') {
    const base = { branch: startCommit.branch, source };
    await syncWorkspaceBeforeCreate(repoPath, base, remote.name, request);
    if (await present()) return startCommit.branch;
  }
  const fetched =
    remote.kind === 'remote' ? ` even after fetching ${remote.name}/${startCommit.branch}` : '';
  throw new IsolationFailure(
    'start_commit_missing',
    `Commit ${startCommit.commit.slice(0, 12)}, which this run's definitions were read at, is not ` +
      `in ${repoPath}${fetched}. Start the run again.`
  );
}

/** Whether the worktree is cut from the clone Archon made for the project. */
function isManagedClone({ project, canonicalRepoPath }: IsolationRequest): boolean {
  return managedCheckoutPath({ ...project, default_cwd: canonicalRepoPath }) !== null;
}

/**
 * Fetch the base branch before creating a new worktree, so new work starts from the
 * latest code on the base branch. The worktree is cut from `<remote>/<branch>`.
 *
 * Branch resolution:
 * - If `base` is provided: Uses that branch. Fails, with the fix for the setting that
 *   named it when `base.source` is known, if the branch doesn't exist - no silent
 *   fallback to default.
 * - If `base` is omitted: Auto-detects the default branch via git.
 *
 * A failed fetch is fatal: an unknown start-point risks branching from the wrong commit.
 * A clone git refuses to fast-forward is not, since the cut does not read it.
 */
async function syncWorkspaceBeforeCreate(
  repoPath: RepoPath,
  base: { branch: string; source: BaseBranchSource | undefined } | undefined,
  remote: string,
  request: IsolationRequest
): Promise<string> {
  try {
    getLog().debug(
      { repoPath, branch: base?.branch ?? 'auto-detect', remote },
      'workspace_sync_starting'
    );
    // A clone Archon manages follows its base while it holds no work of its own. A repository
    // registered by path is the operator's checkout: it is only fetched, never moved.
    const named = base ? toBranchName(base.branch) : undefined;
    const options = { remote, env: request.remoteEnv };
    const branch = isManagedClone(request)
      ? (await syncWorkspace(repoPath, named, options)).branch
      : await fetchBaseBranch(repoPath, named, options);
    getLog().debug({ repoPath, branch, remote }, 'workspace_synced');
    return branch;
  } catch (error) {
    if (error instanceof CheckoutNotMovedError) {
      getLog().warn({ err: error, repoPath, remote }, 'workspace_checkout_not_moved');
      return error.branch;
    }
    // The named branch is proven absent: the fix is the setting that named it.
    if (error instanceof ConfiguredBaseBranchNotFoundError)
      throw new ConfiguredBaseBranchNotFoundError(
        error.branch,
        error.remote,
        base?.source === undefined ? undefined : baseBranchFix(base.source),
        { cause: error }
      );
    const err = error instanceof Error ? error : new Error(String(error));
    throw new Error(
      `Failed to fetch base branch from '${remote}': ${err.message}. Check your network connection and remote configuration.`,
      { cause: err }
    );
  }
}

/**
 * Copy the files the operator listed under `worktree.copyFiles`, returning the
 * destinations copied and a warning for each copy that failed or was refused. A copy of
 * a file the repository does not ignore shows as untracked; the caller records it so
 * merged cleanup does not count it as work while it stays unchanged
 * (`recordUntrackedCopies` in `@archon/git`).
 *
 * `.archon` used to be copied unconditionally, because it was the only way a
 * workflow's own commands and scripts could be seen from inside the worktree it
 * executed against. That is now handled by the run's own source capture
 * (`@archon/workflows` `workflow-source.ts`), which keeps the source outside the
 * target entirely. The implicit copy is gone because it was never scoped to
 * executable source: it also carried `.archon/.env`, cross-run `state/`, and any
 * other ignored content, overwrote the worktree's own tracked `.archon` files, and
 * put all of it into the target's `git status` and its validators' inputs.
 *
 * An operator who still wants `.archon` (or anything else) in a worktree lists it
 * under `worktree.copyFiles`, which is unchanged and still honored verbatim.
 */
async function copyConfiguredFiles(
  canonicalRepoPath: string,
  worktreePath: string,
  configuredFiles: string[]
): Promise<{ copied: string[]; warnings: string[] }> {
  // Only what the operator explicitly configured. Set deduplicates a repeated entry.
  const copyFiles = [...new Set(configuredFiles)];
  if (copyFiles.length === 0) return { copied: [], warnings: [] };

  const { copied, problems } = await copyWorktreeFiles(canonicalRepoPath, worktreePath, copyFiles);
  if (copied.length > 0) {
    getLog().debug({ worktreePath, copiedCount: copied.length }, 'worktree_files_copied');
  }
  return {
    copied: copied.map(entry => entry.destination),
    warnings: problems.map(problem => copyWarning(problem, configuredFiles)),
  };
}

/** Link `worktree.linkFiles`, returning a warning for each entry that could not be linked. */
async function linkConfiguredFiles(
  canonicalRepoPath: string,
  worktreePath: string,
  configuredFiles: string[]
): Promise<string[]> {
  const linkFiles = [...new Set(configuredFiles)];
  if (linkFiles.length === 0) return [];
  const problems = await linkWorktreeFiles(canonicalRepoPath, worktreePath, linkFiles);
  return problems.map(problem => linkWarning(problem, configuredFiles));
}

/**
 * Initialize git submodules in a worktree when the repo uses them.
 *
 * ENOENT on `.gitmodules` → skip (zero-cost for non-submodule repos).
 * Any other error (EACCES, EIO, git failure, timeout) → throw. Silent
 * success on a half-initialized worktree is the exact class of bug this
 * function exists to prevent; an unreadable `.gitmodules` is materially
 * the same as a failed git op. The thrown error is classified by
 * `classifyIsolationError` into an actionable message.
 */
async function initSubmodules(worktreePath: string, env?: NodeJS.ProcessEnv): Promise<void> {
  try {
    await access(join(worktreePath, '.gitmodules'));
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code === 'ENOENT') {
      return;
    }
    getLog().error({ err, worktreePath }, 'worktree.submodule_check_failed');
    throw new IsolationFailure(
      'submodule_failed',
      `Submodule initialization failed: cannot read .gitmodules (${err.code ?? 'unknown error'})`,
      err
    );
  }

  try {
    await execFileAsync(
      'git',
      ['-C', worktreePath, 'submodule', 'update', '--init', '--recursive'],
      { timeout: 120000, env }
    );
    getLog().info({ worktreePath }, 'worktree.submodule_init_completed');
  } catch (error) {
    const err = error as Error & { stderr?: string };
    getLog().error({ err, worktreePath }, 'worktree.submodule_init_failed');
    const detail = err.stderr?.trim() || err.message;
    throw new IsolationFailure(
      'submodule_failed',
      `Submodule initialization failed: ${detail}`,
      err
    );
  }
}
