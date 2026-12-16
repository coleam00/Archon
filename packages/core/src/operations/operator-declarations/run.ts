/** The `run` operator operations, joined into the one table in `../operator-declarations`. */
import { declareOperations } from '../operation-names';
import { RUN_TARGET_SCOPE } from './scopes';

export const runDeclarations = declareOperations({
  runStart: {
    resource: 'run',
    action: 'start',
    permission: 'identified',
    cli: {
      command: ['workflow', 'run'],
      // `archon workflow run <name>` stays the CLI's own launch until it moves onto the table.
      selectedBy: 'workflow',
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
        model: {
          kind: 'pairs',
          value: '<tier|@alias=model>',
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
          description: "Cut the run's worktree from, and read its workflows on, this base branch",
        },
        noWorktree: {
          kind: 'boolean',
          description: "Run in the project's checkout, without a worktree",
        },
        adopt: {
          kind: 'string',
          value: '<run-id>',
          description: "Continue an ended run's checkout, by id or id prefix in the project",
        },
        supersedes: {
          kind: 'string',
          value: '<run-id>',
          description: 'Record the run as replacing an ended run, by id or id prefix',
        },
        conversation: {
          kind: 'string',
          value: '<id>',
          description: "The run's conversation id, to correlate it with the caller's own",
        },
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
});
