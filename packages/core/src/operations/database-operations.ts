/**
 * Recreate the engine tables a PostgreSQL database lost: an operator operation, the
 * implementation of its declaration in `./operator-declarations`.
 *
 * Opening the database never does this, because an empty table hides that its rows are gone.
 * Running the operation is the operator's decision to go on without them, or to have the tables
 * back before restoring rows, so its result says what is lost in words every surface carries.
 */
import { createLogger } from '@archon/paths';
import { z } from 'zod';
import type { IDatabase, LostTableRepair } from '../db/adapters/types';
import { getDatabase, getDatabaseType } from '../db/connection';
import { inputInvalidRefusalSchema, operationOver, refusalSet } from './operation';
import { operatorDeclarations } from './operator-declarations';
import { notPermittedRefusalSchema } from './run-authorization';

let cachedLog: ReturnType<typeof createLogger> | undefined;
const log = (): ReturnType<typeof createLogger> =>
  (cachedLog ??= createLogger('operations.database'));

const databaseRefusals = refusalSet({
  name: 'DatabaseRecreateTablesRefusal',
  schema: z.discriminatedUnion('code', [
    inputInvalidRefusalSchema,
    notPermittedRefusalSchema,
    z.object({ code: z.literal('store_not_postgresql'), message: z.string() }),
  ]),
  kinds: {
    input_invalid: 'invalid',
    not_permitted: 'forbidden',
    store_not_postgresql: 'conflict',
  },
  described: {
    invalid: 'The input does not fit: it takes nothing',
    forbidden: 'Only the operator or an admin may recreate tables',
    conflict: 'The install does not use PostgreSQL',
  },
});

function isLostTableRepair(db: IDatabase): db is IDatabase & LostTableRepair {
  return typeof (db as Partial<LostTableRepair>).recreateMissingTables === 'function';
}

/** The install's PostgreSQL database, or undefined; opens no other kind of store to find out. */
function lostTableRepair(): LostTableRepair | undefined {
  if (getDatabaseType() !== 'postgresql') return undefined;
  const db = getDatabase();
  return isLostTableRepair(db) ? db : undefined;
}

const recreatedMessage = (tables: readonly string[]): string =>
  tables.length === 0
    ? 'No engine table is missing; nothing was changed.'
    : `Recreated ${tables.length} engine table(s), empty: ${tables.join(', ')}. The rows they held ` +
      'are gone from this database and come back only from a backup. Foreign keys other tables ' +
      'had on them are not restored.';

const databaseRecreateTables = operationOver<unknown>()(
  operatorDeclarations.databaseRecreateTables,
  {
    input: z.strictObject({}),
    result: z.object({
      /** The tables that were missing and are now empty. */
      recreated: z.array(z.string()),
      message: z.string(),
    }),
    refusals: { set: databaseRefusals, codes: ['store_not_postgresql'] },
    run: async () => {
      const repair = lostTableRepair();
      if (!repair)
        return databaseRefusals.refuse({
          code: 'store_not_postgresql',
          message:
            'This operation repairs a PostgreSQL database, and the install does not use one. ' +
            'A SQLite database gets a missing table back, empty, whenever Archon opens it.',
        });
      const recreated = await repair.recreateMissingTables();
      if (recreated.length > 0) log().info({ tables: recreated }, 'database.tables_recreated');
      return { ok: true, result: { recreated, message: recreatedMessage(recreated) } };
    },
  }
);

export const databaseOperationEntries = { databaseRecreateTables } as const;
