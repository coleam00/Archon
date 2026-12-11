/**
 * The operator operations: every operation an operator (a person or their agent) runs on
 * the install, on one table. The CLI dispatch, the HTTP API and the conformance suite serve
 * every entry from it, so a new operation joins by adding its entry here: it gets its
 * `archon` command and its `/api` route, with its OpenAPI, from the entry's own data.
 */
import { attentionOperationEntries } from './attention-operations';
import { operationTable, type TableDeps } from './operation';

export const operatorOperations = operationTable({ ...attentionOperationEntries });
export type OperatorOperations = typeof operatorOperations;
export type OperatorOperationName = keyof OperatorOperations & string;
/** What the table's operations read, all together. */
export type OperatorDeps = TableDeps<OperatorOperations>;
