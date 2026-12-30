/** The `trigger` operator operations, joined into the one table in `../operator-declarations`. */
import { declareOperations } from '../operation-names';

export const triggerDeclarations = declareOperations({
  triggerRetry: {
    resource: 'trigger',
    action: 'retry',
    // A refused start has no starter.
    permission: 'admin',
    readOnly: false,
    deletes: null,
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
        "Start a refused binding start again from the start it recorded, or start the kept messages an event binding refused for one fault, each once, or hand a stopped run's end on to the trigger files that did not read when it completed",
      failure: 'Failed to retry',
    },
  },
  // A stuck start has no starter, so its repairs need an admin, as a retry does.
  triggerWithdraw: {
    resource: 'trigger',
    action: 'withdraw',
    permission: 'admin',
    readOnly: false,
    deletes: 'The workflow source that a queued start captured.',
    cli: {
      takesAs: true,
      input: {
        request: {
          kind: 'string',
          value: '<request-id>',
          required: true,
          description:
            'The start to withdraw: the receipt `workflow run` prints or attention names, or the queued request `trigger inspect` names',
        },
        binding: {
          kind: 'string',
          value: '<binding-id>',
          description:
            'The binding whose start to withdraw; required when a receipt has several that can be',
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
        'Withdraw a start that has not run: one not yet prepared, such as one a hold keeps, one waiting in its queue, whose captured source is removed, or a refused one that stops no item, which leaves attention',
      failure: 'Failed to withdraw the start',
    },
  },
  triggerRecoverPreparation: {
    resource: 'trigger',
    action: 'recoverPreparation',
    permission: 'admin',
    readOnly: false,
    deletes: null,
    cli: {
      input: {
        receipt: {
          kind: 'string',
          value: '<receipt-id>',
          required: true,
          description: 'The receipt whose binding is stuck in preparation',
        },
        binding: {
          kind: 'string',
          value: '<binding-id>',
          required: true,
          description: 'The binding stuck in preparation',
        },
        owner: {
          kind: 'string',
          value: '<owner-id>',
          required: true,
          description:
            'The preparation owner the receipt records; nothing is reset once another owns it',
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
        "Put a binding whose preparation owner has stopped back to pending, so its host's next drain prepares it, while that owner is still the one recorded",
      failure: 'Failed to recover the preparation',
    },
  },
});
