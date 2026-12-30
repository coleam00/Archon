/** The `wait` operator operations, joined into the one table in `../operator-declarations`. */
import { declareOperations } from '../operation-names';
import { REF_SCOPE } from './scopes';

export const waitDeclarations = declareOperations({
  waitSignal: {
    resource: 'wait',
    action: 'signal',
    permission: 'runStarter',
    readOnly: false,
    deletes: null,
    cli: {
      command: ['workflow', 'signal'],
      input: {
        ref: {
          kind: 'string',
          required: true,
          value: '<ref>',
          description:
            'The event wait to signal, by the ref the run shows for it; to send event data,\npass { ref, data } with --data-file instead',
        },
      },
      noProjectScope: REF_SCOPE,
    },
    http: {
      method: 'post',
      summary: 'Signal the event wait a ref names, with optional event data',
      failure: 'Failed to signal the event wait',
    },
  },
});
