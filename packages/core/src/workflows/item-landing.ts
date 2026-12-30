/**
 * The landing branch a fresh run on an item starts from, checked against the remote the
 * worktree would be cut from. Both start paths (a trigger-file stage, a hand start with
 * `--item`) call this before any node runs, so a missing branch refuses the run instead of
 * cutting it from the base. A start never creates the branch: only `createLandingBranch`,
 * behind `archon landing record --from`, does, from a start point its caller names.
 */
import {
  execFileAsync,
  fetchWithRetry,
  getDefaultRemote,
  GitFailure,
  inspectRemoteBranch,
  InvalidBaseBranchError,
  toRepoPath,
  type RepoPath,
} from '@archon/git';
import { landingSourceText, resolveItemLanding } from '@archon/workflows/item-landing';
import { RunPreflightRefusedError } from '@archon/workflows/run-preflight-refusal';
import type { ResolvedItemLanding } from '@archon/workflows/schemas/item-landing';
import { projectSelector } from '@archon/workflows/schemas/registered-project';
import type { WorkflowItem } from '@archon/workflows/schemas/workflow-run';
import { shellWord } from '@archon/paths/shell-word';
import type { IWorkflowStore } from '@archon/workflows/store';
import { z } from 'zod';
import { loadRepoConfig } from '../config/config-loader';
import type { Codebase } from '../schemas/codebase';
import { type RemoteReadIdentity, unreadableRemoteText } from './remote-read';

/** The item's landing branch cannot be used: not on the remote, unreadable, or the run works in place. */
export class LandingBranchRefusedError extends RunPreflightRefusedError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'LandingBranchRefusedError';
  }
}

function describe(item: WorkflowItem, landing: ResolvedItemLanding): string {
  const source =
    landing.from.kind === 'own' ? 'recorded on it' : `from ${landingSourceText(landing)}`;
  return `Item '${item.key}' lands on '${landing.branch}' (${source})`;
}

/**
 * Refuse a run on `item` that would work in place: it cannot be cut from the landing
 * branch, and reporting the branch as `$BASE_BRANCH` over another checkout is the mismatch
 * the landing branch exists to remove. `--base` is refused there for the same reason.
 */
export function refuseInPlaceLanding(item: WorkflowItem, landing: ResolvedItemLanding): never {
  throw new LandingBranchRefusedError(
    `${describe(item, landing)}, but this run would work in place, not in a worktree cut from it. Run it with worktree isolation; the run is refused.`
  );
}

/**
 * The command that creates `branch` on the remote of `project` (`projectSelector`) and records it on
 * item `itemKey`. A branch such as `feat/$USER` is valid to git, so the values are
 * shell-quoted when they need it.
 */
export function landingCreateCommand(project: string, itemKey: string, branch: string): string {
  return `archon landing record --project ${shellWord(project)} --item ${shellWord(itemKey)} --branch ${shellWord(branch)} --from <start-point>`;
}

/**
 * The remote a landing branch lives on: the one a run's worktree is cut from, so creating
 * the branch and starting a run on it can never pick different remotes. `refuse` turns
 * the problem into its caller's error.
 */
async function landingRemote(
  codebase: Pick<Codebase, 'kind' | 'name' | 'default_cwd'>,
  refuse: (problem: string) => Error
): Promise<{ repoPath: RepoPath; remote: string }> {
  if (codebase.kind === 'folder')
    throw refuse(`project '${codebase.name}' is a folder with no git branches`);
  const repoPath = toRepoPath(codebase.default_cwd);
  const config = await loadRepoConfig(codebase.default_cwd);
  const remote = config.worktree?.remote ?? (await getDefaultRemote(repoPath));
  if (!remote)
    throw refuse(`project '${codebase.name}' has no remote to cut it from; set worktree.remote`);
  return { repoPath, remote };
}

/**
 * Whether `remote` has `branch`. `refuse` turns an unreadable remote, or a recorded name
 * git refuses as a branch, into the caller's error.
 */
async function landingOnRemote(
  repoPath: RepoPath,
  remote: string,
  branch: string,
  refuse: (problem: string, options?: ErrorOptions) => Error,
  identity?: RemoteReadIdentity
): Promise<boolean> {
  const read = await inspectRemoteBranch(
    { kind: 'local', repoPath, remote, env: identity?.env },
    branch
  ).catch((error: unknown) => {
    if (error instanceof InvalidBaseBranchError)
      throw refuse(`'${branch}' is not a valid branch name`, { cause: error });
    throw error;
  });
  if (read.status === 'unavailable')
    throw refuse(
      `remote '${remote}' could not be read: ${unreadableRemoteText(identity, read.evidence)}`,
      read.failure ? { cause: read.failure } : undefined
    );
  return read.exists;
}

/** How the remote check of a run's landing branch is made, or skipped. */
export interface LandingCheck {
  /**
   * A branch an earlier read already found on the remote: when the item still lands on it,
   * it is taken without reading the remote again.
   */
  checkedLanding?: string;
  /**
   * Who the remote read authenticates as: the launching user's GitHub credential, or its
   * scrub (`remoteReadIdentity`). Called only when the remote is read, so a start on no item
   * resolves no credential. This process when unset.
   */
  remoteIdentity?: () => Promise<RemoteReadIdentity>;
}

/**
 * Resolve where a run on `item` lands and check that the branch is on the remote. Null
 * when nothing records a branch, so the run takes its base as it would without an item.
 */
export async function resolveRunLanding(
  store: Pick<IWorkflowStore, 'getItemLanding' | 'listItemLinks' | 'getProjectByKey'>,
  codebase: Pick<Codebase, 'kind' | 'name' | 'default_cwd'>,
  item: WorkflowItem,
  { checkedLanding, remoteIdentity }: LandingCheck
): Promise<ResolvedItemLanding | null> {
  const landing = await resolveItemLanding(store, item);
  if (landing === null || landing.branch === checkedLanding) return landing;
  const subject = describe(item, landing);
  const refuse = (problem: string, options?: ErrorOptions) =>
    new LandingBranchRefusedError(`${subject}, but ${problem}. The run is refused.`, options);
  const { repoPath, remote } = await landingRemote(codebase, refuse);
  const identity = await remoteIdentity?.();
  if (!(await landingOnRemote(repoPath, remote, landing.branch, refuse, identity))) {
    const owner = landing.from.kind === 'own' ? item : landing.from.item;
    const project = projectSelector(
      owner.projectKey,
      await store.getProjectByKey(owner.projectKey)
    );
    throw new LandingBranchRefusedError(
      `${subject}, but '${landing.branch}' is not on remote '${remote}'. The run is refused. Record another branch, or create this one with: ${landingCreateCommand(project, owner.key, landing.branch)}`
    );
  }
  return landing;
}

/** What creating a landing branch did: pushed it from a commit, or found it already there. */
export const createdLandingBranchSchema = z.discriminatedUnion('status', [
  z.object({ remote: z.string(), status: z.literal('created'), commit: z.string() }),
  z.object({ remote: z.string(), status: z.literal('exists') }),
]);
export type CreatedLandingBranch = z.infer<typeof createdLandingBranchSchema>;

/**
 * Creating a landing branch failed; nothing was recorded. `problem` says whose it is: the
 * start point names no commit (`start_point`), or the project's remote could not take the
 * branch (`remote`).
 */
export class LandingBranchCreateError extends Error {
  constructor(
    message: string,
    readonly problem: 'start_point' | 'remote',
    options?: ErrorOptions
  ) {
    super(message, options);
    this.name = 'LandingBranchCreateError';
  }
}

/**
 * Create `branch` on the project's landing remote at `startPoint`, which resolves in the
 * project's repository after a fetch, as `workflow run --from` does. A branch already on
 * the remote is left where it is and reported as `exists`.
 */
export async function createLandingBranch(
  codebase: Pick<Codebase, 'kind' | 'name' | 'default_cwd'>,
  branch: string,
  startPoint: string
): Promise<CreatedLandingBranch> {
  const subject = `Creating '${branch}' from '${startPoint}'`;
  const refuse = (problem: string, options?: ErrorOptions) =>
    new LandingBranchCreateError(`${subject}, but ${problem}.`, 'remote', options);
  const { repoPath, remote } = await landingRemote(codebase, refuse);
  const read = (): Promise<boolean> => landingOnRemote(repoPath, remote, branch, refuse);
  if (await read()) return { remote, status: 'exists' };

  await fetchWithRetry(repoPath, ['--no-tags', remote], { timeout: 60000 });
  let commit: string;
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['-C', repoPath, 'rev-parse', '--verify', '--end-of-options', `${startPoint}^{commit}`],
      { timeout: 10000 }
    );
    commit = stdout.trim();
  } catch (error) {
    // Git ran and could not resolve it; a spawn failure or timeout is not a bad start point.
    if (!(error instanceof GitFailure) || typeof error.code !== 'number' || error.killed)
      throw error;
    throw new LandingBranchCreateError(
      `Start point '${startPoint}' does not name a commit in project '${codebase.name}'.`,
      'start_point',
      { cause: error }
    );
  }
  // The lease with an empty expected value makes git refuse a ref the remote already has; a
  // plain push would fast-forward an existing branch to a descendant start point.
  const ref = `refs/heads/${branch}`;
  try {
    await execFileAsync(
      'git',
      [
        '-C',
        repoPath,
        'push',
        '--porcelain',
        `--force-with-lease=${ref}:`,
        '--',
        remote,
        `${commit}:${ref}`,
      ],
      { timeout: 60000 }
    );
    return { remote, status: 'created', commit };
  } catch (error) {
    if (!(error instanceof GitFailure) || typeof error.code !== 'number' || error.killed)
      throw error;
    // Git's rejection text is not classified: reading the remote again tells a caller that
    // created the branch first from a push that failed.
    if (await read()) return { remote, status: 'exists' };
    throw new LandingBranchCreateError(
      `${subject}, but the push to remote '${remote}' failed: ${error.message}`,
      'remote',
      { cause: error }
    );
  }
}
