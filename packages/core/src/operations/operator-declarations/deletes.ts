/** What more than one operation deletes (`OperationDeclaration.deletes`). */

/**
 * What a start deletes. Cutting a worktree hard-resets a clone Archon manages, unless the base is
 * the item's landing branch, which is only fetched (`syncWorkspaceBeforeCreate` in
 * `@archon/isolation`), or the clone already has the commit the cut starts at
 * (`ensureStartCommit`). `executionLane` gives the cut that commit only when the definitions came
 * from the base branch and the start is neither on a pull request's head nor a hand-off. A
 * sub-run's worktree is requested without the commit and without the landing branch.
 */
export const START_RESETS_CLONE = [
  'In a project Archon cloned, a start can reset the clone itself to its base branch: uncommitted changes to tracked files, and unpushed commits on its checked-out branch, are then lost.',
  "It does when it cuts a worktree for a pull request's head, for a workflow with mutates_checkout: false on another run's checkout, for a workflow read from a directory other than the project (workflow try, or launch.discoveryCwd in a trigger file), or for a sub-run. Any other start does only when the clone lacks the commit its workflow was read at.",
  "A start based on its item's landing branch resets the clone only for a sub-run. A project registered in place is never reset.",
].join('\n');
