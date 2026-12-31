import type { QueryResult, QueryResultRow } from 'pg';
import { mock, type Mock } from 'bun:test';

export const createMockQuery = (): Mock<
  (...args: unknown[]) => Promise<QueryResult<QueryResultRow>>
> =>
  mock<(...args: unknown[]) => Promise<QueryResult<QueryResultRow>>>(() =>
    Promise.resolve(createQueryResult<QueryResultRow>([]))
  );

// Helper to create mock query results
export function createQueryResult<T extends QueryResultRow>(
  rows: T[],
  rowCount?: number
): QueryResult<T> {
  return {
    rows,
    rowCount: rowCount ?? rows.length,
    command: 'SELECT',
    oid: 0,
    fields: [],
  };
}
