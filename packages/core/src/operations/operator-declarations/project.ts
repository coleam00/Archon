/** The `project` operator operations, joined into the one table in `../operator-declarations`. */
import { declareOperations } from '../operation-names';

export const projectDeclarations = declareOperations({
  projectList: {
    resource: 'project',
    action: 'list',
    permission: 'anyone',
    readOnly: true,
    cli: { input: {} },
    http: {
      method: 'get',
      summary:
        'Every registered project: its id, name and project key, any of which every operation that names a project takes, its kind, its checkout path and its base branch. The key is null for a project whose stored path gives it none. A row whose stored path is not absolute, or whose checkout no longer exists or cannot be read, is still listed and carries a problem: its kind (relative_path, missing_checkout or unreadable_checkout) and a message naming its repair. When several projects share a remote, the oldest stands for it and each other row names that project in duplicateOf',
      failure: 'Failed to read the projects',
    },
  },
  projectAdd: {
    resource: 'project',
    action: 'add',
    // A project has no starter: registering, renaming, moving, changing or removing one reaches
    // every run in it.
    permission: 'admin',
    readOnly: false,
    deletes: null,
    cli: {
      input: {
        url: {
          kind: 'string',
          value: '<url>',
          description: 'A repository URL to clone as a managed checkout; or path',
        },
        path: {
          kind: 'path',
          value: '<path>',
          description:
            'A local directory to register in place: absolute, or starting with ~ (the CLI\nresolves a relative one against its working directory); a path in a git repository\nregisters its root',
        },
        folder: {
          kind: 'boolean',
          description: 'Register path, with or without git, as a folder project that runs in place',
        },
        baseBranch: {
          kind: 'string',
          value: '<name>',
          description:
            "The branch its worktrees start from; it must exist on the selected remote, or as a local branch when the repository has no remote. Omit to follow the remote's default branch, or with no remote the checked-out branch",
        },
        name: {
          kind: 'string',
          value: '<name>',
          description: "The project's name, for path; a clone is named owner/repo",
        },
      },
    },
    http: {
      method: 'post',
      summary: 'Register a project: clone a repository URL, or register a local directory',
      failure: 'Failed to register the project',
    },
  },
  projectRename: {
    resource: 'project',
    action: 'rename',
    permission: 'admin',
    readOnly: false,
    deletes: null,
    cli: {
      input: {
        project: {
          kind: 'string',
          required: true,
          value: '<id|name|key>',
          description: 'The project, by id, name or key',
        },
        name: {
          kind: 'string',
          required: true,
          value: '<name>',
          description:
            'Its new name, refused when another project has it; the project keeps its key and storage',
        },
        repository: {
          kind: 'string',
          value: '<owner/repo>',
          description:
            'Where its repository is now on the same forge, after a rename or transfer there.\nUpdates the recorded remote, and rewrites the git remotes in the project checkout\nthat point at the old repository',
        },
      },
    },
    http: {
      method: 'post',
      summary:
        'Rename a registered project; with repository, also follow a repository its forge renamed or transferred, which rewrites the git remotes of its checkout',
      failure: 'Failed to rename the project',
    },
  },
  projectMove: {
    resource: 'project',
    action: 'move',
    permission: 'admin',
    readOnly: false,
    deletes: null,
    cli: {
      input: {
        project: {
          kind: 'string',
          required: true,
          value: '<id|name|key>',
          description: 'The project, by id, name or key',
        },
        path: {
          kind: 'path',
          required: true,
          value: '<path>',
          description:
            'The directory to move it to: absolute, or starting with ~ (the CLI resolves a\nrelative one against its working directory); a path in a git repository moves it\nto the repository root',
        },
      },
    },
    http: {
      method: 'post',
      summary:
        'Move a registered project to another checkout path, and reconnect its worktrees whose repository is gone; the result names them, and those it could not reconnect. Also records the remote of the checkout when it is the recorded one without its SSH port',
      failure: 'Failed to move the project',
    },
  },
  projectSet: {
    resource: 'project',
    action: 'set',
    permission: 'admin',
    readOnly: false,
    deletes: null,
    cli: {
      input: {
        project: {
          kind: 'string',
          required: true,
          value: '<id|name|key>',
          description: 'The project, by id, name or key',
        },
        baseBranch: {
          kind: 'string',
          value: '<name>',
          description:
            'The branch its worktrees start from; it must exist on the selected remote, or as a local branch when the repository has no remote',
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
    readOnly: false,
    deletes:
      "The worktrees of the project, with the git-ignored files in them, its registration and its stored env vars. A worktree with uncommitted changes keeps the project. When the project's own folder is gone, worktree folders stay on disk and the result names them.\nFor a project Archon cloned, the whole clone: uncommitted files, unpushed commits and local branches. A directory registered in place is kept, and the result names its path. A repository registered at the exact folder Archon would clone it into counts as the clone.\nLogs, artifacts and state are kept, and the result names their folder.\nWith force: also checkouts that a run, a waiting start or an open ask still holds, and any checkout of another project inside the clone.",
    cli: {
      input: {
        project: {
          kind: 'string',
          required: true,
          value: '<id|name|key>',
          description: 'The project, by id, name or key',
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
