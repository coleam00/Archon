// Branded types for type-level safety of commonly confused string primitives
declare const REPO_PATH_BRAND: unique symbol;
declare const BRANCH_NAME_BRAND: unique symbol;
declare const WORKTREE_PATH_BRAND: unique symbol;

export type RepoPath = string & { readonly [REPO_PATH_BRAND]: true };
export type BranchName = string & { readonly [BRANCH_NAME_BRAND]: true };
export type WorktreePath = string & { readonly [WORKTREE_PATH_BRAND]: true };

/** Cast a plain string to RepoPath. Rejects empty strings. */
export function toRepoPath(path: string): RepoPath {
  if (!path) throw new Error('RepoPath cannot be empty');
  return path as RepoPath;
}

/** Cast a plain string to BranchName. Rejects empty strings. */
export function toBranchName(name: string): BranchName {
  if (!name) throw new Error('BranchName cannot be empty');
  return name as BranchName;
}

/** Cast a plain string to WorktreePath. Rejects empty strings. */
export function toWorktreePath(path: string): WorktreePath {
  if (!path) throw new Error('WorktreePath cannot be empty');
  return path as WorktreePath;
}

/** Discriminated union for git operation results at package boundaries */
export type GitResult<T> = { ok: true; value: T } | { ok: false; error: GitError };

/** Discriminated union of git error codes used by cloneRepository, syncRepository */
export type GitError =
  | { code: 'not_a_repo'; path: string }
  | { code: 'permission_denied'; path: string }
  | { code: 'branch_not_found'; branch: string }
  | { code: 'no_space'; path: string }
  | {
      code: 'unknown';
      /** The full failure for private surfaces and logs; may name server paths. */
      message: string;
      /**
       * Git's own reason, in a form known to hold no server path, so it may be shown in public.
       * Absent when git's text is in no such form.
       */
      publicReason?: string;
    };

/** Workspace sync mode */
export type WorkspaceSyncMode = 'fast-forward' | 'fetch-only' | 'reset';

/** Local branch state relative to origin/<branch> */
export type WorkspaceSyncState = 'in_sync' | 'behind' | 'ahead' | 'diverged' | 'dirty';

/** Result of a workspace sync operation */
export interface WorkspaceSyncResult {
  branch: BranchName;
  synced: boolean;
  mode: WorkspaceSyncMode;
  state: WorkspaceSyncState;
  /** HEAD SHA before the sync operation (short, 8 chars) */
  previousHead: string;
  /** HEAD SHA after the sync operation (short, 8 chars) */
  newHead: string;
  /** True if the working tree was updated (HEAD changed) */
  updated: boolean;
}

/** Info about a single worktree entry */
export interface WorktreeInfo {
  path: WorktreePath;
  branch: BranchName;
}
