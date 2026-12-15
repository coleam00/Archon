/** The `trigger` operator operations, joined into the one table in `../operator-declarations`. */
import { declareOperations } from '../operation-names';

export const triggerDeclarations = declareOperations({
  triggerRetry: {
    resource: 'trigger',
    action: 'retry',
    // A refused start has no starter.
    permission: 'admin',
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
});
