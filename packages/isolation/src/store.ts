import { tellOperator } from '@archon/paths/operator-warning';
import { randomUUID } from 'node:crypto';
import {
  isSameWorktreePath,
  toRepoPath,
  toWorktreePath,
  verifyWorktreeOwnership,
} from '@archon/git';
import type { BranchName, RepoPath } from '@archon/git';
import { createLogger } from '@archon/paths';
import {
  WORKTREE_REGISTRATION_ID,
  sameWorktreeRegistration,
  worktreeRegistrationMetadata,
  WORKTREE_BASE_BRANCH,
} from './types';
import type {
  IsolationEnvironmentRow,
  CreateEnvironmentParams,
  IsolationWorkflowType,
  IIsolationProvider,
  WorktreeCreationEnvironment,
  CheckoutHolder,
  CheckoutRemoval,
  CheckoutRemovalLease,
} from './types';

export interface IIsolationStore {
  getById(id: string): Promise<IsolationEnvironmentRow | null>;
  findActiveByWorkflow(
    codebaseId: string,
    workflowType: IsolationWorkflowType,
    workflowId: string
  ): Promise<IsolationEnvironmentRow | null>;
  listActive(): Promise<readonly IsolationEnvironmentRow[]>;
  create(env: CreateEnvironmentParams): Promise<IsolationEnvironmentRow>;
  /** With an observed row, merge atomically only if its active worktree registration is unchanged. */
  updateMetadata(
    id: string,
    metadata: Record<string, unknown>,
    observed?: IsolationEnvironmentRow
  ): Promise<void>;
  /**
   * Set a container environment's status. Containers only: a worktree's registration is
   * retired only through `withCheckoutRemoval`, which reads its holders first.
   */
  updateStatus(id: string, status: IsolationEnvironmentRow['status']): Promise<void>;
  /**
   * Who holds environment `envId`'s checkout (see checkout-lease.ts), or null: the newest
   * run that holds it, else the start or asks it is promised to. `excludeRunId` leaves out a
   * run still deciding about its own checkout. `handoffOnly` reads only the promise, whatever
   * run also holds the checkout.
   */
  readCheckoutHolder(
    envId: string,
    options?: { excludeRunId?: string; handoffOnly?: boolean }
  ): Promise<CheckoutHolder | null>;
  /**
   * The only way to claim a checkout for removal. Commits a claim on the observed active
   * registration first, then, unless `lease.force`, reads the holders inside the claim and
   * refuses with the one it finds, releasing the claim. A holder that committed before the
   * claim is seen by that read; adoption, replacement registration, and the starts the
   * claim fences refuse after it. Otherwise runs `remove` and retires the registration only
   * if `remove` resolved after calling `markDestroyed`; else it stays active. Throws
   * WorktreeRegistrationChangedError when the observed registration was replaced, and its
   * WorktreeRemovalInProgressError subclass when another live process holds the claim.
   */
  withCheckoutRemoval<T>(
    observed: IsolationEnvironmentRow,
    lease: CheckoutRemovalLease,
    remove: (markDestroyed: () => Promise<void>) => Promise<T>
  ): Promise<CheckoutRemoval<T>>;
  countActiveByCodebase(codebaseId: string): Promise<number>;
}

/** Reuse must not revoke the creation proof used by the run that created the checkout. */
export async function recordWorktreeAdoption(
  store: Pick<IIsolationStore, 'updateMetadata'>,
  env: IsolationEnvironmentRow,
  repoPath: string
): Promise<IsolationEnvironmentRow> {
  if (env.provider !== 'worktree') return env;
  await verifyWorktreeOwnership(toWorktreePath(env.working_path), toRepoPath(repoPath));
  const metadata = { adopted: true, [WORKTREE_REGISTRATION_ID]: randomUUID() };
  await store.updateMetadata(env.id, metadata, env);
  createLogger('isolation.store').warn(
    {
      envId: env.id,
      codebaseId: env.codebase_id,
      workflowType: env.workflow_type,
      identifier: env.workflow_id,
      branchName: env.branch_name,
      worktreePath: env.working_path,
    },
    'worktree_adopted'
  );
  return { ...env, metadata: { ...env.metadata, ...metadata } };
}

/**
 * Register a worktree the provider just returned, so `isolation list`, `cleanup` and
 * `complete` see it. Every path that creates a worktree registers it through here.
 *
 * A failed insert may have committed. Preserve a checkout with a matching active
 * registration changed since creation began, or when the store cannot be read.
 * Unchanged older registrations describe the missing prior checkout.
 * Rethrow the insert error even if cleanup fails.
 */
export async function registerWorktree(
  deps: {
    store: Pick<IIsolationStore, 'create' | 'listActive'>;
    registrationsBeforeCreation: readonly IsolationEnvironmentRow[];
    provider: Pick<IIsolationProvider, 'destroy'>;
  },
  env: WorktreeCreationEnvironment,
  canonicalRepoPath: RepoPath,
  record: Omit<CreateEnvironmentParams, 'provider' | 'working_path' | 'branch_name'>
): Promise<IsolationEnvironmentRow> {
  try {
    return await deps.store.create({
      ...record,
      provider: 'worktree',
      working_path: env.workingPath,
      branch_name: env.branchName,
      // The creation provenance keys always win over caller metadata.
      metadata: {
        ...record.metadata,
        ...worktreeRegistrationMetadata(env.metadata),
        ...(env.resolvedBaseBranch ? { [WORKTREE_BASE_BRANCH]: env.resolvedBaseBranch } : {}),
      },
    });
  } catch (storeError) {
    const err = storeError instanceof Error ? storeError : new Error(String(storeError));
    createLogger('isolation.store').error(
      {
        err,
        errorType: err.constructor.name,
        worktreePath: env.workingPath,
        codebaseId: record.codebase_id,
      },
      'isolation_store_create_failed'
    );
    if (env.metadata.provenance === 'created') {
      let active: readonly IsolationEnvironmentRow[];
      try {
        active = await deps.store.listActive();
      } catch (lookupError) {
        createLogger('isolation.store').error(
          { err: lookupError, worktreePath: env.workingPath },
          'isolation_store_rollback_unconfirmed'
        );
        tellOperator(
          `The worktree ${env.workingPath} was kept, because whether it is in use could not be read: ${(lookupError as Error).message}`
        );
        throw storeError;
      }
      const retained = active.find(
        row =>
          isSameWorktreePath(row.working_path, env.workingPath) &&
          !deps.registrationsBeforeCreation.some(old => sameWorktreeRegistration(row, old))
      );
      if (retained) {
        createLogger('isolation.store').warn(
          { envId: retained.id, worktreePath: env.workingPath },
          'isolation_store_rollback_skipped_registered'
        );
        throw storeError;
      }
      // Registration and removal share no ownership claim. The window for an
      // adoption after this final recheck and before removal is accepted.
      await removeCreatedWorktree(deps.provider, env.workingPath, {
        canonicalRepoPath,
        creationId: env.metadata.creationId,
        ...(env.metadata.branchCreated ? { branchName: env.branchName } : {}),
      });
    }
    throw storeError;
  }
}

/**
 * Remove a worktree this caller created and verify it is gone.
 * Logs and returns false on any failure instead of throwing.
 *
 * The creation id proves only that the caller created the checkout, not the branch:
 * a same-repo PR or a reused branch name checks out a local branch that may already
 * exist and hold unpushed work. Callers pass `branchName` only when the provider
 * reports `branchCreated`.
 */
export async function removeCreatedWorktree(
  provider: Pick<IIsolationProvider, 'destroy'>,
  worktreePath: string,
  proof: { canonicalRepoPath: RepoPath; creationId: string; branchName?: BranchName }
): Promise<boolean> {
  const log = createLogger('isolation.store');
  try {
    const result = await provider.destroy(worktreePath, { ...proof, force: true });
    if (!result.worktreeRemoved || !result.directoryClean) {
      throw new Error(
        `Worktree cleanup incomplete at ${worktreePath}: ${result.warnings.join('; ')}`
      );
    }
    log.info({ worktreePath }, 'isolation_orphan_cleanup_completed');
    return true;
  } catch (cleanupError) {
    const err = cleanupError instanceof Error ? cleanupError : new Error(String(cleanupError));
    log.error(
      { err, errorType: err.constructor.name, worktreePath },
      'isolation_orphan_cleanup_failed'
    );
    tellOperator(`The worktree ${worktreePath} was left behind: ${err.message}`);
    return false;
  }
}
