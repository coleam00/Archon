/** The `trigger` operator operation, joined into the one table in `../operator-declarations`. */
import { declareOperations } from '../operation-names';

export const triggerDeclarations = declareOperations({
  triggerRetryHandOff: {
    resource: 'trigger',
    action: 'retryHandOff',
    permission: 'admin',
    readOnly: false,
    deletes: null,
    cli: {
      input: {
        ref: {
          kind: 'string',
          value: '<stopped-ref>',
          required: true,
          description: 'The stopped item whose hand-off is incomplete, as attention names it',
        },
      },
    },
    http: {
      method: 'post',
      summary:
        "Hand a stopped run's end on to the trigger files that did not read when it completed",
      failure: 'Failed to hand the end on',
    },
  },
});
