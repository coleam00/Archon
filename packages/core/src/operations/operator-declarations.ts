/**
 * What each operator operation is, as plain data: its resource and action, who may use it,
 * its CLI address (with the help of its input flags) and its HTTP method and text. Its name,
 * route, OpenAPI type names and default CLI command are derived from the resource and action
 * (`declareOperations`), and a declaration that states one does not compile. The operator
 * table (`./operator-operations`) joins every declaration here to its implementation, and the
 * type of that join checks the declaration against the implementation's input, so the two
 * cannot drift.
 *
 * The CLI reads this module at startup, to parse, route and print help, before it knows
 * whether any operation is selected; the implementations load only when one is. So this
 * module and `./operation-names` import nothing at runtime: `check:cli-import-boundary`
 * allows them on the CLI's startup graph and proves they stay alone there.
 */
import { declareOperations } from './operation-names';

/** Why `--chat-project-id` does not apply to an operation on a ref. */
const REF_SCOPE =
  'a ref: a ref names one item across the install, and project scope on refs comes in a later change.';

/** Why `--chat-project-id` does not apply to an operation over every project. */
const INSTALL_SCOPE = 'this command: it covers every project registered in the install.';
/** Why `--chat-project-id` does not apply to an operation on a run target. */
const RUN_TARGET_SCOPE =
  'a run target: it names its run, or its project, itself, and project scope on run targets comes in a later change.';
/** Why `--chat-project-id` does not apply to an operation on an item target. */
const ITEM_SCOPE = 'an item target: it names its project itself with --project.';
/** Why `--chat-project-id` does not apply to an operation on a ruling. */
const RULING_SCOPE = 'a ruling: its id names one ruling across the install.';
/** Why `--chat-project-id` does not apply to a hold operation. */
const HOLD_SCOPE = 'a hold: its scope is its --project and --item.';

/** The flags that name a hold's scope; with neither, a set or lift names the install. */
const HOLD_TARGET = {
  project: {
    kind: 'string',
    value: '<id|name|key>',
    description: 'The registered project, by codebase id, name or project key',
  },
  item: {
    kind: 'string',
    value: '<key>',
    description: 'With --project: the item in it, and the items part_of it',
  },
} as const;
/**
 * The flags of an item target (`itemTargetSchema` in `./run-target`), which every item
 * operation spreads into its input; the table's join checks them against that schema.
 */
const ITEM_TARGET = {
  project: {
    kind: 'string',
    required: true,
    value: '<id|name|key>',
    description: 'The project the item is in, by codebase id, name or project key',
  },
  item: { kind: 'string', required: true, value: '<key>', description: "The item's key" },
} as const;
const HOLD_REASON = {
  reason: { kind: 'string', value: '<text>', description: 'Why, shown wherever the hold is read' },
} as const;

export const operatorDeclarations = declareOperations({
  attentionGet: {
    resource: 'attention',
    action: 'get',
    permission: 'anyone',
    cli: {
      command: ['workflow', 'attention'],
      input: {
        ref: {
          kind: 'string',
          required: true,
          value: '<ref>',
          description:
            'In place of listing: read the open item the queue lists under that ref, with no list\nflag; refused (exit 2) once it closed or moved',
        },
      },
      selectedBy: 'ref',
      noProjectScope: REF_SCOPE,
    },
    http: {
      method: 'get',
      summary: 'Read the open attention item a ref names',
      failure: 'Failed to get the attention item',
    },
  },
  attentionFeed: {
    resource: 'attention',
    action: 'feed',
    permission: 'anyone',
    cli: {
      command: ['workflow', 'attention'],
      modeFlag: {
        flag: 'wait',
        description:
          'Wait until the attention items differ from --after, print what changed and every\nopen ref with the next cursor, and exit; exit 3 when --timeout passes first',
      },
      // Help shows one row per flag for the whole command, so `--after`, `--project`, `--all`
      // and `--label` describe the list and `--watch` modes too.
      input: {
        after: {
          kind: 'string',
          value: '<cursor>',
          description:
            'With --wait: the cursor the last batch printed; without it the current set, at once\nWith --watch --protocol: replay readable events after a cursor; gaps may remain',
        },
        timeout: {
          kind: 'integer',
          value: '<seconds>',
          description: 'With --wait --after: how long to wait, at most 240 (the default)',
        },
        project: {
          kind: 'string',
          value: '<id|name|key>',
          description: 'Scope to another project',
        },
        all: { kind: 'boolean', description: 'The whole install' },
        label: {
          kind: 'pairs',
          value: '<k=v>',
          description: 'Exact label match; repeat to require several',
        },
      },
      // A read records nothing, so a declared name would be dropped.
      refusesAs: true,
      noProjectScope:
        "this command: its scope is --project, --all, or the working directory's project.",
    },
    // POST: a cursor over many items outgrows a query string.
    http: {
      method: 'post',
      summary:
        'Wait until the attention items differ from a cursor, then return what changed, every open ref and the next cursor',
      failure: 'Failed to read the attention feed',
    },
  },
  attentionAnswer: {
    resource: 'attention',
    action: 'answer',
    permission: 'runStarter',
    cli: {
      command: ['workflow', 'answer'],
      input: {
        ref: {
          kind: 'string',
          required: true,
          value: '<ref>',
          description: 'The pause or ask to answer, by the ref the attention queue lists',
        },
        choose: {
          kind: 'strings',
          value: '<id>',
          description:
            'A choice the pause accepts: a declared option; repeat for a multi_select (omit for a message form)',
        },
        recommended: {
          kind: 'boolean',
          description: 'In place of --choose: the option the wait or ask recommends',
        },
        text: {
          kind: 'string',
          value: '<text>',
          description: 'Free text recorded with the answer',
        },
      },
      noProjectScope: REF_SCOPE,
    },
    http: {
      method: 'post',
      summary: 'Answer an attention queue item by its ref',
      failure: 'Failed to answer the attention item',
    },
  },
  attentionWithdraw: {
    resource: 'attention',
    action: 'withdraw',
    permission: 'runStarter',
    cli: {
      command: ['workflow', 'withdraw'],
      input: {
        ref: {
          kind: 'string',
          required: true,
          value: '<ref>',
          description: 'The ask, or wait:<run-id> for the open waits of a completed run',
        },
      },
      noProjectScope: REF_SCOPE,
    },
    http: {
      method: 'post',
      summary: 'Withdraw an ask, or the open waits, a completed run left, by its ref',
      failure: 'Failed to withdraw the attention item',
    },
  },
  attentionLabel: {
    resource: 'attention',
    action: 'label',
    permission: 'runStarter',
    cli: {
      command: ['workflow', 'label'],
      input: {
        ref: {
          kind: 'string',
          required: true,
          value: '<ref>',
          description: 'The attention wait to label, by the ref the attention queue lists',
        },
        set: { kind: 'pairs', value: '<k=v>', description: 'Set a label; repeatable' },
        unset: { kind: 'strings', value: '<k>', description: 'Remove a label; repeatable' },
      },
      refusesAs: true,
      noProjectScope: REF_SCOPE,
    },
    http: {
      method: 'post',
      summary: 'Set or remove labels on the attention wait a ref names',
      failure: 'Failed to label the attention item',
    },
  },
  waitSignal: {
    resource: 'wait',
    action: 'signal',
    permission: 'runStarter',
    cli: {
      command: ['workflow', 'signal'],
      input: {
        ref: {
          kind: 'string',
          required: true,
          value: '<ref>',
          description:
            'The event wait to signal, by the ref the run shows for it; to send event data,\npass { ref, data } with --data-file instead',
        },
      },
      noProjectScope: REF_SCOPE,
    },
    http: {
      method: 'post',
      summary: 'Signal the event wait a ref names, with optional event data',
      failure: 'Failed to signal the event wait',
    },
  },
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
  triggerRetry: {
    resource: 'trigger',
    action: 'retry',
    // A refused start has no starter.
    permission: 'admin',
    cli: {
      input: {
        receipt: {
          kind: 'string',
          value: '<receipt-id>',
          description: 'The refused receipt, as attention or `trigger list` names it',
        },
        binding: {
          kind: 'string',
          value: '<binding-id>',
          description: 'The refused binding to start again; required when several were refused',
        },
        ref: {
          kind: 'string',
          value: '<stopped-ref>',
          description:
            'In place of --receipt: the stopped item whose hand-off is incomplete, as attention names it',
        },
      },
    },
    http: {
      method: 'post',
      summary:
        "Start a refused binding start again from the start it recorded, or hand a stopped run's end on to the trigger files that did not read when it completed",
      failure: 'Failed to retry',
    },
  },
  runCancel: {
    resource: 'run',
    action: 'cancel',
    permission: 'runStarter',
    cli: {
      command: ['workflow', 'cancel'],
      input: {
        run: {
          kind: 'string',
          value: '<run-id>',
          description: 'The run to cancel, by its full id',
        },
        project: {
          kind: 'string',
          value: '<project>',
          description: 'With --item: the project the item is in, by id, name or key',
        },
        item: {
          kind: 'string',
          value: '<key>',
          description: 'In place of --run: the item whose pending or running run to cancel',
        },
        all: {
          kind: 'boolean',
          description: 'With --item: cancel each pending or running run of the item',
        },
      },
      noProjectScope: RUN_TARGET_SCOPE,
    },
    http: {
      method: 'post',
      summary: 'Cancel a pending or running run, by run id or by item',
      failure: 'Failed to cancel the run',
    },
  },
  runAbandon: {
    resource: 'run',
    action: 'abandon',
    permission: 'runStarter',
    cli: {
      command: ['workflow', 'abandon'],
      input: {
        run: {
          kind: 'string',
          value: '<run-id>',
          description:
            'The run to abandon, by its full id: a pending, running, paused or failed run, or a\ncancelled run whose worktree release is retried',
        },
        project: {
          kind: 'string',
          value: '<project>',
          description: 'With --item: the project the item is in, by id, name or key',
        },
        item: {
          kind: 'string',
          value: '<key>',
          description:
            'In place of --run: the item whose pending, running or paused run to abandon',
        },
        all: {
          kind: 'boolean',
          description: 'With --item: abandon each pending, running or paused run of the item',
        },
      },
      noProjectScope: RUN_TARGET_SCOPE,
    },
    http: {
      method: 'post',
      summary:
        'Abandon a run: stop a live owner, record it cancelled, and release its worktrees, by run id or by item',
      failure: 'Failed to abandon the run',
    },
  },
  runPause: {
    resource: 'run',
    action: 'pause',
    permission: 'runStarter',
    cli: {
      command: ['workflow', 'pause'],
      input: {
        run: {
          kind: 'string',
          value: '<run-id>',
          description: 'The run to pause, by its full id',
        },
        project: {
          kind: 'string',
          value: '<project>',
          description: 'With --item: the project the item is in, by id, name or key',
        },
        item: {
          kind: 'string',
          value: '<key>',
          description: 'In place of --run: the item whose running run to pause',
        },
        all: {
          kind: 'boolean',
          description: 'With --item: pause each running run of the item',
        },
      },
      noProjectScope: RUN_TARGET_SCOPE,
    },
    http: {
      method: 'post',
      summary: 'Request a pause of a running run at its next node boundary, by run id or by item',
      failure: 'Failed to pause the run',
    },
  },
  runResume: {
    resource: 'run',
    action: 'resume',
    permission: 'runStarter',
    cli: {
      command: ['workflow', 'resume'],
      input: {
        run: {
          kind: 'string',
          value: '<run-id>',
          description:
            'The run to resume, by its full id: a failed or paused one, or a running one whose owner is gone',
        },
        project: {
          kind: 'string',
          value: '<project>',
          description: 'With --item: the project the item is in, by id, name or key',
        },
        item: {
          kind: 'string',
          value: '<key>',
          description: 'In place of --run: the item whose failed or paused run to resume',
        },
        all: {
          kind: 'boolean',
          description: 'With --item: resume each failed or paused run of the item',
        },
      },
      noProjectScope: RUN_TARGET_SCOPE,
    },
    http: {
      method: 'post',
      summary:
        'Resume a failed, paused or ownerless running run, by run id or by item; answers once it continues',
      failure: 'Failed to resume the run',
    },
  },
  runRestart: {
    resource: 'run',
    action: 'restart',
    permission: 'runStarter',
    cli: {
      command: ['workflow', 'restart'],
      input: {
        run: {
          kind: 'string',
          value: '<run-id>',
          description:
            'The run to start again from its record, by its full id: a failed, cancelled or completed top-level run',
        },
        project: {
          kind: 'string',
          value: '<project>',
          description: 'With --item: the project the item is in, by id, name or key',
        },
        item: {
          kind: 'string',
          value: '<key>',
          description:
            'In place of --run: the item whose stopped run to start again, as attention lists it',
        },
      },
      noProjectScope: RUN_TARGET_SCOPE,
    },
    http: {
      method: 'post',
      summary:
        'Start a stopped run again from its record, by run id or by item: its workflow, message, inputs, definitions, item, base branch and checkout hand-off',
      failure: 'Failed to restart the run',
    },
  },
  itemConfigSet: {
    resource: 'item',
    action: 'configSet',
    // The config decides which providers and accounts the items' runs spend.
    permission: 'admin',
    cli: {
      command: ['workflow', 'config'],
      input: {
        project: {
          kind: 'string',
          required: true,
          value: '<project>',
          description: 'The project the items are in, by id, name or key',
        },
        item: {
          kind: 'string',
          value: '<key>',
          description: 'The item to set; without it, every open item of the project',
        },
        config: {
          kind: 'string',
          required: true,
          value: '<absolute path>',
          description: 'The run config file the items run on from their next start',
        },
      },
      noProjectScope: RUN_TARGET_SCOPE,
    },
    http: {
      method: 'post',
      summary:
        'Set the run config one item, or every open item of a project, runs on from its next start',
      failure: 'Failed to set the item config',
    },
  },
  rulingRecord: {
    resource: 'ruling',
    action: 'record',
    // A ruling has no starter: it reaches every later run on the item.
    permission: 'admin',
    cli: {
      input: {
        ...ITEM_TARGET,
        text: {
          kind: 'string',
          required: true,
          value: '<text>',
          description: "The decision, as the stages that read the item's answers will see it",
        },
      },
      noProjectScope: ITEM_SCOPE,
    },
    http: {
      method: 'post',
      summary:
        'Record a ruling on an item, a decision made without a question being asked, and name the waiting starts it will not reach',
      failure: 'Failed to record the ruling',
    },
  },
  rulingWithdraw: {
    resource: 'ruling',
    action: 'withdraw',
    permission: 'admin',
    cli: {
      input: {
        ruling: {
          kind: 'string',
          required: true,
          value: '<id>',
          description: 'The ruling to withdraw, by its id',
        },
      },
      noProjectScope: RULING_SCOPE,
    },
    http: {
      method: 'post',
      summary:
        'Withdraw a ruling, keeping its record, and name the waiting starts the withdrawal will not reach',
      failure: 'Failed to withdraw the ruling',
    },
  },
  capacityList: {
    resource: 'capacity',
    action: 'list',
    permission: 'anyone',
    cli: {
      input: {
        resource: {
          kind: 'string',
          value: '<name>',
          description: 'Show only this resource',
        },
      },
    },
    http: {
      method: 'get',
      summary: "List each resource's limit, where it comes from, its holders and its queue",
      failure: 'Failed to list capacity',
    },
  },
  capacitySet: {
    resource: 'capacity',
    action: 'set',
    // An install-wide number reaches every user's runs.
    permission: 'admin',
    cli: {
      input: {
        resource: {
          kind: 'string',
          required: true,
          value: '<name>',
          description: 'The resource to set',
        },
        limit: {
          kind: 'integer',
          required: true,
          value: '<n>',
          description: 'How many runs it admits at once, a positive whole number',
        },
      },
    },
    http: {
      method: 'post',
      summary: 'Set how many runs a resource admits at once, and admit the starts that now fit',
      failure: 'Failed to set capacity',
    },
  },
  backupCreate: {
    resource: 'backup',
    action: 'create',
    // A backup copies the install's secrets; a list reads any directory on the server's machine.
    permission: 'admin',
    cli: {
      command: ['home', 'backup'],
      input: {
        to: {
          kind: 'string',
          required: true,
          value: '<dir>',
          description: 'The absolute directory the new backup directory is made in',
        },
        insideHome: {
          kind: 'boolean',
          description: 'Allow <dir> inside the home, which deleting the home would delete too',
        },
      },
    },
    http: {
      method: 'post',
      summary: "Back up the install's database and operator files to a directory",
      failure: 'Failed to back up the install',
    },
  },
  backupList: {
    resource: 'backup',
    action: 'list',
    permission: 'admin',
    cli: {
      command: ['home', 'backups'],
      input: {
        from: {
          kind: 'string',
          required: true,
          value: '<dir>',
          description: 'The absolute directory whose backups to list',
        },
      },
    },
    http: {
      method: 'get',
      summary: 'List the backups of the install in a directory',
      failure: 'Failed to list the backups',
    },
  },
  backupRestore: {
    resource: 'backup',
    action: 'restore',
    permission: 'admin',
    cli: {
      command: ['home', 'restore'],
      input: {
        backup: {
          kind: 'string',
          required: true,
          value: '<path>',
          description: 'The absolute path of a backup `archon home backups` lists',
        },
      },
    },
    // A server holds the store open, so over HTTP restore always refuses and names the server.
    // The route exists so an HTTP caller gets that typed refusal, not a missing route.
    http: {
      method: 'post',
      summary: 'Restore the install from a backup (refused while a server holds the store)',
      failure: 'Failed to restore the install',
    },
  },
  holdSet: {
    resource: 'hold',
    action: 'set',
    // A hold has no starter: it keeps every run in its scope.
    permission: 'admin',
    cli: {
      input: { ...HOLD_TARGET, ...HOLD_REASON },
      noProjectScope: HOLD_SCOPE,
    },
    http: {
      method: 'post',
      summary: 'Hold new runs on the install, a project or an item',
      failure: 'Failed to set the hold',
    },
  },
  holdAllow: {
    resource: 'hold',
    action: 'allow',
    permission: 'admin',
    cli: {
      // An allow names the project it lets through; a set or lift with none names the install.
      input: {
        ...HOLD_TARGET,
        project: { ...HOLD_TARGET.project, required: true },
        ...HOLD_REASON,
      },
      noProjectScope: HOLD_SCOPE,
    },
    http: {
      method: 'post',
      summary: 'Allow a project or an item through every broader hold that keeps it',
      failure: 'Failed to allow through the hold',
    },
  },
  holdLift: {
    resource: 'hold',
    action: 'lift',
    permission: 'admin',
    cli: {
      input: HOLD_TARGET,
      // A lift records only what it removed, not who removed it.
      refusesAs: true,
      noProjectScope: HOLD_SCOPE,
    },
    http: {
      method: 'post',
      summary: 'Lift the hold, or the allows, set on the install, a project or an item',
      failure: 'Failed to lift the hold',
    },
  },
  holdList: {
    resource: 'hold',
    action: 'list',
    permission: 'anyone',
    cli: {
      input: {},
      refusesAs: true,
      noProjectScope: HOLD_SCOPE,
    },
    http: {
      method: 'get',
      summary: 'Every hold on the install, a project or an item, and every allow through one',
      failure: 'Failed to read the holds',
    },
  },
});

export type OperatorDeclarations = typeof operatorDeclarations;
export type OperatorOperationName = keyof OperatorDeclarations;
