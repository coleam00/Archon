/**
 * What each operator operation is, as plain data: its name, its CLI address (with the help of
 * its input flags) and its HTTP address. The operator table (`./operator-operations`) joins every declaration here to its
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

export const operatorDeclarations = {
  get: {
    name: 'get',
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
  answer: {
    name: 'answer',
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
            'A choice the pause accepts: a gate decision or a declared option; repeat for a multi_select (omit for a message form)',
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
  environments: {
    name: 'environments',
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
  run_cancel: {
    name: 'run_cancel',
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
      noProjectScope:
        'a run target: it names its run, or its project, itself, and project scope on run targets comes in a later change.',
    },
    http: {
      method: 'post',
      path: '/api/workflows/runs/cancel',
      summary: 'Cancel a pending or running run, by run id or by item',
      names: { input: 'CancelRunBody', result: 'CancelRunResponse' },
      failure: 'Failed to cancel the run',
    },
  },
  capacityList: {
    name: 'capacityList',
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
} as const satisfies Readonly<Record<string, OperationDeclaration>>;

export type OperatorDeclarations = typeof operatorDeclarations;
export type OperatorOperationName = keyof OperatorDeclarations;
