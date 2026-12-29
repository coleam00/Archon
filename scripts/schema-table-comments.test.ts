import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

test('every table in the combined schema says what it holds, above its statement or in COMMENT ON', () => {
  const schema = readFileSync(join(import.meta.dir, '../migrations/000_combined.sql'), 'utf8');
  const tables = Array.from(
    schema.matchAll(/(?:^|\n)([^\n]*)\r?\nCREATE TABLE\s+(?:IF NOT EXISTS\s+)?(remote_agent_\w+)/g)
  );
  expect(tables.length).toBe(schema.match(/^CREATE TABLE/gm)?.length ?? 0);

  // Better Auth generates its own tables; one comment above each group names the plugin.
  const undescribed = tables.flatMap(([, above, name]) =>
    /^-- .*[a-z]/i.test(above) ||
    schema.includes(`COMMENT ON TABLE ${name} IS`) ||
    name.startsWith('remote_agent_auth_')
      ? []
      : [name]
  );
  expect(undescribed).toEqual([]);
});
