/**
 * Isolation Provider Abstraction Types
 *
 * Platform-agnostic interfaces for workflow isolation mechanisms.
 * Git worktrees are the default implementation, but the abstraction
 * enables future strategies (containers, VMs).
 */

import { isDeepStrictEqual } from 'node:util';
import type { RepoPath, BranchName } from '@archon/git';
import type { ExecutionContext } from '@archon/provider-contract';
import type { ProcessOwner } from '@archon/paths/process-owner';
import type {
  OverlayMode,
  WriteBackFinalizeResult,
  WriteBackApplySummary,
} from '@archon/workflows/container-context';

// Isolation backends implement the engine-owned write-back port.
export type { ExecutionContext, WriteBackFinalizeResult, WriteBackApplySummary };

// --- Provider Types ---

export const ISOLATION_PROVIDER_TYPES = ['worktree', 'container', 'vm', 'remote'] as const;
export type IsolationProviderType = (typeof ISOLATION_PROVIDER_TYPES)[number];

export const ISOLATION_WORKFLOW_TYPES = ['issue', 'pr', 'review', 'thread', 'task'] as const;
export type IsolationWorkflowType = (typeof ISOLATION_WORKFLOW_TYPES)[number];

export const ENVIRONMENT_STATUSES = ['active', 'destroyed'] as const;
export type EnvironmentStatus = (typeof ENVIRONMENT_STATUSES)[number];

// --- Isolation Request Types (Discriminated Union) ---

interface IsolationRequestBase {
  /** Database ID for the codebase */
  codebaseId: string;

  /**
   * Codebase name in "owner/repo" format.
   * When present, used to resolve the project-scoped worktree path directly,
   * even for locally-registered repos whose path doesn't start with workspacesPath.
   */
  codebaseName?: string;

  /**
   * Absolute, resolved filesystem path to a registered repository checkout.
   *
   * "Canonical" means the real path with symlinks resolved and `~` expanded
   * (e.g., `/home/user/.archon/workspaces/owner/repo/source`). This must
   * This normally points to the primary checkout. A repository created with
   * `--separate-git-dir` does not record a reverse primary-checkout path, so an
   * exactly registered linked checkout is also a valid Git worktree-operation
   * anchor.
   *
   * Use `getCanonicalRepoPath()` when Git can resolve a primary checkout; keep
   * an exact registered checkout when it returns its typed unavailable result.
   */
  canonicalRepoPath: RepoPath;

  /**
   * Preferred base branch for new worktrees when repo config does not override
   * it (`worktree.baseBranch` still wins).
   *
   * Populated from the registered codebase's stored `default_branch` so
   * locally-registered repos with non-main defaults do not depend on
   * `origin/HEAD` being set for auto-detection.
   */
  baseBranch?: BranchName;

  /**
   * Per-dispatch base-branch override (from the CLI `--base <branch>` flag).
   *
   * The top precedence level for base resolution: it wins over both repo config
   * (`worktree.baseBranch`) and the codebase-default `baseBranch` above, so
   * parallel epic slices can each cut from — and target a PR at — a different
   * base. Absent for ordinary dispatches (base then falls back to config →
   * codebase default → git auto-detect).
   */
  baseOverride?: BranchName;

  /**
   * A fresh cut from the landing branch of the item the run is on. Its branch outranks
   * `baseOverride`; see `WorktreeLanding`.
   */
  landing?: WorktreeLanding;

  description?: string;
}

/**
 * The landing branch of the item a fresh run is on, with the env the landing check read
 * the remote with (the launching user's credential, or its scrub). Every remote read and
 * fetch of the cut uses that env. An Archon-managed clone's own checkout is only fetched
 * for it, never reset onto it: the branch belongs to one item, not to the clone.
 */
export interface WorktreeLanding {
  branch: BranchName;
  remoteEnv: NodeJS.ProcessEnv;
}

export interface IssueIsolationRequest extends IsolationRequestBase {
  workflowType: 'issue';
  identifier: string;
}

/**
 * A pull request's head commit, and the ref in the repository's remote that the forge keeps
 * at that head wherever the head branch lives, so fetching `ref` brings `commit` here.
 */
export interface PrHeadFetch {
  commit: string;
  ref: string;
}

export interface PRIsolationRequest extends IsolationRequestBase {
  workflowType: 'pr';
  identifier: string;
  /** The actual branch name of the PR (required for PR workflows) */
  prBranch: BranchName;
  /** The head a fork PR is checked out at, as the forge reported it. Required for a fork PR. */
  head?: PrHeadFetch;
  /** True if PR is from a fork (affects branch strategy) */
  isForkPR: boolean;
}

export interface ReviewIsolationRequest extends IsolationRequestBase {
  workflowType: 'review';
  identifier: string;
}

export interface ThreadIsolationRequest extends IsolationRequestBase {
  workflowType: 'thread';
  /** Thread ID (will be hashed for branch name) */
  identifier: string;
}

export type TaskBranchSelection =
  | { kind: 'new'; branch?: BranchName; fromBranch?: BranchName }
  | { kind: 'existing'; branch: BranchName };

export interface TaskIsolationRequest extends IsolationRequestBase {
  workflowType: 'task';
  /** Task identifier (will be slugified for branch name unless a branch is specified). */
  identifier: string;
  /** Whether this task creates a branch or continues an exact existing branch. */
  taskBranch?: TaskBranchSelection;
  /**
   * The base commit the run's definitions were captured at, already fetched. A branch cut
   * here starts at this commit and the provider fetches nothing, so the run's code and its
   * definitions come from one commit. Ignored when the task continues an existing branch,
   * names a `fromBranch`, or names a branch that already exists.
   */
  startCommit?: { commit: string; branch: BranchName };
  /**
   * Check this task out detached at a pull request's head commit, fetching `ref` from the
   * remote when the commit is not here yet. The lane names the commit as `fromBranch`; the
   * task's new branch is cut there to hold it, and HEAD is left on no branch.
   */
  prHead?: PrHeadFetch;
}

export type IsolationRequest =
  | IssueIsolationRequest
  | PRIsolationRequest
  | ReviewIsolationRequest
  | ThreadIsolationRequest
  | TaskIsolationRequest;

// --- Isolated Environment Types ---

export interface AdoptedWorktreeMetadata {
  provenance: 'adopted';
  adopted: true;
  adoptedFrom?: 'path' | 'branch';
  request?: IsolationRequest;
}

export interface CreatedWorktreeMetadata {
  provenance: 'created';
  adopted: false;
  creationId: string;
  /**
   * True only when this creation made the checked-out branch. False when an existing
   * local branch was checked out, since it may hold work this creation does not own.
   */
  branchCreated: boolean;
  request?: IsolationRequest;
  /**
   * The commit the branch was cut from; absent when an existing branch was checked out.
   */
  cutFromCommit?: string;
}

export type WorktreeMetadata = AdoptedWorktreeMetadata | CreatedWorktreeMetadata;

interface IsolatedEnvironmentBase {
  /** For worktrees, this is the filesystem path */
  id: string;
  workingPath: string;
  status: EnvironmentStatus;
  /**
   * For worktrees, set to current time since git doesn't store creation timestamps.
   * For accurate timestamps, store in database.
   */
  createdAt: Date;
  /** Non-fatal warnings to surface to the user after successful creation */
  warnings?: string[];
}

export interface WorktreeEnvironment<Metadata extends WorktreeMetadata = WorktreeMetadata>
  extends IsolatedEnvironmentBase {
  provider: 'worktree';
  branchName: BranchName;
  metadata: Metadata;
}

export type WorktreeCreationEnvironment = WorktreeEnvironment<
  CreatedWorktreeMetadata | AdoptedWorktreeMetadata
> & {
  /** Transient reporting base; absent when the original base of a reused branch is unknown. */
  resolvedBaseBranch?: string;
};

/**
 * Isolation-record metadata carrying a worktree's creation proof (null when adopted)
 * and whether that creation made the checked-out branch.
 */
export interface WorktreeRegistrationMetadata {
  adopted: boolean;
  worktree_creation_id: string | null;
  worktree_branch_created: boolean;
}

/** The one encoding of creation provenance every isolation-record writer persists. */
export function worktreeRegistrationMetadata(
  metadata: WorktreeCreationEnvironment['metadata']
): WorktreeRegistrationMetadata {
  return metadata.provenance === 'created'
    ? {
        adopted: metadata.adopted,
        worktree_creation_id: metadata.creationId,
        worktree_branch_created: metadata.branchCreated,
      }
    : { adopted: metadata.adopted, worktree_creation_id: null, worktree_branch_created: false };
}

/**
 * Metadata key for the base a created worktree was cut from, so a run that reuses the
 * worktree reports the same `$BASE_BRANCH` without a remote to detect it from.
 */
export const WORKTREE_BASE_BRANCH = 'worktree_base_branch';

/** The base a reused worktree was cut from; undefined for records written before it was kept. */
export function readWorktreeBaseBranch(metadata: Record<string, unknown>): string | undefined {
  const base = metadata[WORKTREE_BASE_BRANCH];
  return typeof base === 'string' && base ? base : undefined;
}

/** Read the creation proof that worktreeRegistrationMetadata persisted. */
export function readWorktreeCreationId(metadata: Record<string, unknown>): string | null {
  const id = (metadata as Partial<WorktreeRegistrationMetadata>).worktree_creation_id;
  return typeof id === 'string' ? id : null;
}

/**
 * Whether the record's creation made its branch. A record written before this was
 * persisted reads as not created: its branch may hold work nobody else has, and a
 * kept branch costs a `git branch -D` while a deleted one may cost the work.
 */
export function readWorktreeBranchCreated(metadata: Record<string, unknown>): boolean {
  return (metadata as Partial<WorktreeRegistrationMetadata>).worktree_branch_created === true;
}

// --- Provider Interface ---

export interface DestroyOptions {
  force?: boolean;
}

export interface WorktreeDestroyOptions extends DestroyOptions {
  /** Expected creation proof; required to remove a present checkout outside guarded release. */
  creationId?: string;
  /**
   * Remove a checkout Archon created, with force, after proving its creation ID.
   * `beforeRemove` runs while the checkout is locked against adoption; throwing
   * refuses the removal and drops the lock.
   */
  guardedRemoval?: { creationId: string; beforeRemove: () => Promise<void> };
  branchName?: BranchName;
  /**
   * Remove the worktree even while it is locked. Implies `force`: `git worktree
   * remove` refuses a locked worktree unless forced twice. Only the call holding
   * the lock may pass this — for anyone else, a lock means "not yours".
   */
  removeLocked?: boolean;
  /** Expected repository; required for present-checkout removal and absent-path branch cleanup. */
  canonicalRepoPath?: RepoPath;
  /** Delete the remote branch (best-effort, e.g., after PR merge) */
  deleteRemoteBranch?: boolean;
  /** Git remote name for remote branch deletion (default: 'origin') */
  remote?: string;
}

/**
 * Communicates partial failures from best-effort cleanup operations.
 * All fields reflect what actually happened during destruction.
 */
export interface DestroyResult {
  worktreeRemoved: boolean;
  /** null = no branch specified */
  branchDeleted: boolean | null;
  /** null = not requested */
  remoteBranchDeleted: boolean | null;
  directoryClean: boolean;
  warnings: string[];
}

/**
 * Provider interface for isolation strategies.
 *
 * Manages the lifecycle of isolated development environments:
 * create -> use -> destroy. Git worktrees are the default (and currently
 * only) implementation.
 *
 * Error contract:
 * - `create` throws on failure (caller should surface to user)
 * - `destroy` returns a `DestroyResult` with partial-failure details
 * - `healthCheck` returns false if missing, throws on permission errors
 */
export interface IIsolationProvider {
  readonly providerType: IsolationProviderType;

  create(
    request: IsolationRequest,
    setupExecutor?: WorktreeSetupExecutor
  ): Promise<WorktreeCreationEnvironment>;

  /**
   * Best-effort cleanup. Throws only for unexpected errors (permissions, git failures).
   */
  destroy(envId: string, options?: DestroyOptions | WorktreeDestroyOptions): Promise<DestroyResult>;

  healthCheck(envId: string): Promise<boolean>;
}

// --- Type Guards ---

export function isPRIsolationRequest(request: IsolationRequest): request is PRIsolationRequest {
  return request.workflowType === 'pr';
}

// --- Isolation Hints & Block Reasons ---

export interface IsolationHints {
  workflowType?: IsolationWorkflowType;
  workflowId?: string;

  // PR-specific
  prBranch?: BranchName;
  prHead?: PrHeadFetch;
  isForkPR?: boolean;
  prFetchFailed?: boolean;

  // Task-specific
  /** Branch ownership for task isolation. Only consumed when workflowType === 'task'. */
  taskBranch?: TaskBranchSelection;

  /** Expected base branch for this workflow. When set, reused worktrees are validated with merge-base. */
  baseBranch?: BranchName;

  /**
   * A new worktree is cut from this landing branch (`IsolationRequest.landing`). Only a
   * new worktree takes it, so a caller that sets it asks for a checkout of its own.
   */
  landing?: WorktreeLanding;

  // Cross-reference hints
  linkedIssues?: number[];
  linkedPRs?: number[];

  // Adoption hints
  suggestedBranch?: string;
}

export type IsolationBlockReason = 'creation_failed';

// --- Database Types ---

// An upsert can preserve the checkout and row id while replacing the registration.
export const WORKTREE_REGISTRATION_ID = 'worktree_registration_id';

// The process removing this worktree. While present, the registration is committed to
// removal and replacement, adoption and other retirement refuse.
export const WORKTREE_REMOVAL_OWNER = 'worktree_removal_owner';

export interface IsolationEnvironmentRow {
  id: string;
  codebase_id: string;
  workflow_type: IsolationWorkflowType;
  workflow_id: string;
  provider: IsolationProviderType;
  working_path: string;
  branch_name: string;
  status: EnvironmentStatus;
  created_at: Date;
  created_by_platform: string | null;
  /** FK to remote_agent_users.id; populated by chat/forge adapters via the resolver. */
  created_by_user_id: string | null;
  metadata: Record<string, unknown>;
}

/**
 * The isolation record no longer holds the worktree registration a cleanup observed:
 * it was re-registered (an upsert keeps the row id). The cleanup leaves the current
 * registration as it is rather than retire one it did not destroy.
 */
export class WorktreeRegistrationChangedError extends Error {
  constructor(readonly environmentId: string) {
    super(
      `Worktree ${environmentId} changed during cleanup; its current registration was left as is. Inspect it and retry.`
    );
    this.name = 'WorktreeRegistrationChangedError';
  }
}

/** Another live process holds the registration's removal claim. */
export class WorktreeRemovalInProgressError extends WorktreeRegistrationChangedError {
  constructor(
    environmentId: string,
    readonly owner: ProcessOwner
  ) {
    super(environmentId);
    this.message = `Worktree ${environmentId} is being removed by process ${String(owner.pid)} on ${owner.host}; its registration was left as is. Retry after that removal finishes. If that process no longer exists on another host, remove the ${WORKTREE_REMOVAL_OWNER} key from the environment's metadata.`;
    this.name = 'WorktreeRemovalInProgressError';
  }
}

/**
 * Metadata that reads as {} may have been stored as {}, JSON null, SQL NULL, an array or a
 * scalar. A store that reads such a row records the stored value, parsed, on the metadata
 * object under this non-enumerable key: JSON, `Object.keys` and equality checks do not see
 * it, and a spread copy of the row shares the same metadata object, so it keeps it.
 */
const STORED_METADATA = Symbol('archon.storedMetadata');

/**
 * A fresh {} carrying the parsed value it was read from, for a row whose metadata reads as
 * {}. SQL NULL is recorded as JSON null. A store records nothing for text it cannot parse,
 * so such a row is never proven unchanged.
 */
export function emptyMetadataStoredAs(stored: unknown): Record<string, unknown> {
  const metadata: Record<string, unknown> = {};
  Object.defineProperty(metadata, STORED_METADATA, { value: { stored } });
  return metadata;
}

/**
 * A row's metadata as it was stored, parsed: the recorded value for a row that reads as
 * {}, otherwise the metadata itself. Undefined for a row that reads as {} with nothing
 * recorded (built, deep-copied, or unparseable when read), which proves nothing.
 */
function storedMetadata(row: IsolationEnvironmentRow): { stored: unknown } | undefined {
  const recorded = (row.metadata as Record<symbol, unknown>)[STORED_METADATA];
  if (recorded !== undefined) return recorded as { stored: unknown };
  return Object.keys(row.metadata).length > 0 ? { stored: row.metadata } : undefined;
}

/**
 * The one definition of unchanged metadata for a tokenless registration: both stored values
 * are known and are the same parsed JSON value; a row with a recorded value never matches
 * one without. So `{}` equals `{ }`, `[1]` equals
 * `[ 1.0 ]`, SQL NULL equals JSON null, and `[1]` differs from `7`. A store's write fence
 * compares the same way in SQL, using `observedMetadataJson`.
 */
function sameStoredMetadata(a: IsolationEnvironmentRow, b: IsolationEnvironmentRow): boolean {
  const aStored = storedMetadata(a);
  const bStored = storedMetadata(b);
  // Neither recorded anything: rows from a store that keeps objects, compared as read.
  if (aStored === undefined && bStored === undefined) {
    return isDeepStrictEqual(a.metadata, b.metadata);
  }
  return (
    aStored !== undefined &&
    bStored !== undefined &&
    isDeepStrictEqual(aStored.stored, bStored.stored)
  );
}

/**
 * The observed registration's stored metadata as JSON text for a store's fence, which
 * compares it with the stored column as parsed JSON (`sameStoredMetadata`'s rule).
 * Undefined when nothing proves what was stored; the fence then refuses.
 */
export function observedMetadataJson(observed: IsolationEnvironmentRow): string | undefined {
  const stored = storedMetadata(observed);
  return stored === undefined ? undefined : JSON.stringify(stored.stored);
}

export function sameWorktreeRegistration(
  current: IsolationEnvironmentRow,
  observed: IsolationEnvironmentRow
): boolean {
  if (current.provider !== 'worktree') return false;
  const token = observed.metadata[WORKTREE_REGISTRATION_ID];
  return typeof token === 'string'
    ? current.id === observed.id &&
        current.working_path === observed.working_path &&
        current.metadata[WORKTREE_REGISTRATION_ID] === token
    : isDeepStrictEqual(
        { ...current, status: observed.status, metadata: undefined },
        { ...observed, metadata: undefined }
      ) && sameStoredMetadata(current, observed);
}

export * from './checkout-lease';

// --- Config Injection ---

export interface WorktreeSetupInput {
  workingPath: string;
  canonicalRepoPath: string;
  codebaseId: string;
  commands: readonly string[];
  timeout: number;
}

export type WorktreeSetupExecutor = (input: WorktreeSetupInput) => Promise<void>;

export interface WorktreeCreateConfig {
  postCreate?: string[];
  /** Per-command timeout in milliseconds; defaults to 300000. */
  postCreateTimeout?: number;
  baseBranch?: string;
  copyFiles?: string[];
  /**
   * Repo-relative git-ignored paths that each new worktree gets as a symlink to
   * the same path in the canonical repo, instead of a copy. Every worktree and
   * the canonical checkout share the linked content. A missing entry is created
   * in the canonical repo as an empty directory first.
   */
  linkFiles?: string[];
  /**
   * Initialize git submodules in the worktree. Defaults to enabled — a worktree
   * with uninitialized submodules is a silent broken state for monorepos.
   * Set to `false` to opt out. No-op when `.gitmodules` is absent.
   */
  initSubmodules?: boolean;
  /**
   * Per-project relative path (from repo root) where worktrees should be created.
   * When set, worktrees live at `<repoRoot>/<path>/<branch>` with `repo-local` layout.
   * Highest priority in path resolution — overrides project-scoped and global defaults.
   *
   * Must be a safe relative path: no leading `/`, no `..` segments, non-empty after trim.
   * Validation is enforced in `WorktreeProvider.getWorktreePath()` (fails fast with a
   * clear error rather than silently falling back).
   *
   * Sourced from `.archon/config.yaml > worktree.path` in the repo.
   * @example '.worktrees'
   */
  path?: string;
  /**
   * Git remote name to use for fetch/push operations.
   *
   * When set, all git operations (fetch, push, branch tracking) use this
   * remote instead of 'origin'. Useful for repos with multiple remotes or
   * non-standard naming conventions.
   *
   * When omitted, auto-detected via `getDefaultRemote()`:
   *   1. 'origin' if it exists
   *   2. The sole remote if only one is configured
   *   3. null when ambiguous — worktree creation then fails with an
   *      actionable error listing the available remotes
   *
   * Sourced from `.archon/config.yaml > worktree.remote` in the repo.
   * @example 'upstream'
   */
  remote?: string;
}

export type RepoConfigLoader = (repoPath: string) => Promise<WorktreeCreateConfig | null>;

// --- Worktree Status Breakdown ---

/**
 * Detailed worktree status breakdown for a codebase.
 * Used for status display and cleanup messaging.
 */
export interface WorktreeStatusBreakdown {
  total: number;
  /** When present, the classification counts and lists are unavailable, not zero findings. */
  classificationUnavailable?: { reason: string };
  merged: number;
  stale: number;
  active: number;
  mergedEnvs: { id: string; branchName: string }[];
  staleEnvs: { id: string; branchName: string; daysInactive: number }[];
  activeEnvs: { id: string; branchName: string; reason?: string }[];
  inspectionFailedEnvs: { id: string; branchName: string; errors: string[] }[];
}

// --- Store Types ---

export interface CreateEnvironmentParams {
  codebase_id: string;
  workflow_type: IsolationWorkflowType;
  workflow_id: string;
  provider?: IsolationProviderType;
  working_path: string;
  branch_name: BranchName;
  created_by_platform?: string;
  /** FK to remote_agent_users.id; threaded from ResolveRequest.userId. */
  created_by_user_id?: string;
  metadata?: Record<string, unknown>;
}

// --- Resolver Types ---

export interface ResolveRequest {
  setupExecutor?: WorktreeSetupExecutor;
  existingEnvId: string | null;
  codebase: {
    id: string;
    defaultCwd: string;
    name: string;
    /**
     * The codebase's stored default branch (from registration). Threaded into
     * the provider's `IsolationRequest.baseBranch` as the fallback base for new
     * worktrees when repo config sets no `worktree.baseBranch`.
     */
    defaultBranch?: BranchName | null;
    /**
     * Project kind. `'folder'` projects run in place at `defaultCwd` with no
     * worktree isolation; the resolver short-circuits to `{ status: 'none' }`.
     * Optional/absent is treated as `'repo'` (unchanged worktree behavior).
     */
    kind?: 'repo' | 'folder';
  } | null;
  hints?: IsolationHints;
  platformType: string;
  /** Archon user UUID; populated by chat/forge adapter handlers. */
  userId?: string;
}

export type ResolutionMethod =
  | { type: 'existing' }
  | { type: 'workflow_reuse' }
  | { type: 'linked_issue_reuse'; issueNumber: number }
  | { type: 'branch_adoption'; branch: string }
  | { type: 'provider_adoption' }
  | {
      type: 'created';
      creationId: string;
      /** The repository the worktree was created from; part of its removal proof. */
      canonicalRepoPath: RepoPath;
      /** Whether this resolution created the branch, so undoing it may delete the branch. */
      branchCreated: boolean;
      autoCleanedCount?: number;
      /** The commit the branch was cut from, when this resolution cut it. */
      cutFromCommit?: string;
    };

export type IsolationResolution =
  | {
      status: 'resolved';
      env: IsolationEnvironmentRow;
      cwd: string;
      method: ResolutionMethod;
      warnings?: string[];
    }
  | { status: 'stale_cleaned'; previousEnvId: string }
  | { status: 'none'; cwd: string }
  | { status: 'blocked'; reason: IsolationBlockReason; userMessage: string };

export type ResolvedIsolation = Extract<IsolationResolution, { status: 'resolved' }>;

// --- Isolation Backend Seam (folder projects only) ---
//
// Repo-kind projects keep the worktree path (IIsolationProvider above) untouched.
// Folder-kind projects route through a pluggable backend selected by
// `resolveFolderBackend()`. v1 backends: `in-place` (default, today's behavior)
// and `container` (Phase B). Worktrees are deliberately NOT a backend — the two
// lifecycles don't share an interface (user decision 2026-07-13).

/**
 * Minimal identity of a codebase a backend needs to prepare an environment.
 * Container-specific inputs (image, network, run id) are added by Phase B — kept
 * out of the Phase A contract to avoid speculative surface (YAGNI).
 */
export interface BackendPrepareRequest {
  codebase: {
    id: string;
    /** Absolute path to the folder-project root. */
    defaultCwd: string;
    name: string;
    kind: 'repo' | 'folder';
  };
  /**
   * Host path of the run's frozen workflow source, to bind read-only at the SAME
   * absolute path inside the environment.
   *
   * ENGINE-INTERNAL. There is deliberately no YAML or `archon.config` surface for this:
   * it is one Archon-owned path the engine already knows, not a general mount facility.
   * Backends that do not isolate the filesystem (in-place) ignore it — the path is
   * already reachable there.
   */
  sourceMount?: string;
  /**
   * Host path of the run's artifacts directory (`$ARTIFACTS_DIR`), to bind READ-WRITE at
   * the SAME absolute path inside the environment.
   *
   * `$ARTIFACTS_DIR` is the run's output channel: screenshots, reports, the evidence
   * marker. A node writes there on both sides of the boundary, so the container gets
   * the host directory itself rather than a container-local copy the host never sees.
   * Same ownership rules as `sourceMount`: engine-internal, Archon-owned, ignored by
   * backends that do not isolate the filesystem.
   */
  artifactsMount?: string;
}

/**
 * Result of a backend `prepare()`: the working directory the run should use and
 * the execution context (host vs container) threaded through the engine to every
 * provider turn and deterministic subprocess. `envId` references the tracked
 * `isolation_environments` row when the backend created one (container backend,
 * Phase B); in-place runs create no row and leave it undefined.
 */
export interface PreparedEnv {
  cwd: string;
  execContext: ExecutionContext;
  envId?: string;
  /**
   * Overlay mount mode that actually took effect (container backend). `native`
   * grants CAP_SYS_ADMIN, which lets in-container root remount the read-only lower
   * read-write — i.e. the agent could bypass the write-back gate. The engine warns
   * loudly at run start when this is `native` (see SECURITY.md). Absent for in-place.
   */
  overlayMode?: OverlayMode;
}

/**
 * Isolation backend for FOLDER-kind projects. Every backend implements the core
 * lifecycle (`prepare`/`destroy`); the pause/resume + write-back methods below
 * are OPTIONAL because only the container backend (Phase C) needs them — the
 * in-place backend has no container to stop, no overlay to diff, and never sets
 * a `PreparedEnv.envId`, so the engine never calls them for it. The container
 * backend implements all of them (required on its concrete type), so the CLI can
 * pass it where the engine's non-optional write-back port is expected.
 */
export interface IIsolationBackend {
  readonly id: 'in-place' | 'container';
  prepare(req: BackendPrepareRequest): Promise<PreparedEnv>;
  /** Tear down a prepared environment. No-op for in-place (nothing was created). */
  destroy(envId: string): Promise<void>;

  /**
   * Suspend a running environment on pause (`docker stop`) so a multi-day wait at
   * an approval / write-back gate costs ~0 resources. The upper volume persists;
   * `resumeEnv` restarts it. Container-only.
   */
  suspend?(envId: string): Promise<void>;

  /**
   * Rediscover and restart a suspended environment for resume, returning a fresh
   * {@link PreparedEnv} (the container id changes across a stop/recreate). Fails
   * loudly when the un-applied work is gone (volume deleted) rather than silently
   * restarting from an empty overlay. Container-only.
   */
  resumeEnv?(envId: string): Promise<PreparedEnv>;

  /**
   * Inspect the finished run's overlay diff and report whether a write-back
   * approval gate is warranted (non-empty diff) plus the change summary to show
   * the reviewer. Container-only; reads the volume via a helper (no running
   * container required).
   */
  finalize?(envId: string): Promise<WriteBackFinalizeResult>;

  /**
   * Apply the overlay diff to the live project root (the ONE moment the live root
   * is written): adds/modifies copy in, whiteouts delete. Container-only.
   */
  applyChanges?(envId: string): Promise<WriteBackApplySummary>;

  /**
   * Discard the overlay diff without touching the live root (write-back rejected).
   * The volume is reclaimed by `destroy`. Container-only.
   */
  discardChanges?(envId: string): Promise<void>;
}

/**
 * Resolved container-backend configuration. Sourced from the merged
 * `.archon/config.yaml > container` section (repo over global) by the caller
 * and handed to the container backend at construction. Kept in the isolation
 * contract so both the CLI (which builds it from config) and the backend (which
 * consumes it) share one shape.
 */
export interface ContainerBackendConfig {
  /** Runner image tag, e.g. `archon-runner:0.5.0`. */
  image: string;
  /** Container network mode. `none` for no egress; `bridge` for default NAT. */
  network: 'bridge' | 'none';
  /** Hard memory cap in MiB (`docker run --memory <n>m`). */
  memoryMb: number;
  /** Process cap (`docker run --pids-limit <n>`), a fork-bomb guard. */
  pidsLimit: number;
}

/**
 * Docker label keys stamped on every Archon-managed container and volume, so
 * `isolation list/cleanup` and Phase C resume can find them without guessing
 * names. `managed` scopes ALL pruning (never a bare `docker prune`); `env-id`
 * is the stable per-run handle used for name construction and rediscovery.
 */
export const CONTAINER_LABELS = {
  managed: 'diy.archon.managed',
  codebaseId: 'diy.archon.codebase-id',
  envId: 'diy.archon.env-id',
} as const;
