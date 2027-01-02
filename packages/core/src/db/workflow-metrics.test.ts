import { expect, test } from 'bun:test';
import { getSchemaSQL } from './bundled-schema';
import { postgresDialect } from './adapters/postgres';
import { metricRecordsSql } from './workflow-metrics';

const normalize = (sql: string): string => sql.replace(/\s+/g, ' ').trim();

// SQLite enforces its half through INDEXED BY; PostgreSQL silently falls back to a scan.
test.each([[undefined], ['factory.prs_merged']])(
  'the PostgreSQL metric records query (name: %p) carries the partial index predicate verbatim',
  name => {
    const index =
      /CREATE INDEX IF NOT EXISTS idx_workflow_events_metrics\s+ON [^\n]+\s+WHERE ([^;]+);/.exec(
        getSchemaSQL()
      );
    expect(index).not.toBeNull();
    const predicate = normalize(index?.[1] ?? '');
    const query = normalize(metricRecordsSql(postgresDialect, [], name)).replace(/\be\./g, '');
    expect(query).toContain(`WHERE ${predicate}`);
  }
);
