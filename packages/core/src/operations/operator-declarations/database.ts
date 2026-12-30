/** The `database` operator operations, joined into the one table in `../operator-declarations`. */
import { declareOperations } from '../operation-names';

export const databaseDeclarations = declareOperations({
  databaseRecreateTables: {
    resource: 'database',
    action: 'recreateTables',
    permission: 'admin',
    readOnly: false,
    deletes: null,
    cli: { command: ['home', 'recreate-tables'], input: {} },
    http: {
      method: 'post',
      summary: 'Recreate the engine tables the PostgreSQL database has lost, empty',
      failure: 'Failed to recreate the missing tables',
    },
  },
});
