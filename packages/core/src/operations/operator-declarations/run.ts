/** The `run` operator operations, joined into the one table in `../operator-declarations`. */
import { declareOperations } from '../operation-names';
import { RUN_LIST_FLAGS, RUN_LIST_LIMIT, RUN_LIST_SCOPE } from './run-list';
import { INSTALL_SCOPE, RUN_TARGET_SCOPE } from './scopes';

/** The confirmation every run cleanup takes: without it, a cleanup only lists. */
const YES = {
  kind: 'boolean',
  description: 'Remove what is listed; without it, nothing is removed',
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
          description: 'The workflow to start, by name',
          required: true,
        },
        project: {
          kind: 'string',
          value: '<project>',
          description: 'The project to start it in, by id, name or key',
          required: true,
        },
        item: {
          kind: 'string',
          value: '<key>',
          description: 'The item the run is on',
        },
        message: {
          kind: 'string',
          value: '<text>',
          description: "The run's message, its $ARGUMENTS",
        },
        inputs: {
          kind: 'pairs',
          flag: 'input',
          value: '<name=value>',
          description: "A value for one of the workflow's declared inputs; repeatable",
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
          description: 'A run config layer for this run, from a YAML or JSON file',
        },
        model: {
          kind: 'pairs',
          value: '<tier|@alias>=<provider>/<model>',
          description: 'Rebind a tier or @alias for this run; repeatable',
        },
        configFromRun: {
          kind: 'string',
          value: '<run-id>',
          description: 'Run on the config the run with this id, or id prefix, started with',
        },
        branch: {
          kind: 'string',
          value: '<name>',
          description: 'Work in a worktree on this branch, reusing its checkout when one exists',
        },
        from: {
          kind: 'string',
          value: '<ref>',
          description: "Cut the run's worktree from this branch or commit",
        },
        base: {
          kind: 'string',
          value: '<branch>',
          description:
            "Cut the run's worktree from, and read its workflows and pack settings on, this base branch",
        },
        noWorktree: {
          kind: 'boolean',
          description: "Run in the project's checkout, without a worktree",
        },
        container: {
          kind: 'boolean',
          description: 'Run a folder project in a container',
        },
        adopt: {
          kind: 'string',
          value: '<run-id>',
          description: "Continue an ended run's checkout, by id or id prefix in the project",
        },
        supersedes: {
          kind: 'string',
          value: '<run-id>',
          description:
            "Record the run as replacing an ended run, by id or id prefix; for the same workflow it takes over that run's inputs, except those read from the item, which are read again, and each input you give replaces that one",
        },
        conversation: {
          kind: 'string',
          value: '<id>',
          description:
            "An Archon conversation, by record id, that records the run's messages, and its result card on a hosted chat platform (streaming live when a server drains it); one you cannot reach is refused",
        },
      },
      switches: {
        'no-follow':
          'Return once the start is admitted or queued, instead of following the run to its end',
        'no-queue': 'Refuse the start rather than queue it, and say what it would wait for',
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
    readOnly: false,
    deletes: null,
    cli: {
      takesAs: true,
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
        rerun: {
          kind: 'strings',
          value: '<step>',
          description:
            'A finished step to do again, with everything that depends on it; repeatable',
        },
        reason: {
          kind: 'string',
          value: '<text>',
          description: 'With --rerun: why, recorded with who asked',
        },
      },
      noProjectScope: RUN_TARGET_SCOPE,
    },
    http: {
      method: 'post',
      summary:
        'Resume a failed, paused or ownerless running run, by run id or by item, and do the finished steps named in rerun again; answers once it continues',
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
          description: "The run's id, or that of a start that has no run yet",
          required: true,
        },
        verbose: {
          kind: 'boolean',
          description:
            "Also each node's output, timing and provider sessions, in every loop round too",
        },
        throughput: {
          kind: 'boolean',
          description: 'Also the effective output tok/s per recorded agent attempt and run',
        },
      },
      noProjectScope: 'this command: it reads the run its id names, in any project.',
    },
    // A read despite the POST: a query string carries no boolean.
    http: {
      method: 'post',
      summary:
        'Read one run, or a start that has no run yet: why it ended, what each node did, what it waits for and needs, what it returned and spent, the messages operators sent its steps, and where its checkout is',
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
          description: 'Only runs in this status (running, completed, failed, ...); repeatable',
        },
        open: {
          kind: 'boolean',
          description:
            'Only failed runs nobody took over: no run adopted or superseded them, and their\nitem was not ended; not with --status',
        },
        after: {
          kind: 'string',
          value: '<next>',
          description: 'The following page: next of the page before, from --json',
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
          description:
            'List the runs that ended at or after this time, whenever they started; with\n--failed or --outcome. A failed run that was resumed leaves the list until it ends again',
          required: true,
        },
        until: {
          kind: 'string',
          value: '<ISO>',
          description:
            'With --since: only those that ended at or before this time; a duration in --since\nthen counts back from it',
        },
        failed: {
          kind: 'boolean',
          description:
            'With --since: the runs that failed, each with why: status failed, or completed\nwith the boolean outcome failed; and the starts refused in that time. Named\noutcomes are counted, not judged',
        },
        outcome: {
          kind: 'string',
          value: '<name>',
          description:
            'With --since: the runs that completed with this named outcome, one their workflow\ndeclares; never the boolean succeeded or failed',
        },
        ...RUN_LIST_FLAGS,
      },
      noProjectScope: RUN_LIST_SCOPE,
    },
    // A read despite the POST: a query string carries no number or boolean.
    http: {
      method: 'post',
      summary:
        'List the runs that ended in a time: those that failed, by status or by the boolean outcome they completed with, each with why, and the starts refused then, or those that completed with one named outcome',
      failure: 'Failed to list the ended runs',
    },
  },
  runListLimitWaits: {
    resource: 'run',
    action: 'listLimitWaits',
    permission: 'anyone',
    readOnly: true,
    cli: {
      command: ['workflow', 'limit-waits'],
      input: {
        since: {
          kind: 'string',
          value: '<40m|24h|7d|2w|ISO>',
          description:
            'The waits that overlap the time from then to now, also those that began earlier; without\nit, the default window of archon metrics',
        },
        project: RUN_LIST_FLAGS.project,
        all: RUN_LIST_FLAGS.all,
        limit: {
          ...RUN_LIST_FLAGS.limit,
          description: `How many waits to list (default ${String(RUN_LIST_LIMIT.default)}, at most ${String(RUN_LIST_LIMIT.max)}); the count and the total\ntime cover every match`,
        },
      },
      noProjectScope: RUN_LIST_SCOPE,
    },
    // A read despite the POST: a query string carries no number or boolean.
    http: {
      method: 'post',
      summary:
        "List the waits for a provider's limit in a window, over or not: the run and its item, when each began and ended, the provider, and whether a quota was used up or a rate limit was hit, with their count and total time",
      failure: "Failed to list the waits for a provider's limit",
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
          description:
            'The running run whose stalled turns to end, by its full id; the run keeps running',
        },
        project: {
          kind: 'string',
          value: '<project>',
          description: 'With --item: the project the item is in, by id, name or key',
        },
        item: {
          kind: 'string',
          value: '<key>',
          description: 'In place of --run: the item whose running run has a stalled turn',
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
  runSteer: {
    resource: 'run',
    action: 'steer',
    permission: 'runStarter',
    readOnly: false,
    deletes: null,
    cli: {
      command: ['workflow', 'steer'],
      input: {
        run: {
          kind: 'string',
          value: '<run-id>',
          description: 'The running run, by its full id',
        },
        project: {
          kind: 'string',
          value: '<project>',
          description: 'With --item: the project the item is in, by id, name or key',
        },
        item: {
          kind: 'string',
          value: '<key>',
          description: 'In place of --run: the item whose running run to write to',
        },
        node: {
          kind: 'string',
          value: '<step>',
          description: 'The running step whose agent gets the message',
          required: true,
        },
        message: {
          kind: 'string',
          value: '<text>',
          description: 'What to tell the agent',
          required: true,
        },
      },
      takesAs: true,
      noProjectScope: RUN_TARGET_SCOPE,
    },
    http: {
      method: 'post',
      summary:
        "Send a message to a running step's agent while it works, by run id or by item. The run's owner hands it over at its next check, and runGet then says under operatorMessages whether it was handed to the agent",
      failure: 'Failed to record the message',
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
          description:
            'The ended run whose managed container to remove again, by its full id, as attention lists it',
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
          description:
            'The ended run whose processes to end, by its full id, as attention lists it',
        },
        processes: {
          kind: 'strings',
          flag: 'process',
          value: '<pid>',
          description: 'Only this process of those attention lists for the run; repeatable',
        },
      },
      noProjectScope: RUN_TARGET_SCOPE,
    },
    http: {
      method: 'post',
      summary: 'End the processes an ended run left running, all that Archon found or some of them',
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
          description:
            'Delete runs that ended more than <n> days ago, with their files, and state revisions older than that (default: 7)',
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
