/** The `tracker` operator operations, joined into the one table in `../operator-declarations`. */
import { declareOperations } from '../operation-names';

export const trackerDeclarations = declareOperations({
  trackerRelease: {
    resource: 'tracker',
    action: 'release',
    // A pass has no starter, and letting go of one lets another process run the project's pass.
    permission: 'admin',
    readOnly: false,
    deletes: null,
    cli: {
      input: {
        project: {
          kind: 'string',
          required: true,
          value: '<key>',
          description: 'The tracked project, as the itemTracker config names it',
        },
      },
    },
    http: {
      method: 'post',
      summary: "Let go of a tracked project's pass held by a process this host cannot prove gone",
      failure: 'Failed to release the tracker pass',
    },
  },
});
