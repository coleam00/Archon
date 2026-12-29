/** What more than one operation deletes (`OperationDeclaration.deletes`). */

/**
 * What a start deletes: cutting a worktree hard-resets a clone Archon manages
 * (`syncWorkspaceBeforeCreate` in `@archon/isolation`) unless the cut starts at the commit the
 * run's definitions were read at, as it does when they came from the project's own base branch.
 */
export const START_RESETS_CLONE =
  "Usually nothing. In a project Archon cloned, the clone itself is reset to its base branch when the workflow is read from a directory other than the project (as workflow try or a trigger file can), and when a sub-run gets a worktree of its own.\nUncommitted changes to tracked files, and unpushed commits on the clone's checked-out branch, are then lost.";
