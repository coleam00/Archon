/** The `run` operator operations, joined into the one table in `../operator-declarations`. */
import { declareOperations } from '../operation-names';
import { RUN_LIST_FLAGS, RUN_LIST_SCOPE } from './run-list';
import { INSTALL_SCOPE, RUN_TARGET_SCOPE } from './scopes';

/** The confirmation every run cleanup takes: without it, a cleanup only lists. */
const YES = {
  kind: 'boolean',
} as const;

export const runDeclarations = declareOperations({
  runStart: {
    resource: 'run',
    action: 'start',
    permission: 'identified',
    readOnly: false,
    deletes: null,
    cli: {
      command: ['workflow', 'run'],
      input: {
        workflow: {
          kind: 'string',
          value: '<name>',
          required: true,
        },
        project: {
          kind: 'string',
          value: '<project>',
          required: true,
        },
        item: {
          kind: 'string',
          value: '<key>',
        },
        message: {
          kind: 'string',
          value: '<text>',
        },
        inputs: {
          kind: 'pairs',
          flag: 'input',
          value: '<name=value>',
          files: {
            flag: 'input-file',
            value: '<name=path>',
            description:
              "A declared input whose value is the file's exact content, read by the CLI; repeatable",
          },
        },
        config: {
          kind: 'document',
          value: '<path>',
        },
        model: {
          kind: 'pairs',
          value: '<tier|@alias>=<provider>/<model>',
        },
        configFromRun: {
          kind: 'string',
          value: '<run-id>',
        },
        branch: {
          kind: 'string',
          value: '<name>',
        },
        from: {
          kind: 'string',
          value: '<ref>',
        },
        base: {
          kind: 'string',
          value: '<branch>',
        },
        noWorktree: {
          kind: 'boolean',
        },
        container: {
          kind: 'boolean',
          onCli: 'The flag only turns it on: for false, pass container: false with --data-file',
        },
        adopt: {
          kind: 'string',
          value: '<run-id>',
        },
        supersedes: {
          kind: 'string',
          value: '<run-id>',
        },
        conversation: {
          kind: 'string',
          value: '<id>',
        },
      },
      switches: {
        'no-follow':
          'Return once the start is admitted or queued, instead of following the run to its end',
        'no-queue': 'Refuse the start rather than queue it behind the runs holding its slot',
      },
    },
    http: {
      method: 'post',
      summary:
        'Start a workflow run in a project: recorded as a start the host admits, queues or refuses; answers with the run once admitted',
      failure: 'Failed to start the run',
    },
  },
  runCancel: {
    resource: 'run',
    action: 'cancel',
    permission: 'runStarter',
    readOnly: false,
    deletes:
      'The container of a container run, with every change not yet written back to the project.\nThe scratch files of the run. Its worktrees stay.',
    cli: {
      command: ['workflow', 'cancel'],
      input: {
        run: {
          kind: 'string',
          value: '<run-id>',
        },
        project: {
          kind: 'string',
          value: '<project>',
        },
        item: {
          kind: 'string',
          value: '<key>',
        },
        all: {
          kind: 'boolean',
        },
      },
      noProjectScope: RUN_TARGET_SCOPE,
    },
    http: {
      method: 'post',
      summary: 'Cancel a run that has not ended, by run id or by item',
      failure: 'Failed to cancel the run',
    },
  },
  runAbandon: {
    resource: 'run',
    action: 'abandon',
    permission: 'runStarter',
    readOnly: false,
    deletes:
      'Uncommitted files, git-ignored ones included, in the worktrees that the run and its unfinished or cancelled sub-runs created.\nCommits stay on their branch; a branch Archon made that has none of its own is deleted.\nThe container of a container run, with every change not yet written back to the project.\nThe scratch files of the run.',
    cli: {
      command: ['workflow', 'abandon'],
      input: {
        run: {
          kind: 'string',
          value: '<run-id>',
        },
        project: {
          kind: 'string',
          value: '<project>',
        },
        item: {
          kind: 'string',
          value: '<key>',
        },
        all: {
          kind: 'boolean',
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
    readOnly: false,
    deletes: null,
    cli: {
      takesAs: true,
      command: ['workflow', 'pause'],
      input: {
        run: {
          kind: 'string',
          value: '<run-id>',
        },
        project: {
          kind: 'string',
          value: '<project>',
        },
        item: {
          kind: 'string',
          value: '<key>',
        },
        all: {
          kind: 'boolean',
        },
      },
      noProjectScope: RUN_TARGET_SCOPE,
    },
    http: {
      method: 'post',
      summary:
        'Request a pause of a running run before its next node, loop round or list item, by run id or by item',
      failure: 'Failed to pause the run',
    },
  },
  runResume: {
    resource: 'run',
    action: 'resume',
    permission: 'runStarter',
    readOnly: false,
    deletes: null,
    cli: {
      command: ['workflow', 'resume'],
      input: {
        run: {
          kind: 'string',
          value: '<run-id>',
        },
        project: {
          kind: 'string',
          value: '<project>',
        },
        item: {
          kind: 'string',
          value: '<key>',
        },
        all: {
          kind: 'boolean',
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
  runGet: {
    resource: 'run',
    action: 'get',
    permission: 'anyone',
    readOnly: true,
    cli: {
      command: ['workflow', 'get'],
      word: 'run',
      input: {
        run: {
          kind: 'string',
          value: '<run-id>',
          required: true,
        },
        verbose: {
          kind: 'boolean',
        },
        throughput: {
          kind: 'boolean',
        },
      },
      noProjectScope: 'this command: it reads the run its id names, in any project.',
    },
    // A read despite the POST: a query string carries no boolean.
    http: {
      method: 'post',
      summary:
        'Read one run, or a start that has no run yet: why it ended, what each node did, what it waits for and needs, what it returned and spent, and where its checkout is',
      failure: 'Failed to read the run',
    },
  },
  runList: {
    resource: 'run',
    action: 'list',
    permission: 'anyone',
    readOnly: true,
    cli: {
      command: ['workflow', 'runs'],
      input: {
        ...RUN_LIST_FLAGS,
        status: {
          kind: 'strings',
          value: '<status>',
        },
        open: {
          kind: 'boolean',
        },
        after: {
          kind: 'string',
          value: '<next>',
        },
      },
      switches: {
        throughput:
          'Also print the effective output throughput of the listed runs; not with --json',
      },
      noProjectScope: RUN_LIST_SCOPE,
    },
    // A read despite the POST: a query string carries no number, list or boolean.
    http: {
      method: 'post',
      summary:
        'List runs, newest start first, a page at a time: every run, those in some statuses, or the failed ones nobody took over',
      failure: 'Failed to list the runs',
    },
  },
  runListEnded: {
    resource: 'run',
    action: 'listEnded',
    permission: 'anyone',
    readOnly: true,
    cli: {
      command: ['workflow', 'runs'],
      selectedBy: 'since',
      input: {
        since: {
          kind: 'string',
          value: '<40m|24h|7d|2w|ISO>',
          required: true,
        },
        failed: {
          kind: 'boolean',
        },
        outcome: {
          kind: 'string',
          value: '<name>',
        },
        ...RUN_LIST_FLAGS,
      },
      noProjectScope: RUN_LIST_SCOPE,
    },
    // A read despite the POST: a query string carries no number or boolean.
    http: {
      method: 'post',
      summary:
        'List the runs that ended since a time: those that failed, by status or by the boolean outcome they completed with, each with why, or those that completed with one named outcome',
      failure: 'Failed to list the ended runs',
    },
  },
  runEndTurn: {
    resource: 'run',
    action: 'endTurn',
    permission: 'runStarter',
    readOnly: false,
    deletes: 'The unfinished work of the stalled turns.',
    cli: {
      command: ['workflow', 'end-turn'],
      input: {
        run: {
          kind: 'string',
          value: '<run-id>',
        },
        project: {
          kind: 'string',
          value: '<project>',
        },
        item: {
          kind: 'string',
          value: '<key>',
        },
      },
      noProjectScope: RUN_TARGET_SCOPE,
    },
    http: {
      method: 'post',
      summary:
        "Record a request to end a running run's stalled turns, discarding their unfinished work, without cancelling the run; by run id or by item",
      failure: 'Failed to record the end-turn request',
    },
  },
  runRestart: {
    resource: 'run',
    action: 'restart',
    permission: 'runStarter',
    readOnly: false,
    deletes: null,
    cli: {
      command: ['workflow', 'restart'],
      input: {
        run: {
          kind: 'string',
          value: '<run-id>',
        },
        project: {
          kind: 'string',
          value: '<project>',
        },
        item: {
          kind: 'string',
          value: '<key>',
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
  runReleaseContainer: {
    resource: 'run',
    action: 'releaseContainer',
    permission: 'runStarter',
    readOnly: false,
    deletes: 'The container, with every change not yet written back to the project.',
    cli: {
      command: ['workflow', 'release-container'],
      input: {
        run: {
          kind: 'string',
          value: '<run-id>',
          required: true,
        },
      },
      noProjectScope: RUN_TARGET_SCOPE,
    },
    http: {
      method: 'post',
      summary:
        "Retry the removal of an ended run's managed container that its own teardown left behind",
      failure: "Failed to release the run's container",
    },
  },
  runEndProcesses: {
    resource: 'run',
    action: 'endProcesses',
    permission: 'runStarter',
    readOnly: false,
    deletes: null,
    cli: {
      command: ['workflow', 'end-processes'],
      input: {
        run: {
          kind: 'string',
          value: '<run-id>',
          required: true,
        },
        processes: {
          kind: 'strings',
          flag: 'process',
          value: '<pid>',
        },
      },
      noProjectScope: RUN_TARGET_SCOPE,
    },
    http: {
      method: 'post',
      summary:
        'End the processes an ended run left running, all that attention lists for it or some of them',
      failure: "Failed to end the run's processes",
    },
  },
  // Run cleanup removes run records and files across the install, and a run cleanup has no
  // starter, so each needs an admin. The three modes share one command, as the isolation
  // cleanups do; each lists what it would remove unless `yes` is given.
  runDeleteOld: {
    resource: 'run',
    action: 'deleteOld',
    permission: 'admin',
    readOnly: false,
    deletes:
      'With yes: the records, artifacts, logs and frozen workflow sources of the runs, and every state revision older than the same number of days except the latest of each document.',
    cli: {
      command: ['workflow', 'cleanup'],
      input: {
        days: {
          kind: 'integer',
          value: '<n>',
        },
        yes: YES,
      },
      noProjectScope: INSTALL_SCOPE,
    },
    http: {
      method: 'post',
      summary:
        'Delete ended runs older than a number of days, with their files, and prune state revisions older than that; lists them without yes',
      failure: 'Failed to delete old runs',
    },
  },
  runRemoveOrphanFiles: {
    resource: 'run',
    action: 'removeOrphanFiles',
    permission: 'admin',
    readOnly: false,
    deletes: 'With yes: the artifacts, logs and frozen workflow sources that are listed.',
    cli: {
      command: ['workflow', 'cleanup'],
      modeFlag: {
        flag: 'orphans',
        description:
          'Instead, list the files of runs this store has no row for, which a delete left behind',
      },
      input: { yes: YES },
      noProjectScope: INSTALL_SCOPE,
    },
    http: {
      method: 'post',
      summary:
        'Remove the files of runs the store has no row for; lists them without yes, and refuses to remove while another store history shares the home',
      failure: 'Failed to remove the files of deleted runs',
    },
  },
  runRetireFiles: {
    resource: 'run',
    action: 'retireFiles',
    permission: 'admin',
    readOnly: false,
    deletes:
      'With yes: the artifacts, logs, frozen workflow sources and streamed provider events of the runs. Their records stay, but the runs can no longer be resumed or adopted.',
    cli: {
      command: ['workflow', 'cleanup'],
      modeFlag: {
        flag: 'retention',
        description:
          'Instead, list the files and streamed provider event rows of runs that ended more than retention.days ago, which retention removes while keeping their rows and every other event',
      },
      input: { yes: YES },
      noProjectScope: INSTALL_SCOPE,
    },
    http: {
      method: 'post',
      summary:
        'Remove the files and streamed provider events of runs that ended more than retention.days ago, keeping their rows; lists them without yes',
      failure: 'Failed to retire run files',
    },
  },
});
