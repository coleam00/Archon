import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { TERMINAL_WORKFLOW_STATUSES } from '@archon/workflows/schemas/workflow-run';
import { postgresDialect } from './adapters/postgres';
import { getSchemaSQL } from './bundled-schema';

test('embeds the combined Postgres schema exactly', () => {
  expect(getSchemaSQL()).toBe(
    readFileSync(resolve(import.meta.dir, '../../../../migrations/000_combined.sql'), 'utf8')
  );
});

/** The text after `ON <table>` up to the `;` of one CREATE INDEX, whitespace collapsed. */
function indexBody(name: string): string {
  const match = new RegExp(`CREATE INDEX IF NOT EXISTS ${name}\\s+ON ([^;]+);`).exec(
    getSchemaSQL()
  );
  expect(match).not.toBeNull();
  return (match?.[1] ?? '').replace(/\s+/g, ' ').trim();
}

// The SQLite halves are held by plan tests in sqlite-migrations.test.ts. Postgres proves the
// predicate by meaning, not text, but a stale list or path still silently falls back to a scan.
test('the admission and wake-pass run indexes follow the queries they serve', () => {
  const terminal = TERMINAL_WORKFLOW_STATUSES.map(status => `'${status}'`).join(', ');
  expect(indexBody('idx_workflow_runs_live')).toBe(
    `remote_agent_workflow_runs(started_at, id) WHERE status NOT IN (${terminal})`
  );
  expect(indexBody('idx_workflow_runs_scheduled_resume')).toBe(
    `remote_agent_workflow_runs((${postgresDialect.jsonText('metadata', 'scheduled_resume.resumeAt')}))`
  );
});
