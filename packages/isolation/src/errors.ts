import {
  GitFailure,
  ConfiguredBaseBranchNotFoundError,
  removalWorkReason,
  type GitFailureKind,
  type RemovalWork,
} from '@archon/git';
import type { BaseBranchSource } from './providers/worktree/create';
import { storedProblem } from '@archon/workflows/schemas/binding-refusal';
import type { WorktreeSetupFailureKind } from '@archon/workflows/schemas/worktree-setup';

export class WorktreePostCreateError extends Error {
  constructor(
    readonly commandIndex: number,
    readonly command: string,
    readonly failureKind: WorktreeSetupFailureKind,
    detail: string,
    readonly exitCode?: number,
    readonly errno?: string,
    readonly signal?: string,
    cause?: unknown
  ) {
    super(`worktree.postCreate command ${commandIndex + 1} (${command}) ${detail}`, { cause });
    this.name = 'WorktreePostCreateError';
  }
}

export class MissingProjectDirectoryError extends Error {
  constructor(repoPath: string, project: string) {
    super(
      `Project '${project}' directory is missing: ${repoPath}. ` +
        'Restore the directory or re-register the project with its current path.'
    );
    this.name = 'MissingProjectDirectoryError';
  }
}

/**
 * An existing branch and its remote counterpart both hold commits the other lacks.
 * Either side may be the only copy of someone's work, so creation stops instead of
 * choosing one.
 */
export class ExistingBranchDivergedError extends Error {
  constructor(branch: string, remoteRef: string, localOnly: number, remoteOnly: number) {
    super(
      `Branch '${branch}' has diverged from '${remoteRef}': the local branch has ${localOnly} commit(s) the remote does not, and the remote has ${remoteOnly} the local branch does not. ` +
        `Archon will not pick a side. Reconcile them (rebase or merge, then push), or delete the local branch to start from '${remoteRef}', then retry.`
    );
    this.name = 'ExistingBranchDivergedError';
  }
}

export class WorktreeUncommittedChangesError extends Error {
  constructor(
    readonly path: string,
    readonly work: Exclude<RemovalWork, 'none'>
  ) {
    super(`Worktree at ${path} ${removalWorkReason(work)}.`);
    this.name = 'WorktreeUncommittedChangesError';
  }
}

export type IsolationFailureKind =
  | GitFailureKind
  | 'permission_denied'
  | 'no_space'
  | 'configured_branch_missing'
  | 'no_local_base'
  | 'remote_ambiguous'
  | 'submodule_failed'
  | 'branch_checked_out'
  | 'branch_exists'
  | 'path_exists'
  | 'start_commit_missing'
  | 'pr_head_missing'
  | 'worktree_registered'
  | 'setup_unfinished'
  | 'docker_unreachable'
  | 'runner_image_missing';

export class IsolationFailure extends Error {
  constructor(
    readonly kind: IsolationFailureKind,
    message: string,
    cause?: unknown
  ) {
    super(message, { cause });
    this.name = 'IsolationFailure';
  }
}

/**
 * The configured base does not exist in a repository with no remote. `fact` is the message
 * without the fix, and `source` the setting that named the base, for a caller that words the
 * fix itself.
 */
export class MissingLocalBaseError extends IsolationFailure {
  constructor(
    readonly fact: string,
    readonly source: BaseBranchSource,
    fix: string
  ) {
    super('configured_branch_missing', `${fact}. ${fix}`);
    this.name = 'MissingLocalBaseError';
  }
}

/** The fixed text of a kind, which the cause is added to; undefined where the error's own message is shown. */
const FAILURE_MESSAGES = {
  permission_denied:
    '**Error:** Permission denied while creating workspace. Check file system permissions.',
  timeout: '**Error:** Timed out creating workspace. Git repository may be slow or unavailable.',
  no_space: '**Error:** No disk space available for new workspace.',
  not_repository: '**Error:** Target path is not a valid git repository.',
  // The error's own message names the repository that is gone.
  repository_gone: undefined,
  configured_branch_missing: undefined,
  no_local_base: undefined,
  remote_ambiguous: undefined,
  default_branch_missing:
    '**Error:** No base branch could be detected. Set `worktree.baseBranch` in ' +
    '`.archon/config.yaml` or update the registered codebase default branch.',
  different_clone:
    '**Error:** A worktree at the target path was created by a different local clone. ' +
    'Remove it from that clone, or register this codebase from the same local path.',
  ownership_unverified:
    '**Error:** Cannot verify ownership of an existing worktree at the target path. ' +
    'Check file system permissions and remove any unrelated git directories at that path.',
  adoption_refused:
    '**Error:** Refused to adopt an existing directory at the worktree path. ' +
    'Remove it or choose a different branch/codebase registration.',
  submodule_failed:
    '**Error:** Submodule initialization failed. Check credentials and network access to ' +
    'submodule remotes, or set `worktree.initSubmodules: false` in `.archon/config.yaml` ' +
    'to opt out if submodules are not needed for your workflows.',
  docker_unreachable:
    '**Error:** Cannot connect to the Docker daemon. Start Docker (Docker Desktop or ' +
    '`systemctl start docker`) and retry, or run without `--container`.',
  // Image-agnostic on purpose: this static message can't know the configured
  // `container.image`, so it must not hardcode the default tag.
  runner_image_missing:
    '**Error:** The Archon runner image is missing. Build it with ' +
    '`bun run build:runner-image` (tags `archon-runner:<version>` + `:latest`), ' +
    'or build your configured `container.image` from ' +
    '`packages/isolation/docker/runner.Dockerfile`.',
  coverage_fetch: undefined,
  coverage_ancestry: undefined,
  unclassified: undefined,
  branch_checked_out: undefined,
  branch_exists: undefined,
  path_exists: undefined,
  start_commit_missing: undefined,
  pr_head_missing: undefined,
  worktree_registered: undefined,
  setup_unfinished: undefined,
} satisfies Record<IsolationFailureKind, string | undefined>;

type ErrorWithCleanupFailure = Error & { cleanupFailure?: string };

/**
 * Record that the cleanup this error triggered did not finish, so the operator
 * learns what was left behind without losing the cause that started it. Each cleanup
 * step that leaves something adds its own detail.
 */
export function recordCleanupFailure(err: Error, detail: string): void {
  const failed = err as ErrorWithCleanupFailure;
  failed.cleanupFailure = failed.cleanupFailure ? `${failed.cleanupFailure} ${detail}` : detail;
}

/** The kind this error itself names, before its errno code or cause is consulted. */
function namedFailureKind(err: Error): IsolationFailureKind | undefined {
  if ((err instanceof IsolationFailure || err instanceof GitFailure) && err.kind !== 'unclassified')
    return err.kind;
  if (err instanceof ConfiguredBaseBranchNotFoundError) return 'configured_branch_missing';
  return undefined;
}

function errnoFailureKind(err: Error): IsolationFailureKind | undefined {
  if (!('code' in err)) return undefined;
  if (err.code === 'EACCES' || err.code === 'EPERM') return 'permission_denied';
  if (err.code === 'ENOSPC') return 'no_space';
  if (err.code === 'ETIMEDOUT') return 'timeout';
  return undefined;
}

/**
 * The kind of `err`, and the messages from `err` down its `cause` chain to the error that named
 * the kind, without one that an earlier message already quotes.
 */
function readFailure(
  err: Error,
  said: readonly string[] = []
): { kind: IsolationFailureKind | undefined; said: readonly string[] } {
  const messages = said.some(text => text.includes(err.message)) ? said : [...said, err.message];
  if (err instanceof WorktreePostCreateError) return { kind: undefined, said: messages };
  const ownKind = namedFailureKind(err) ?? errnoFailureKind(err);
  if (ownKind) return { kind: ownKind, said: messages };
  const cause = err.cause instanceof Error ? readFailure(err.cause, messages) : undefined;
  return {
    kind:
      cause?.kind ??
      (err instanceof IsolationFailure || err instanceof GitFailure ? 'unclassified' : undefined),
    said: cause?.said ?? messages,
  };
}

/**
 * What an operator reads of an isolation failure: the fixed text of its kind and the cause, masked
 * and cut (`storedProblem`), or the error's own message when its kind has no fixed text.
 */
export function classifyIsolationError(err: Error): string {
  const { kind, said } = readFailure(err);
  const message = kind === undefined ? undefined : FAILURE_MESSAGES[kind];
  const ownMessage = isKnownIsolationError(err)
    ? `**Error:** ${err.message}`
    : `**Error:** Could not create isolated workspace (${err.message}).`;
  const classified =
    message === undefined ? ownMessage : `${message} The cause: ${storedProblem(said.join(': '))}`;
  const cleanupFailure = (err as ErrorWithCleanupFailure).cleanupFailure;
  return cleanupFailure ? `${classified} ${cleanupFailure}` : classified;
}

export function isKnownIsolationError(err: Error): boolean {
  const { kind } = readFailure(err);
  return (
    err instanceof WorktreePostCreateError ||
    err instanceof MissingProjectDirectoryError ||
    err instanceof ExistingBranchDivergedError ||
    (kind !== undefined && kind !== 'unclassified')
  );
}
