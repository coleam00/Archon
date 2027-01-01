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
        },
        binding: {
          kind: 'string',
          value: '<binding-id>',
        },
        grant: {
          kind: 'boolean',
        },
        sameFault: {
          kind: 'boolean',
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
        },
        binding: {
          kind: 'string',
          value: '<binding-id>',
        },
        sameFault: {
          kind: 'boolean',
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
        },
        binding: {
          kind: 'string',
          value: '<binding-id>',
        },
        owner: {
          kind: 'string',
          value: '<owner-id>',
          required: true,
        },
        yes: {
          kind: 'boolean',
          required: true,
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
