// @archon-test-isolated
// @archon-test-postgres
// Skipped without `ARCHON_TEST_PG_URL`; CI's postgres-parity job runs it.
import { randomUUID } from 'node:crypto';
import { describe, test } from 'bun:test';
import { SQL } from 'bun';
import { assertStateUpdateRace } from '../test-support/state-update-race';

const baseUrl = process.env.ARCHON_TEST_PG_URL;
describe.skipIf(!baseUrl)('state.update on a scratch PostgreSQL database', () => {
  test('twenty concurrent state.update calls all arrive on PostgreSQL', async () => {
    const name = `archon_state_race_${randomUUID().replaceAll('-', '')}`;
    const url = new URL(baseUrl!);
    url.pathname = `/${name}`;
    const admin = new SQL(baseUrl!);
    try {
      await admin.unsafe(`CREATE DATABASE "${name}"`);
      await assertStateUpdateRace(url.toString());
    } finally {
      await admin.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      await admin.close();
    }
  }, 300_000);
});
