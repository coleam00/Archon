/** The `trigger` operator operations, joined into the one table in `../operator-declarations`. */
import { declareOperations } from '../operation-names';

export const triggerDeclarations = declareOperations({
  triggerRetry: {
    resource: 'trigger',
    action: 'retry',
    // A refused start has no starter.
    permission: 'admin',
    cli: {
      // A grant records who granted it.
      takesAs: true,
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
            'Allow one more start past the start limit it was refused at, recorded as granted by you; only for a start refused at its limit',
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
  // A stuck start has no starter, so its repairs need an admin, as a retry does.
  triggerWithdraw: {
    resource: 'trigger',
    action: 'withdraw',
    permission: 'admin',
    cli: {
      input: {
        request: {
          kind: 'string',
          value: '<request-id>',
          required: true,
          description: 'The queued request, as `trigger inspect` or attention names it',
        },
      },
    },
    http: {
      method: 'post',
      summary:
        'Withdraw an untouched queued start request, so it no longer holds the queue behind it, and remove the source its launch captured',
      failure: 'Failed to withdraw the queued start',
    },
  },
  triggerRecoverPreparation: {
    resource: 'trigger',
    action: 'recoverPreparation',
    permission: 'admin',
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
