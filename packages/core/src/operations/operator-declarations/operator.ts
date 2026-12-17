/** The `operator` operator operations, joined into the one table in `../operator-declarations`. */
import { declareOperations } from '../operation-names';

export const operatorIdentityDeclarations = declareOperations({
  operatorWhoami: {
    resource: 'operator',
    action: 'whoami',
    permission: 'anyone',
    readOnly: true,
    // `--as` changes the answer, so the command takes it rather than refuse it.
    cli: { command: ['operator', 'whoami'], input: {}, takesAs: true },
    http: {
      method: 'get',
      summary:
        'Who the caller acts as: the name or user id every write it makes records, and its role, which decides the operations it may use',
      failure: 'Failed to read who the caller is',
    },
  },
});
