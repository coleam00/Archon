/**
 * `databaseRecreateTables`'s conformance fixture. The suite runs on SQLite, where every surface
 * answers with the typed refusal; `schema-convergence.postgres.integration.test.ts` covers the
 * repair on PostgreSQL.
 */
import { describe, expect, test } from 'bun:test';
import type { ConformanceHost } from './operation.conformance';

export function databaseConformance(host: ConformanceHost): void {
  describe('database', () => {
    test('recreating tables is refused on an install without PostgreSQL', async () => {
      expect(await host.call('databaseRecreateTables', {})).toMatchObject({
        ok: false,
        refusal: { code: 'store_not_postgresql' },
      });
    });
  });
}
