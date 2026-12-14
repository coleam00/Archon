/**
 * What each operator operation is, as plain data: its name, who may use it, its CLI address
 * (with the help of its input flags) and its HTTP address. The operator table (`./operator-operations`) joins every declaration here to its
 * implementation, and the type of that join checks the declaration against the
 * implementation's input, so the two cannot drift.
 *
 * The CLI reads this module at startup, to parse, route and print help, before it knows
 * whether any operation is selected; the implementations load only when one is. So this
 * module imports nothing at runtime: `check:cli-import-boundary` allows it on the CLI's
 * startup graph and proves it stays alone there.
 */
import type { OperationDeclaration } from './operation';

/** Why `--chat-project-id` does not apply to an operation on a ref. */
const REF_SCOPE =
  'a ref: a ref names one item across the install, and project scope on refs comes in a later change.';

/** Why `--chat-project-id` does not apply to an operation over every project. */
const INSTALL_SCOPE = 'this command: it covers every project registered in the install.';
/** Why `--chat-project-id` does not apply to an operation on a run target. */
const RUN_TARGET_SCOPE =
  'a run target: it names its run, or its project, itself, and project scope on run targets comes in a later change.';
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
const HOLD_REASON = {
  reason: { kind: 'string', value: '<text>', description: 'Why, shown wherever the hold is read' },
} as const;

export const operatorDeclarations = {
  get: {
    name: 'get',
    permission: 'anyone',
    cli: {
      command: ['workflow', 'attention'],
      input: {
        ref: {
          kind: 'string',
          value: '<ref>',
          description:
            'In place of listing: read the open item the queue lists under that ref, with no list\nflag; refused (exit 2) once it closed or moved',
        },
      },
      selectedBy: 'ref',
      usage:
        'Usage: archon workflow attention --ref <ref> | --data-file <path|-> [--as <name>] [--json]',
      noProjectScope: REF_SCOPE,
    },
    http: {
      method: 'get',
      path: '/api/attention/item',
      summary: 'Read the open attention item a ref names',
      names: { input: 'GetAttentionItemQuery', result: 'GetAttentionItemResponse' },
      failure: 'Failed to get the attention item',
    },
  },
  attentionFeed: {
    name: 'attentionFeed',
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
      usage:
        'Usage: archon workflow attention --wait [--after <cursor>] [--timeout <seconds>] [--project <id|name|key> | --all] [--label <k=v>]... [--json]\n' +
        '       archon workflow attention --wait --data-file <path|-> [--json]',
      noProjectScope:
        "this command: its scope is --project, --all, or the working directory's project.",
    },
    // POST: a cursor over many items outgrows a query string.
    http: {
      method: 'post',
      path: '/api/attention/feed',
      summary:
        'Wait until the attention items differ from a cursor, then return what changed, every open ref and the next cursor',
      names: { input: 'AttentionFeedBody', result: 'AttentionFeedResponse' },
      failure: 'Failed to read the attention feed',
    },
  },
  answer: {
    name: 'answer',
    permission: 'runStarter',
    cli: {
      command: ['workflow', 'answer'],
      input: {
        ref: {
          kind: 'string',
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
      usage:
        'Usage: archon workflow answer --ref <ref> [--choose <id>... | --recommended] [--text <text>] [--as <name>] [--json]\n' +
        '       archon workflow answer --data-file <path|-> [--as <name>] [--json]',
      noProjectScope: REF_SCOPE,
    },
    http: {
      method: 'post',
      path: '/api/attention/answer',
      summary: 'Answer an attention queue item by its ref',
      names: { input: 'AnswerAttentionItemBody', result: 'AnswerAttentionItemResponse' },
      failure: 'Failed to answer the attention item',
    },
  },
  withdraw: {
    name: 'withdraw',
    permission: 'runStarter',
    cli: {
      command: ['workflow', 'withdraw'],
      input: {
        ref: {
          kind: 'string',
          value: '<ref>',
          description: 'The ask, or wait:<run-id> for the open waits of a completed run',
        },
      },
      usage:
        'Usage: archon workflow withdraw --ref <ref> | --data-file <path|-> [--as <name>] [--json]',
      noProjectScope: REF_SCOPE,
    },
    http: {
      method: 'post',
      path: '/api/attention/withdraw',
      summary: 'Withdraw an ask, or the open waits, a completed run left, by its ref',
      names: { input: 'WithdrawAttentionItemBody', result: 'WithdrawAttentionItemResponse' },
      failure: 'Failed to withdraw the attention item',
    },
  },
  label: {
    name: 'label',
    permission: 'runStarter',
    cli: {
      command: ['workflow', 'label'],
      input: {
        ref: {
          kind: 'string',
          value: '<ref>',
          description: 'The attention wait to label, by the ref the attention queue lists',
        },
        set: { kind: 'pairs', value: '<k=v>', description: 'Set a label; repeatable' },
        unset: { kind: 'strings', value: '<k>', description: 'Remove a label; repeatable' },
      },
      refusesAs: true,
      usage:
        'Usage: archon workflow label --ref <ref> [--set <k=v>]... [--unset <k>]... | --data-file <path|-> [--json]',
      noProjectScope: REF_SCOPE,
    },
    http: {
      method: 'post',
      path: '/api/attention/label',
      summary: 'Set or remove labels on the attention wait a ref names',
      names: { input: 'LabelAttentionItemBody', result: 'LabelAttentionItemResponse' },
      failure: 'Failed to label the attention item',
    },
  },
  'wait-signal': {
    name: 'wait-signal',
    permission: 'runStarter',
    cli: {
      command: ['workflow', 'signal'],
      input: {
        ref: {
          kind: 'string',
          value: '<ref>',
          description:
            'The event wait to signal, by the ref the run shows for it; to send event data,\npass { ref, data } with --data-file instead',
        },
      },
      usage:
        'Usage: archon workflow signal --ref <ref> | --data-file <path|-> [--as <name>] [--json]',
      noProjectScope: REF_SCOPE,
    },
    http: {
      method: 'post',
      path: '/api/waits/signal',
      summary: 'Signal the event wait a ref names, with optional event data',
      names: { input: 'SignalEventWaitBody', result: 'SignalEventWaitResponse' },
      failure: 'Failed to signal the event wait',
    },
  },
  setBaseBranch: {
    name: 'setBaseBranch',
    // A project has no starter: changing or removing one reaches every run in it.
    permission: 'admin',
    cli: {
      command: ['project', 'set'],
      input: {
        project: {
          kind: 'string',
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
      usage:
        'Usage: archon project set --project <id|name> --base-branch <name> | --clear-base-branch [--json]\n' +
        '       archon project set --data-file <path|-> [--json]',
    },
    http: {
      method: 'post',
      path: '/api/projects/base-branch',
      summary: "Set a registered project's base branch, or let it follow the remote default",
      names: { input: 'SetProjectBaseBranchBody', result: 'SetProjectBaseBranchResponse' },
      failure: "Failed to set the project's base branch",
    },
  },
  removeProject: {
    name: 'removeProject',
    permission: 'admin',
    cli: {
      command: ['project', 'remove'],
      input: {
        project: {
          kind: 'string',
          value: '<id|name>',
          description: 'The project, by ID or exact name',
        },
        force: {
          kind: 'boolean',
          description:
            'Remove even while runs or asks hold its checkouts; containers and a worktree\nGit will not remove still keep the project',
        },
      },
      usage:
        'Usage: archon project remove --project <id|name> [--force] [--json]\n' +
        '       archon project remove --data-file <path|-> [--json]',
    },
    http: {
      method: 'post',
      path: '/api/projects/remove',
      summary: 'Remove a project: its worktrees, its registration, and its managed clone',
      names: { input: 'RemoveProjectBody', result: 'RemoveProjectResponse' },
      failure: 'Failed to remove the project',
    },
  },
  environments: {
    name: 'environments',
    permission: 'anyone',
    cli: {
      command: ['isolation', 'list'],
      input: {},
      usage: 'Usage: archon isolation list [--json]',
      noProjectScope: INSTALL_SCOPE,
    },
    http: {
      method: 'get',
      path: '/api/isolation/environments',
      summary: "List every project's active worktrees and the container environments",
      names: {
        input: 'ListIsolationEnvironmentsQuery',
        result: 'ListIsolationEnvironmentsResponse',
      },
      failure: 'Failed to list isolation environments',
    },
  },
  cleanupStale: {
    name: 'cleanupStale',
    // A cleanup reaches every project's worktrees.
    permission: 'admin',
    cli: {
      command: ['isolation', 'cleanup'],
      input: {
        days: {
          kind: 'integer',
          value: '<n>',
          description:
            'Remove worktrees inactive for <n> days or more, and containers created that long ago',
        },
      },
      selectedBy: 'days',
      usage: 'Usage: archon isolation cleanup --days <n> | --data-file <path|-> [--json]',
      noProjectScope: INSTALL_SCOPE,
    },
    http: {
      method: 'post',
      path: '/api/isolation/cleanup/stale',
      summary:
        'Remove eligible worktrees inactive for a number of days, and containers created that long ago',
      names: { input: 'CleanupStaleEnvironmentsBody', result: 'CleanupStaleEnvironmentsResponse' },
      failure: 'Failed to clean up stale environments',
    },
  },
  cleanupMerged: {
    name: 'cleanupMerged',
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
      usage:
        'Usage: archon isolation cleanup --merged [--include-closed] [--release-gone] [--data-file <path|->] [--json]',
      noProjectScope: INSTALL_SCOPE,
    },
    http: {
      method: 'post',
      path: '/api/isolation/cleanup/merged',
      summary:
        "Remove merged worktrees, and ended runs' worktrees whose commits are all on the remote",
      names: { input: 'CleanupMergedWorktreesBody', result: 'CleanupMergedWorktreesResponse' },
      failure: 'Failed to clean up merged worktrees',
    },
  },
  triggerRetry: {
    name: 'triggerRetry',
    // A refused start has no starter.
    permission: 'admin',
    cli: {
      command: ['trigger', 'retry'],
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
      usage:
        'Usage: archon trigger retry --receipt <receipt-id> [--binding <binding-id>] | --ref <stopped-ref> [--json]\n' +
        '       archon trigger retry --data-file <path|-> [--json]',
    },
    http: {
      method: 'post',
      path: '/api/triggers/retry',
      summary:
        "Start a refused binding start again from the start it recorded, or hand a stopped run's end on to the trigger files that did not read when it completed",
      names: { input: 'TriggerRetryBody', result: 'TriggerRetryResponse' },
      failure: 'Failed to retry',
    },
  },
  run_cancel: {
    name: 'run_cancel',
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
      usage:
        'Usage: archon workflow cancel --run <run-id> | --project <project> --item <key> [--all] | --data-file <path|-> [--as <name>] [--json]',
      noProjectScope: RUN_TARGET_SCOPE,
    },
    http: {
      method: 'post',
      path: '/api/workflows/runs/cancel',
      summary: 'Cancel a pending or running run, by run id or by item',
      names: { input: 'CancelRunBody', result: 'CancelRunResponse' },
      failure: 'Failed to cancel the run',
    },
  },
  run_abandon: {
    name: 'run_abandon',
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
      usage:
        'Usage: archon workflow abandon --run <run-id> | --project <project> --item <key> [--all] | --data-file <path|-> [--as <name>] [--json]',
      noProjectScope: RUN_TARGET_SCOPE,
    },
    http: {
      method: 'post',
      path: '/api/workflows/runs/abandon',
      summary:
        'Abandon a run: stop a live owner, record it cancelled, and release its worktrees, by run id or by item',
      names: { input: 'AbandonRunBody', result: 'AbandonRunResponse' },
      failure: 'Failed to abandon the run',
    },
  },
  run_pause: {
    name: 'run_pause',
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
      usage:
        'Usage: archon workflow pause --run <run-id> | --project <project> --item <key> [--all] | --data-file <path|-> [--as <name>] [--json]',
      noProjectScope: RUN_TARGET_SCOPE,
    },
    http: {
      method: 'post',
      path: '/api/workflows/runs/pause',
      summary: 'Request a pause of a running run at its next node boundary, by run id or by item',
      names: { input: 'PauseRunBody', result: 'PauseRunResponse' },
      failure: 'Failed to pause the run',
    },
  },
  run_resume: {
    name: 'run_resume',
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
      usage:
        'Usage: archon workflow resume --run <run-id> | --project <project> --item <key> [--all] | --data-file <path|-> [--as <name>] [--json]',
      noProjectScope: RUN_TARGET_SCOPE,
    },
    http: {
      method: 'post',
      path: '/api/workflows/runs/resume',
      summary:
        'Resume a failed, paused or ownerless running run, by run id or by item; answers once it continues',
      names: { input: 'ResumeRunBody', result: 'ResumeRunResponse' },
      failure: 'Failed to resume the run',
    },
  },
  run_restart: {
    name: 'run_restart',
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
      usage:
        'Usage: archon workflow restart --run <run-id> | --project <project> --item <key> | --data-file <path|-> [--as <name>] [--json]',
      noProjectScope: RUN_TARGET_SCOPE,
    },
    http: {
      method: 'post',
      path: '/api/workflows/runs/restart',
      summary:
        'Start a stopped run again from its record, by run id or by item: its workflow, message, inputs, definitions, item, base branch and checkout hand-off',
      names: { input: 'RestartRunBody', result: 'RestartRunResponse' },
      failure: 'Failed to restart the run',
    },
  },
  itemConfigSet: {
    name: 'itemConfigSet',
    // The config decides which providers and accounts the items' runs spend.
    permission: 'admin',
    cli: {
      command: ['workflow', 'config'],
      input: {
        project: {
          kind: 'string',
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
          value: '<absolute path>',
          description: 'The run config file the items run on from their next start',
        },
      },
      usage:
        'Usage: archon workflow config --project <project> [--item <key>] --config <absolute path> | --data-file <path|-> [--as <name>] [--json]',
      noProjectScope: RUN_TARGET_SCOPE,
    },
    http: {
      method: 'post',
      path: '/api/items/config',
      summary:
        'Set the run config one item, or every open item of a project, runs on from its next start',
      names: { input: 'SetItemConfigBody', result: 'SetItemConfigResponse' },
      failure: 'Failed to set the item config',
    },
  },
  capacityList: {
    name: 'capacityList',
    permission: 'anyone',
    cli: {
      command: ['capacity', 'list'],
      input: {
        resource: {
          kind: 'string',
          value: '<name>',
          description: 'Show only this resource',
        },
      },
      usage: 'Usage: archon capacity list [--resource <name>] [--json]',
    },
    http: {
      method: 'get',
      path: '/api/capacity',
      summary: "List each resource's limit, where it comes from, its holders and its queue",
      names: { input: 'ListCapacityQuery', result: 'ListCapacityResponse' },
      failure: 'Failed to list capacity',
    },
  },
  capacitySet: {
    name: 'capacitySet',
    // An install-wide number reaches every user's runs.
    permission: 'admin',
    cli: {
      command: ['capacity', 'set'],
      input: {
        resource: { kind: 'string', value: '<name>', description: 'The resource to set' },
        limit: {
          kind: 'integer',
          value: '<n>',
          description: 'How many runs it admits at once, a positive whole number',
        },
      },
      usage:
        'Usage: archon capacity set --resource <name> --limit <n> | --data-file <path|-> [--json]',
    },
    http: {
      method: 'post',
      path: '/api/capacity/set',
      summary: 'Set how many runs a resource admits at once, and admit the starts that now fit',
      names: { input: 'SetCapacityBody', result: 'SetCapacityResponse' },
      failure: 'Failed to set capacity',
    },
  },
  backup: {
    name: 'backup',
    // A backup copies the install's secrets; a list reads any directory on the server's machine.
    permission: 'admin',
    cli: {
      command: ['home', 'backup'],
      input: {
        to: {
          kind: 'string',
          value: '<dir>',
          description: 'The absolute directory the new backup directory is made in',
        },
        'inside-home': {
          kind: 'boolean',
          description: 'Allow <dir> inside the home, which deleting the home would delete too',
        },
      },
      usage:
        'Usage: archon home backup --to <absolute dir> [--inside-home] [--json]\n' +
        '       archon home backup --data-file <path|-> [--json]',
    },
    http: {
      method: 'post',
      path: '/api/home/backups',
      summary: "Back up the install's database and operator files to a directory",
      names: { input: 'BackupHomeBody', result: 'BackupHomeResponse' },
      failure: 'Failed to back up the install',
    },
  },
  listBackups: {
    name: 'listBackups',
    permission: 'admin',
    cli: {
      command: ['home', 'backups'],
      input: {
        from: {
          kind: 'string',
          value: '<dir>',
          description: 'The absolute directory whose backups to list',
        },
      },
      usage:
        'Usage: archon home backups --from <absolute dir> [--json]\n' +
        '       archon home backups --data-file <path|-> [--json]',
    },
    http: {
      method: 'get',
      path: '/api/home/backups',
      summary: 'List the backups of the install in a directory',
      names: { input: 'ListBackupsQuery', result: 'ListBackupsResponse' },
      failure: 'Failed to list the backups',
    },
  },
  restore: {
    name: 'restore',
    permission: 'admin',
    cli: {
      command: ['home', 'restore'],
      input: {
        backup: {
          kind: 'string',
          value: '<path>',
          description: 'The absolute path of a backup `archon home backups` lists',
        },
      },
      usage:
        'Usage: archon home restore --backup <absolute path> [--json]\n' +
        '       archon home restore --data-file <path|-> [--json]',
    },
    // A server holds the store open, so over HTTP restore always refuses and names the server.
    // The route exists so an HTTP caller gets that typed refusal, not a missing route.
    http: {
      method: 'post',
      path: '/api/home/restore',
      summary: 'Restore the install from a backup (refused while a server holds the store)',
      names: { input: 'RestoreHomeBody', result: 'RestoreHomeResponse' },
      failure: 'Failed to restore the install',
    },
  },
  'hold-set': {
    name: 'hold-set',
    // A hold has no starter: it keeps every run in its scope.
    permission: 'admin',
    cli: {
      command: ['hold', 'set'],
      input: { ...HOLD_TARGET, ...HOLD_REASON },
      usage:
        'Usage: archon hold set [--project <id|name|key> [--item <key>]] [--reason <text>] | --data-file <path|-> [--as <name>] [--json]',
      noProjectScope: HOLD_SCOPE,
    },
    http: {
      method: 'post',
      path: '/api/holds/set',
      summary: 'Hold new runs on the install, a project or an item',
      names: { input: 'SetHoldBody', result: 'SetHoldResponse' },
      failure: 'Failed to set the hold',
    },
  },
  'hold-allow': {
    name: 'hold-allow',
    permission: 'admin',
    cli: {
      command: ['hold', 'allow'],
      input: { ...HOLD_TARGET, ...HOLD_REASON },
      usage:
        'Usage: archon hold allow --project <id|name|key> [--item <key>] [--reason <text>] | --data-file <path|-> [--as <name>] [--json]',
      noProjectScope: HOLD_SCOPE,
    },
    http: {
      method: 'post',
      path: '/api/holds/allow',
      summary: 'Allow a project or an item through every broader hold that keeps it',
      names: { input: 'AllowHoldBody', result: 'AllowHoldResponse' },
      failure: 'Failed to allow through the hold',
    },
  },
  'hold-lift': {
    name: 'hold-lift',
    permission: 'admin',
    cli: {
      command: ['hold', 'lift'],
      input: HOLD_TARGET,
      // A lift records only what it removed, not who removed it.
      refusesAs: true,
      usage:
        'Usage: archon hold lift [--project <id|name|key> [--item <key>]] | --data-file <path|-> [--json]',
      noProjectScope: HOLD_SCOPE,
    },
    http: {
      method: 'post',
      path: '/api/holds/lift',
      summary: 'Lift the hold, or the allows, set on the install, a project or an item',
      names: { input: 'LiftHoldBody', result: 'LiftHoldResponse' },
      failure: 'Failed to lift the hold',
    },
  },
  'hold-list': {
    name: 'hold-list',
    permission: 'anyone',
    cli: {
      command: ['hold', 'list'],
      input: {},
      refusesAs: true,
      usage: 'Usage: archon hold list [--json]',
      noProjectScope: HOLD_SCOPE,
    },
    http: {
      method: 'get',
      path: '/api/holds',
      summary: 'Every hold on the install, a project or an item, and every allow through one',
      names: { input: 'ListHoldsQuery', result: 'Holds' },
      failure: 'Failed to read the holds',
    },
  },
} as const satisfies Readonly<Record<string, OperationDeclaration>>;

export type OperatorDeclarations = typeof operatorDeclarations;
export type OperatorOperationName = keyof OperatorDeclarations;
