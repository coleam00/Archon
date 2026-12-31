// @archon-test-isolated
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { createMockQuery, createQueryResult } from '../test/mocks/database';
import { postgresDialect } from './adapters/postgres';
import type { TransactionQuery } from './resource-slots';

// Statements land in the mock of the connection that ran them: the pool, where each one
// commits alone and drops its row lock, or the transaction `mergeMetadata` opened.
const poolQuery = createMockQuery();
const transactionQuery = createMockQuery();
const withTransaction = mock(
  <T>(fn: (query: typeof transactionQuery) => Promise<T>): Promise<T> => fn(transactionQuery)
);

const connection = { ...(await import('./connection')) };
mock.module('./connection', () => ({
  ...connection,
  pool: { query: poolQuery },
  getDatabase: () => ({ withTransaction }),
  getDialect: () => postgresDialect,
  getDatabaseType: () => 'postgresql' as const,
}));

import { mergeMetadata } from './metadata-merge';

const target = { table: 'remote_agent_workflow_runs', id: 'run-1' } as const;
const update = 'UPDATE remote_agent_workflow_runs SET metadata = $2 WHERE id = $1';
const params = ['run-1', '{}'];
const lockingRead = 'SELECT id, metadata FROM remote_agent_workflow_runs WHERE id = $1 FOR UPDATE';

beforeEach(() => {
  for (const query of [poolQuery, transactionQuery]) {
    query.mockReset();
    query.mockResolvedValue(createQueryResult([], 1));
  }
  withTransaction.mockClear();
});

describe('mergeMetadata', () => {
  test('a standalone merge locks the row and updates it in one transaction', async () => {
    await mergeMetadata(target, update, params);

    expect(withTransaction).toHaveBeenCalledTimes(1);
    expect(transactionQuery.mock.calls).toEqual([
      [lockingRead, ['run-1']],
      [update, params],
    ]);
    expect(poolQuery).not.toHaveBeenCalled();
  });

  test("a merge given a query stays in the caller's transaction", async () => {
    const statements: unknown[] = [];
    const callerQuery: TransactionQuery = async (sql, sqlParams) => {
      statements.push([sql, sqlParams]);
      return { rows: [], rowCount: 1 };
    };

    await mergeMetadata(target, update, params, { query: callerQuery });

    expect(statements).toEqual([
      [lockingRead, ['run-1']],
      [update, params],
    ]);
    expect(withTransaction).not.toHaveBeenCalled();
    expect(poolQuery).not.toHaveBeenCalled();
  });
});
