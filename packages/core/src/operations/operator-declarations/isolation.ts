/** The `isolation` operator operations, joined into the one table in `../operator-declarations`. */
import { declareOperations } from '../operation-names';
import { INSTALL_SCOPE } from './scopes';

export const isolationDeclarations = declareOperations({
  isolationList: {
    resource: 'isolation',
    action: 'list',
    permission: 'anyone',
    readOnly: true,
    cli: {
      input: {},
      noProjectScope: INSTALL_SCOPE,
    },
    http: {
      method: 'get',
      summary: "List every project's active worktrees and the container environments",
      failure: 'Failed to list isolation environments',
    },
  },
  isolationCleanupStale: {
    resource: 'isolation',
    action: 'cleanupStale',
    // A cleanup reaches every project's worktrees.
    permission: 'admin',
    readOnly: false,
    deletes:
      'The worktrees, with the git-ignored files in them, and the local branches Archon made for them.\nThe containers, with every change not yet written back to the project.\nA worktree with uncommitted changes, or with commits that are not on the remote, is kept.\nSo is one whose pull request is open or could not be looked up, or whose last commit is newer than <n> days.',
    cli: {
      command: ['isolation', 'cleanup'],
      input: {
        days: {
          kind: 'integer',
          required: true,
          value: '<n>',
          description:
            'Remove worktrees inactive for <n> days or more, and containers created that long ago',
        },
      },
      selectedBy: 'days',
      noProjectScope: INSTALL_SCOPE,
    },
    http: {
      method: 'post',
      summary:
        'Remove eligible worktrees inactive for a number of days, and containers created that long ago',
      failure: 'Failed to clean up stale environments',
    },
  },
  isolationCleanupMerged: {
    resource: 'isolation',
    action: 'cleanupMerged',
    permission: 'admin',
    readOnly: false,
    deletes:
      'The worktrees, with the git-ignored files and the unchanged worktree.copyFiles copies in them, and their local branches.\nA worktree with uncommitted changes is kept.\nWith includeClosed: also those whose pull request was closed without a merge.\nWith releaseGone: also everything left in the worktree directories of a project whose checkout is gone, uncommitted files included.',
    cli: {
      // A cleanup timer that an earlier release installed runs exactly `isolation cleanup --merged`.
      command: ['isolation', 'cleanup'],
      modeFlag: {
        flag: 'merged',
        description:
          "Remove merged worktrees, and ended runs' worktrees whose commits are all on the remote",
      },
      input: {
        includeClosed: {
          kind: 'boolean',
          description: 'Also remove worktrees covered by closed PRs',
        },
        releaseGone: {
          kind: 'boolean',
          description:
            "Release the records of a project whose checkout is gone, deleting their directories inside Archon's worktree base",
        },
      },
      noProjectScope: INSTALL_SCOPE,
    },
    http: {
      method: 'post',
      summary:
        "Remove merged worktrees, and ended runs' worktrees whose commits are all on the remote",
      failure: 'Failed to clean up merged worktrees',
    },
  },
  isolationComplete: {
    resource: 'isolation',
    action: 'complete',
    // Worktree removal has no starter: only the operator or an admin removes a branch's work.
    permission: 'admin',
    readOnly: false,
    deletes:
      'The worktree, with the git-ignored files in it, and the local branch.\nWith force: also uncommitted files, and commits that are on no other branch and not on the remote.',
    cli: {
      input: {
        branch: {
          kind: 'string',
          required: true,
          value: '<name>',
          description:
            'The branch whose worktree and local branch to remove; its remote branch is kept',
        },
        force: {
          kind: 'boolean',
          description:
            'Remove even when the completion checks or a holder refuse it (uncommitted work, a run,\nan open PR, unpushed or unique commits); ownership checks still apply',
        },
      },
      noProjectScope: "this command: it finds the branch among every project's worktrees.",
    },
    http: {
      method: 'post',
      summary: "Remove a branch's worktree and local branch, keeping its remote branch",
      failure: 'Failed to complete the branch',
    },
  },
});
