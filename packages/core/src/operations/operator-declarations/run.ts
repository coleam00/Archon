/** The `run` operator operations, joined into the one table in `../operator-declarations`. */
import { declareOperations } from '../operation-names';
import { RUN_TARGET_SCOPE } from './scopes';

export const runDeclarations = declareOperations({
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
  runEndTurn: {
    resource: 'run',
    action: 'endTurn',
    permission: 'runStarter',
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
