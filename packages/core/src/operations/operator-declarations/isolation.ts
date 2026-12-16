/** The `isolation` operator operations, joined into the one table in `../operator-declarations`. */
import { declareOperations } from '../operation-names';

/** Why `--chat-project-id` does not apply to an operation over every project. */
const INSTALL_SCOPE = 'this command: it covers every project registered in the install.';

export const isolationDeclarations = declareOperations({
  isolationList: {
    resource: 'isolation',
    action: 'list',
    permission: 'anyone',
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
    cli: {
      // The installed cleanup timer runs exactly `isolation cleanup --merged`.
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
