/**
 * Deleting a project: what the `projectRemove` operation runs, through its deps, for every
 * surface (the HTTP API, `archon project remove`, MCP and the chat tool).
 * Its worktrees go through the checkout lease before the row goes, so no directory is
 * left behind with nothing pointing at it, and a held one keeps the project.
 */
import { rm, stat } from 'fs/promises';
import { isAbsolute, join } from 'path';
import type { CheckoutHolder, IsolationEnvironmentRow } from '@archon/isolation/types';
import {
  isWorktreeRegistered,
  removeWorktree,
  worktreeRemovalBlocker,
  toRepoPath,
  toWorktreePath,
  type RepoPath,
} from '@archon/git';
import { removalRefused } from '@archon/git/worktree-command';
import { createLogger, isPathInside, type ProjectCheckoutIdentity } from '@archon/paths';
import {
  managedCheckoutPath,
  removeProjectSourceLink,
  storageKeyToRecord,
} from '@archon/paths/archon-paths';
import { canonicalPath } from '@archon/paths/canonical-path';
import { shellWord } from '@archon/paths/shell-word';
import * as codebaseDb from '../db/codebases';
import type { Codebase } from '../schemas/codebase';
import { defaultCwdProblem } from '../utils/codebase-path';
import * as isolationDb from '../db/isolation-environments';
import {
  readCheckoutHolders,
  readClaimableRunPaths,
  readLiveProjectRuns,
} from '../db/isolation-env-users';
import {
  ActiveContainerEnvironmentsError,
  ActiveWorktreeEnvironmentsError,
  WorktreeRegistrationChangedError,
} from '../db/codebase-delete-error';
import { explainWorktreeLink, type LinkedProject } from '../services/worktree-link';
import { unverifiedCheckoutAdvice } from '../services/cleanup/unverified-checkout';
import { projectAtStorageRoot, storageRoot } from '../services/project-registration-identity';
import { operatorDeclarations } from './operator-declarations';

let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('operations.project-delete');
  return cachedLog;
}

/**
 * How a refusal tells the operator to remove the project anyway: the `projectRemove` operation
 * with its input key, and the CLI spelling, which works whatever surface was refused.
 */
function forceRemedy(projectId: string): string {
  const { name, cli } = operatorDeclarations.projectRemove;
  return `${name} with force (on the CLI: \`archon ${cli.command.join(' ')} --project ${shellWord(projectId)} --force\`)`;
}

/** Where a project's checkout lives: one of its worktrees, or its main checkout. */
type HeldCheckout =
  { envId: string; holder: CheckoutHolder } | { envId: null; holder: CheckoutHolder };

/** The project is kept, and nothing was removed: something holds one or more of its checkouts. */
export class ProjectCheckoutsHeldError extends Error {
  constructor(
    projectId: string,
    readonly held: readonly HeldCheckout[]
  ) {
    super(
      `Project kept: ${held
        .map(({ envId, holder }) =>
          envId === null
            ? `its checkout: ${holder.display}`
            : `worktree ${envId}: ${holder.display}`
        )
        .join('; ')}. ` +
        `Wait for that work to finish or release it, or remove the checkouts anyway: ${forceRemedy(projectId)}.`
    );
    this.name = 'ProjectCheckoutsHeldError';
  }
}

/**
 * The project is kept, and nothing was removed: its managed clone holds another project's
 * checkout, which an unforced deletion never removes with it.
 */
export class ProjectCloneHoldsOtherCheckoutsError extends Error {
  constructor(projectId: string, inside: readonly string[]) {
    super(
      `Project kept: its clone holds ${inside.join('; ')}. ` +
        `Remove those first, or remove the clone with them: ${forceRemedy(projectId)}.`
    );
    this.name = 'ProjectCloneHoldsOtherCheckoutsError';
  }
}

/**
 * The project is kept, and nothing was removed: a path the managed-clone check must
 * resolve could not be read, so whether it lies inside the clone is unknown.
 */
export class ProjectClonePathUnreadableError extends Error {
  constructor(
    readonly path: string,
    cause: unknown
  ) {
    const code = (cause as NodeJS.ErrnoException).code ?? String(cause);
    super(
      `Project kept: could not resolve ${path} (${code}) to check whether it lies inside the project's clone. ` +
        'Make that path readable or remove its registration, then retry.',
      { cause }
    );
    this.name = 'ProjectClonePathUnreadableError';
  }
}

/** What a removal that stopped at one worktree had already done. */
interface RemovalProgress {
  /** The worktrees this deletion removed before it, which stay removed. */
  removed?: readonly string[];
  /** The failing worktree's path, when part of it may be gone too. */
  partlyRemoved?: string;
}

/**
 * A worktree could not be removed; the project and that worktree's record are kept.
 * Only a worktree that Git or a check refused is known to be untouched.
 */
export class ProjectWorktreeCleanupError extends Error {
  constructor(
    envId: string,
    cause: unknown,
    { removed = [], partlyRemoved }: RemovalProgress = {}
  ) {
    // The sentence goes on after the reason, which may end with its own period.
    const reason = (cause instanceof Error ? cause.message : String(cause))
      .trim()
      .replace(/\.$/, '');
    const done = [
      ...(removed.length > 0 ? [`Worktrees removed before it: ${removed.join(', ')}.`] : []),
      ...(partlyRemoved
        ? [`Part of this worktree may be gone already; what is left is at ${partlyRemoved}.`]
        : []),
    ];
    super(
      `Failed to clean up worktree ${envId}: ${reason}. ${done.join(' ') || 'Nothing was removed.'} Project kept; resolve the cleanup failure and retry deletion.`,
      { cause }
    );
    this.name = 'ProjectWorktreeCleanupError';
  }
}

/** What is left on disk by design; a removal that finished names it, and so does one that did not. */
type KeptFiles = Pick<ProjectRemoval, 'keptStorage' | 'keptWorktrees'>;

/**
 * The registration is gone, but `leftover` stayed: the project's managed clone, or the `source`
 * link of a project registered by path, which must never be deleted as a directory.
 */
export class ProjectWorkspaceRetainedError extends Error {
  constructor(
    leftover: { kind: 'clone' | 'link'; path: string },
    cause: unknown,
    { keptStorage, keptWorktrees }: KeptFiles = {}
  ) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    super(
      [
        leftover.kind === 'clone'
          ? `Project registration deleted, but workspace removal failed at ${leftover.path} (${reason}). Remove this directory manually after resolving the filesystem error.`
          : `Project registration deleted, but the link at ${leftover.path} could not be removed (${reason}). Delete the link, not what it points to.`,
        ...(keptStorage ? [`Logs, artifacts and state were kept at ${keptStorage}.`] : []),
        ...(keptWorktrees
          ? [`Worktree folders kept: ${keptWorktrees.paths.join(', ')}. ${keptWorktrees.reason}`]
          : []),
      ].join(' '),
      { cause }
    );
    this.name = 'ProjectWorkspaceRetainedError';
  }
}

/**
 * Why `deleteProject` did not finish. `message` is the reason as an operator reads it. HTTP
 * maps the kind to a status with one exhaustive table, so a new kind fails type-check until
 * it has one; the CLI prints the message and names the kind in JSON; chat shows the message.
 *
 * The project registration is kept:
 * `checkouts_held`: a run, a waiting start, or an open ask or wait holds one of its checkouts,
 *   or a run of the project is not terminal.
 * `clone_holds_other_checkouts`: its managed clone holds another project's checkout.
 * `clone_path_unreadable`: a path the managed-clone check must resolve could not be read.
 * `active_containers`: container environments remain.
 * `active_worktrees`: active worktree environments remained when the row was to be deleted.
 * `registration_changed`: a worktree's registration changed, or is being removed, while
 *   the deletion claimed it.
 * `worktree_cleanup_failed`: Git would refuse to remove a worktree (found before anything is
 *   removed), did refuse it, or stopped partway and what is left could not be deleted; that
 *   worktree's record is kept.
 *
 * The project registration is gone:
 * `workspace_retained`: the managed clone, or the `source` link to a checkout, stayed on disk.
 *
 * A refusal does not undo what was removed before it: worktrees removed earlier in the same
 * deletion stay removed.
 */
export type ProjectRemovalRefusal = {
  kind:
    | 'checkouts_held'
    | 'clone_holds_other_checkouts'
    | 'clone_path_unreadable'
    | 'active_containers'
    | 'active_worktrees'
    | 'registration_changed'
    | 'worktree_cleanup_failed'
    | 'workspace_retained';
  message: string;
};

/**
 * The refusal `deleteProject` threw, or undefined for an unexpected error, which the caller
 * rethrows or logs.
 */
export function projectRemovalRefusalOf(error: unknown): ProjectRemovalRefusal | undefined {
  if (!(error instanceof Error)) return undefined;
  const kind = refusalKindOf(error);
  return kind ? { kind, message: error.message } : undefined;
}

function refusalKindOf(error: Error): ProjectRemovalRefusal['kind'] | undefined {
  if (error instanceof ProjectCheckoutsHeldError) return 'checkouts_held';
  if (error instanceof ProjectCloneHoldsOtherCheckoutsError) return 'clone_holds_other_checkouts';
  if (error instanceof ProjectClonePathUnreadableError) return 'clone_path_unreadable';
  if (error instanceof ActiveContainerEnvironmentsError) return 'active_containers';
  if (error instanceof ActiveWorktreeEnvironmentsError) return 'active_worktrees';
  // Also matches its subclass WorktreeRemovalInProgressError.
  if (error instanceof WorktreeRegistrationChangedError) return 'registration_changed';
  if (error instanceof ProjectWorktreeCleanupError) return 'worktree_cleanup_failed';
  if (error instanceof ProjectWorkspaceRetainedError) return 'workspace_retained';
  return undefined;
}

/** What a finished removal left behind. */
export interface ProjectRemoval {
  /** The project's checkout, when it stays on disk because it is not at its managed `source/`. */
  keptCheckout?: string;
  /** The project's storage folder, where its logs, artifacts and state stay. */
  keptStorage?: string;
  /** Worktree folders left on disk because the project's own folder is gone. */
  keptWorktrees?: { reason: string; paths: string[] };
}

const KEPT_WORKTREES_REASON =
  "The project's own folder is gone, so Git cannot tell whether they hold uncommitted work. Check them, and delete them by hand if nothing in them is needed.";

/**
 * Delete a project. Refuses, before removing anything, while active containers remain
 * (ActiveContainerEnvironmentsError); while a run, a waiting start, or open asks or
 * waits hold any of its worktrees, a run without a worktree works in the managed clone
 * this would delete, or any run of the project is not terminal (ProjectCheckoutsHeldError);
 * or while one of its worktrees cannot be removed (`worktreeRemovalBlocker`: locked,
 * initialized submodules, uncommitted work, absent while Git still registers it, or on disk while
 * Git does not; ProjectWorktreeCleanupError). Then removes every worktree, deletes the row, and
 * removes the managed clone, or the `source` link to a checkout registered by path. Logs,
 * artifacts and state stay, and the result names their folder.
 *
 * When the project's own folder is gone there is no Git to ask, so its worktree records go and
 * the worktree folders that are still on disk stay, named in the result. A project whose stored
 * path is not absolute is kept while it has worktrees (ProjectWorktreeCleanupError). `force`
 * skips the holder reads and nothing else: a worktree that cannot be removed still keeps the
 * project.
 *
 * Every worktree's removal claim is taken, and its holders read inside it, before the
 * first worktree is removed, so a holder that appears on any of them after the early read
 * refuses the whole deletion with nothing removed. The managed clone has no registration
 * to claim; its holder read is the early one only.
 *
 * Callers classify what it throws with `projectRemovalRefusalOf`.
 */
export async function deleteProject(
  codebase: Pick<Codebase, 'id'> & ProjectCheckoutIdentity,
  options: { force?: boolean } = {}
): Promise<ProjectRemoval> {
  const force = options.force === true;
  const environments = await isolationDb.listByCodebase(codebase.id);
  const containers = environments.filter(env => env.provider === 'container');
  if (containers.length > 0) {
    throw new ActiveContainerEnvironmentsError(containers.map(env => env.id));
  }
  const worktrees = environments.filter(env => env.provider === 'worktree');
  const problem = defaultCwdProblem(codebase.default_cwd, codebase.name);
  // Git removes a worktree from the project's checkout. A relative path names none, and Git
  // would run in this process's directory, so `force` does not skip this.
  if (problem && worktrees[0]) throw new ProjectWorktreeCleanupError(worktrees[0].id, problem);
  // Resolved before anything is removed, since an invalid key throws. Null is a row with no
  // storage of its own.
  const storage = storageKeyToRecord(codebase) === null ? null : storageRoot(codebase);
  // Null for a checkout registered by path, which stays on disk, forced or not.
  const managedClone = managedCheckoutPath(codebase);
  if (!force) {
    // A clone that is gone or loops has no tree to inspect, and its removal deletes nothing.
    const realClone = managedClone ? await checkoutRealPath(managedClone) : undefined;
    if (realClone) await refuseOtherCheckoutsInClone(codebase.id, realClone);
    await refuseHeldCheckouts(codebase.id, realClone, worktrees);
  }
  const keptPaths = await removeWorktrees(codebase, worktrees, force);

  await codebaseDb.deleteCodebase(codebase.id);
  const kept = await keptFiles(storage, keptPaths);
  if (managedClone) {
    await removeManagedWorkspace(managedClone, kept);
    return kept;
  }
  if (storage) await removeSourceLink(codebase, storage, kept);
  const { default_cwd: path } = codebase;
  if (!isAbsolute(path) || !(await isKept(path))) return kept;
  getLog().info({ path }, 'project.registered_checkout_kept');
  return { keptCheckout: path, ...kept };
}

async function keptFiles(storage: string | null, worktrees: string[]): Promise<KeptFiles> {
  return {
    ...(storage && (await isKept(storage)) ? { keptStorage: storage } : {}),
    ...(worktrees.length > 0
      ? { keptWorktrees: { reason: KEPT_WORKTREES_REASON, paths: worktrees } }
      : {}),
  };
}

/** The project is gone by now, so a path that cannot be read is reported as kept, not thrown. */
function isKept(path: string): Promise<boolean> {
  return checkoutExists(path).catch(() => true);
}

/**
 * The early holder read, for one complete refusal: every holder of the project's own
 * worktrees (read again inside their claims), any run working in the managed clone itself,
 * and any other run of the project that is not terminal, which works in place in its
 * checkout, whether Archon manages that checkout or not, or has not started yet. Other
 * projects inside the clone are refused by refuseOtherCheckoutsInClone, whatever holds them.
 */
async function refuseHeldCheckouts(
  codebaseId: string,
  realClone: string | undefined,
  worktrees: readonly IsolationEnvironmentRow[]
): Promise<void> {
  const held: HeldCheckout[] = [];
  if (realClone) {
    for (const entry of await readClaimableRunPaths()) {
      const real = await checkoutRealPath(entry.path);
      if (real && isPathInside(realClone, real, { includeRoot: true })) {
        held.push({ envId: null, holder: entry.holder });
        break;
      }
    }
  }
  for (const env of worktrees) {
    const { holder } = await readCheckoutHolders(env.id);
    if (holder) held.push({ envId: env.id, holder });
  }
  // A run already named above, by its worktree or the clone, is not named twice.
  const named = new Set(
    held.flatMap(({ holder }) => (holder.reason === 'live_run' ? [holder.runId] : []))
  );
  for (const holder of await readLiveProjectRuns(codebaseId)) {
    if (holder.reason === 'live_run' && !named.has(holder.runId))
      held.push({ envId: null, holder });
  }
  if (held.length > 0) throw new ProjectCheckoutsHeldError(codebaseId, held);
}

/**
 * The clone is removed whole, so an unforced deletion never removes another project's
 * checkout with it: any other registered project, or another project's active worktree,
 * whose real path lies inside the clone's real path keeps the clone, held or not. Paths
 * are compared by their canonical form (`canonicalPath`), so a workspace reached through a
 * symlink and a checkout recorded by its real path still match.
 */
async function refuseOtherCheckoutsInClone(codebaseId: string, realClone: string): Promise<void> {
  const inClone = async (path: string) => {
    const real = await checkoutRealPath(path);
    return real !== undefined && isPathInside(realClone, real, { includeRoot: true });
  };
  const inside: string[] = [];
  for (const other of await codebaseDb.listCodebaseClaims()) {
    if (other.id !== codebaseId && (await inClone(other.default_cwd))) {
      inside.push(`project ${other.name} at ${other.default_cwd}`);
    }
  }
  for (const env of await isolationDb.listActive()) {
    if (env.codebase_id !== codebaseId && (await inClone(env.working_path))) {
      inside.push(`worktree ${env.id} at ${env.working_path}`);
    }
  }
  if (inside.length > 0) throw new ProjectCloneHoldsOtherCheckoutsError(codebaseId, inside);
}

/**
 * A path's canonical form (`canonicalPath`), or undefined when it cannot name a checkout: it
 * is gone, or a symlink loop (ELOOP). Such a registration cannot sit inside the clone, so it
 * never vetoes an unrelated deletion. Any other failure (EACCES, EIO, ...) leaves the
 * question open, and refuses the deletion naming the path.
 */
async function checkoutRealPath(path: string): Promise<string | undefined> {
  // A relative legacy path names no place on disk without a base.
  if (!isAbsolute(path)) return undefined;
  try {
    const real = await canonicalPath(path);
    // A missing path keeps its canonical form, but no checkout is there to protect.
    await stat(real);
    return real;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP') return undefined;
    throw new ProjectClonePathUnreadableError(path, error);
  }
}

type FailedRemoval = { kind: 'failed'; envId: string; error: unknown } & RemovalProgress;

type RemovalOutcome =
  | { kind: 'held'; held: { envId: string; holder: CheckoutHolder } }
  | FailedRemoval
  /** Every record is retired; `kept` are the worktree folders still on disk. */
  | { kind: 'done'; kept: string[] };

interface ClaimedWorktree {
  env: IsolationEnvironmentRow;
  markDestroyed: () => Promise<void>;
}

/**
 * Retire every worktree of the project, and return the folders it left on disk: none, unless the
 * project's own folder is gone. Throws the refusal when one is held or cannot be removed.
 */
async function removeWorktrees(
  codebase: LinkedProject,
  worktrees: readonly IsolationEnvironmentRow[],
  force: boolean
): Promise<string[]> {
  const first = worktrees[0];
  if (!first) return [];
  const hasFolder = await checkoutExists(codebase.default_cwd).catch((error: unknown) => {
    // A folder that cannot be read is not gone.
    throw new ProjectWorktreeCleanupError(first.id, error);
  });
  const outcome = await withEveryClaim(
    worktrees,
    force,
    hasFolder ? claimed => removeCheckouts(codebase, claimed) : retireWithoutRepository
  );
  switch (outcome.kind) {
    case 'held':
      throw new ProjectCheckoutsHeldError(codebase.id, [outcome.held]);
    case 'failed':
      throw new ProjectWorktreeCleanupError(outcome.envId, outcome.error, outcome);
    case 'done':
      return outcome.kept;
  }
}

/**
 * Claim `worktrees[claimed.length]` and the rest through the checkout lease, one claim inside
 * the other, and run `work` inside the innermost one. A held one returns before `work` runs,
 * and every claim `work` does not mark destroyed is released untouched.
 */
async function withEveryClaim(
  worktrees: readonly IsolationEnvironmentRow[],
  force: boolean,
  work: (claimed: readonly ClaimedWorktree[]) => Promise<RemovalOutcome>,
  claimed: readonly ClaimedWorktree[] = []
): Promise<RemovalOutcome> {
  const env = worktrees[claimed.length];
  if (!env) return work(claimed);
  const removal = await isolationDb.withCheckoutRemoval(
    env,
    force ? { force: true } : {},
    markDestroyed => withEveryClaim(worktrees, force, work, [...claimed, { env, markDestroyed }])
  );
  if (removal.kind === 'held') {
    return { kind: 'held', held: { envId: env.id, holder: removal.holder } };
  }
  return removal.result;
}

/**
 * Remove every claimed checkout. One Git would refuse to remove (`worktreeRemovalBlocker`)
 * returns before anything is removed. A Git failure it did not foresee stops the removals
 * there: the worktrees removed before it still retire, the rest keep their registrations.
 */
async function removeCheckouts(
  project: LinkedProject,
  claimed: readonly ClaimedWorktree[]
): Promise<RemovalOutcome> {
  const repo = toRepoPath(project.default_cwd);
  for (const { env } of claimed) {
    const refusal = await removalRefusal(project, env);
    if (refusal) return refusal;
  }
  const removed: string[] = [];
  for (const { env, markDestroyed } of claimed) {
    const refusal = await removalRefusal(project, env);
    if (refusal) return { ...refusal, removed };
    try {
      await removeCheckout(repo, env);
    } catch (error) {
      getLog().warn({ err: error, path: env.working_path }, 'project.worktree_remove_failed');
      const failed: FailedRemoval = { kind: 'failed', envId: env.id, error, removed };
      return removalRefused(error) ? failed : { ...failed, partlyRemoved: env.working_path };
    }
    await markDestroyed();
    removed.push(env.id);
    getLog().info({ path: env.working_path }, 'project.worktree_removed');
  }
  return { kind: 'done', kept: [] };
}

/**
 * Retire the worktrees of a project whose own folder is gone. No Git can say whether a folder
 * that is still there holds uncommitted work, so each stays on disk. Every folder is looked for
 * before the first record goes, so one that cannot be read changes nothing.
 */
async function retireWithoutRepository(
  claimed: readonly ClaimedWorktree[]
): Promise<RemovalOutcome> {
  const kept: string[] = [];
  for (const { env } of claimed) {
    try {
      if (await checkoutExists(env.working_path)) kept.push(env.working_path);
    } catch (error) {
      return { kind: 'failed', envId: env.id, error };
    }
  }
  for (const { env, markDestroyed } of claimed) {
    await markDestroyed();
    getLog().info(
      { path: env.working_path, kept: kept.includes(env.working_path) },
      'project.worktree_retired_without_repository'
    );
  }
  return { kind: 'done', kept };
}

/** Whether a checkout is on disk; an error other than its absence propagates. */
function checkoutExists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
      throw error;
    }
  );
}

/** What the operator does about a worktree folder Git does not list. */
function leftoverAdvice(path: string): string {
  return unverifiedCheckoutAdvice(path, 'remove the project again');
}

/**
 * Why a checkout cannot be removed, forced or not, as `worktreeRemovalBlocker` says; null when
 * it can. One Git does not list may be the rest of an earlier removal.
 */
async function removalRefusal(
  project: LinkedProject,
  env: IsolationEnvironmentRow
): Promise<FailedRemoval | null> {
  const failed = (error: unknown): FailedRemoval => ({ kind: 'failed', envId: env.id, error });
  const path = env.working_path;
  const worktree = toWorktreePath(path);
  try {
    const blocker = await worktreeRemovalBlocker(toRepoPath(project.default_cwd), worktree);
    if (!blocker) return null;
    const reason = `Git will not remove the checkout at ${path}: ${blocker.message}`;
    return blocker.kind === 'unregistered'
      ? { ...failed(new Error(`${reason}. ${leftoverAdvice(path)}`)), partlyRemoved: path }
      : failed(new Error(reason));
  } catch (error) {
    return failed(await explainWorktreeLink(error, worktree, project));
  }
}

async function removeCheckout(repo: RepoPath, env: IsolationEnvironmentRow): Promise<void> {
  if (await checkoutExists(env.working_path)) {
    const removal = await removeWorktree(repo, toWorktreePath(env.working_path));
    if (removal.kind === 'left')
      throw new Error(`${removal.message}. ${leftoverAdvice(env.working_path)}`);
  }
  // Verification: the removal took the registration with it.
  if (await isWorktreeRegistered(repo, env.working_path)) {
    throw new Error('Checkout is still registered with Git');
  }
}

async function removeManagedWorkspace(path: string, kept: KeptFiles): Promise<void> {
  try {
    await rm(path, { recursive: true, force: true });
    getLog().info({ path }, 'project.workspace_removed');
  } catch (error) {
    getLog().warn({ err: error, path }, 'project.workspace_remove_failed');
    throw new ProjectWorkspaceRetainedError({ kind: 'clone', path }, error, kept);
  }
}

/**
 * Remove the link to the checkout, so that the project can be added again. Under the
 * registration lock, and only while no project added since the row went has this storage.
 */
async function removeSourceLink(
  codebase: ProjectCheckoutIdentity,
  storage: string,
  kept: KeptFiles
): Promise<void> {
  try {
    await codebaseDb.withRegistrationLock(async registered => {
      if (!projectAtStorageRoot(storage, registered)) await removeProjectSourceLink(codebase);
    });
  } catch (error) {
    const path = join(storage, 'source');
    getLog().warn({ err: error, path }, 'project.source_link_remove_failed');
    throw new ProjectWorkspaceRetainedError({ kind: 'link', path }, error, kept);
  }
}
