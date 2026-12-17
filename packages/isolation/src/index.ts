// --- Types ---
export type {
  IsolationWorkflowType,
  TaskBranchSelection,
  TaskIsolationRequest,
  IsolationRequest,
  WorktreeCreationEnvironment,
  DestroyResult,
  IIsolationProvider,
  IsolationHints,
  IsolationEnvironmentRow,
  WorktreeCreateConfig,
  WorktreeStatusBreakdown,
  CreateEnvironmentParams,
  ResolvedIsolation,
  ExecutionContext,
  PreparedEnv,
  ContainerBackendConfig,
} from './types';

export {
  ISOLATION_PROVIDER_TYPES,
  ISOLATION_WORKFLOW_TYPES,
  ENVIRONMENT_STATUSES,
  worktreeRegistrationMetadata,
  WORKTREE_REMOVAL_OWNER,
  readWorktreeCreationId,
  readWorktreeBaseBranch,
  readWorktreeBranchCreated,
  WorktreeRegistrationChangedError,
  WorktreeRemovalInProgressError,
} from './types';
export type {
  CheckoutHolder,
  CheckoutRemoval,
  CheckoutRemovalLease,
  FailedRunRelease,
  WaitingHandoff,
} from './types';

// --- Backend seam (folder projects) ---
export { resolveFolderBackend } from './backend-router';
export { ContainerBackend } from './backends/container';

// --- Container backend primitives (docker CLI wrapper) ---
export type { DockerRunner } from './container/docker-exec';
/** Whether this host can run the configured container; a start refuses before it takes a slot. */
export { dockerPreflight } from './container/docker-exec';

// --- Store ---
export type { IIsolationStore } from './store';
export { recordWorktreeAdoption, registerWorktree } from './store';

// --- Errors ---
export {
  IsolationBlockedError,
  IsolationFailure,
  MissingProjectDirectoryError,
  WorktreeLeftoverError,
  WorktreeUncommittedChangesError,
  classifyIsolationError,
} from './errors';

// --- Factory ---
export { getIsolationProvider, configureIsolation, checkWorktreeStartable } from './factory';

// --- Resolver ---
export { IsolationResolver } from './resolver';

// --- Provider ---
export { WorktreeProvider, resolveRepoLocalOverride } from './providers/worktree';
export { generatedTaskBranch, isGeneratedTaskBranch } from './providers/worktree/branches';
export { refuseUnappliedStartPoint } from './providers/worktree/adopt';
export { resolveWorktreeBase } from './providers/worktree/create';

// --- PR state lookup ---
export { getPrState, getPrsForCommit } from './pr-state';
export type { PrLookup } from './pr-state';

// --- Worktree copy utility ---
export { copyWorktreeFiles, copyWorktreeFile } from './worktree-copy';

export { validateWorktreeConfig } from './worktree-config';
export type { WorktreeSetupExecutor, WorktreeSetupInput } from './types';
export { WorktreePostCreateError } from './errors';

export {
  releaseRunVerificationImages,
  VerificationImageInventoryError,
  VERIFICATION_IMAGE_RUN_LABEL,
} from './container/verification-images';
