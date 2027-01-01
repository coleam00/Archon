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
          onCli: 'No flag gives event data: to send it, pass ref and data as JSON with --data-file',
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
