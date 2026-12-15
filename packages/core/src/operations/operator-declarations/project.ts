/** The `project` operator operations, joined into the one table in `../operator-declarations`. */
import { declareOperations } from '../operation-names';

export const projectDeclarations = declareOperations({
  projectSet: {
    resource: 'project',
    action: 'set',
    // A project has no starter: changing or removing one reaches every run in it.
    permission: 'admin',
    cli: {
      input: {
        project: {
          kind: 'string',
          required: true,
          value: '<id|name>',
          description: 'The project, by ID or exact name',
        },
        baseBranch: {
          kind: 'string',
          value: '<name>',
          description:
            "The branch its worktrees start from; the project's reachable remote must advertise it",
        },
        clearBaseBranch: {
          kind: 'boolean',
          description: "Follow the remote's default branch instead of a pinned one",
        },
      },
    },
    http: {
      method: 'post',
      summary: "Set a registered project's base branch, or let it follow the remote default",
      failure: "Failed to set the project's base branch",
    },
  },
  projectRemove: {
    resource: 'project',
    action: 'remove',
    permission: 'admin',
    cli: {
      input: {
        project: {
          kind: 'string',
          required: true,
          value: '<id|name>',
          description: 'The project, by ID or exact name',
        },
        force: {
          kind: 'boolean',
          description:
            'Remove even while runs or asks hold its checkouts; containers and a worktree\nGit will not remove still keep the project',
        },
      },
    },
    http: {
      method: 'post',
      summary: 'Remove a project: its worktrees, its registration, and its managed clone',
      failure: 'Failed to remove the project',
    },
  },
});
