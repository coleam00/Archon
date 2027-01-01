/** The `start` operator operations, joined into the one table in `../operator-declarations`. */
import { declareOperations } from '../operation-names';

export const startDeclarations = declareOperations({
  startRetry: {
    resource: 'start',
    action: 'retry',
    // A refused start has no starter.
    permission: 'admin',
    readOnly: false,
    deletes: null,
    cli: {
      input: {
        start: {
          kind: 'string',
          value: '<start-id>',
          required: true,
          description: 'The refused start, as attention or `trigger list` names it, or its receipt',
        },
        binding: {
          kind: 'string',
          value: '<binding-id>',
          description:
            'The refused binding to start again; required when --start is a receipt that refused several',
        },
        grant: {
          kind: 'boolean',
          description:
            'Allow the start one more time past the start limit that refused it; records you as the granter',
        },
        sameFault: {
          kind: 'boolean',
          description:
            'Start every kept message its event binding refused for the same fault, up to this one, as attention lists them in one entry: each once, by the binding as it is now',
        },
      },
    },
    http: {
      method: 'post',
      summary:
        'Start a refused binding start again from the start it recorded, or start the kept messages an event binding refused for one fault, each once',
      failure: 'Failed to retry',
    },
  },
  // A stuck start has no starter, so its repairs need an admin, as a retry does.
  startWithdraw: {
    resource: 'start',
    action: 'withdraw',
    permission: 'admin',
    readOnly: false,
    deletes: 'The workflow source that a queued start captured.',
    cli: {
      takesAs: true,
      input: {
        start: {
          kind: 'string',
          value: '<start-id>',
          required: true,
          description:
            'The start to withdraw, by the id `workflow run` prints or attention names, or its receipt',
        },
        binding: {
          kind: 'string',
          value: '<binding-id>',
          description:
            'The binding whose start to withdraw; required when --start is a receipt that has several that can be',
        },
        sameFault: {
          kind: 'boolean',
          description:
            'Withdraw every message its event binding refused for the same fault, up to this one, as attention lists them in one entry',
        },
      },
    },
    http: {
      method: 'post',
      summary:
        'Withdraw a start that has not run: one not yet prepared, such as one a hold keeps, one waiting in its queue, whose captured source is removed, or a refused one that stops no item or that a later run on its item did not answer, which leaves attention',
      failure: 'Failed to withdraw the start',
    },
  },
  startRecoverPreparation: {
    resource: 'start',
    action: 'recoverPreparation',
    permission: 'admin',
    readOnly: false,
    deletes: null,
    cli: {
      input: {
        start: {
          kind: 'string',
          value: '<start-id>',
          required: true,
          description: 'The start stuck in preparation, or its receipt',
        },
        binding: {
          kind: 'string',
          value: '<binding-id>',
          description:
            'The binding stuck in preparation; required when --start is a receipt that made several',
        },
        owner: {
          kind: 'string',
          value: '<owner-id>',
          required: true,
          description:
            'The preparation owner the start records; nothing is reset once another owns it',
        },
        yes: {
          kind: 'boolean',
          required: true,
          description: 'Confirm the recorded owner process has stopped',
        },
      },
    },
    http: {
      method: 'post',
      summary:
        "Put a start whose preparation owner has stopped back to pending, so its host's next drain prepares it, while that owner is still the one recorded",
      failure: 'Failed to recover the preparation',
    },
  },
});
