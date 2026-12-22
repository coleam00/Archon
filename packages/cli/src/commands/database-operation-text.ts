/**
 * How the database operation (`home recreate-tables`) reads as CLI text. The command itself is
 * the operator table's (`./operator-operations`).
 */
import type { databaseOperationEntries } from '@archon/core/operations/database-operations';
import type { OperationText } from './operator-operations';

type DatabaseEntries = typeof databaseOperationEntries;

/** What each database operation prints. */
export const DATABASE_OPERATION_TEXT: {
  [Name in keyof DatabaseEntries]: OperationText<DatabaseEntries[Name]>;
} = {
  databaseRecreateTables: { text: async ({ message }) => message },
};
