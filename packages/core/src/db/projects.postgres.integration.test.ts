// @archon-test-isolated
// @archon-test-postgres
/**
 * The project and environment variable stores on PostgreSQL. Opt-in via ARCHON_TEST_PG_URL,
 * which only reaches the server: the file creates and drops its own scratch database.
 */
import { afterAll, beforeAll, describe } from 'bun:test';
import { Pool } from 'pg';
import { projectEnvVarContract, projectStoreContract } from '../test/project-store-contract';
import { closeDatabase, getDatabase, resetDatabase } from './connection';

const baseUrl = process.env.ARCHON_TEST_PG_URL;
const inheritedDatabaseUrl = process.env.DATABASE_URL;
const scratchName = `archon_projects_${crypto.randomUUID().replaceAll('-', '')}`;
let admin: Pool;

describe.skipIf(!baseUrl)('projects on PostgreSQL', () => {
  beforeAll(async () => {
    admin = new Pool({ connectionString: baseUrl });
    await admin.query(`CREATE DATABASE "${scratchName}"`);
    const url = new URL(baseUrl!);
    url.pathname = `/${scratchName}`;
    process.env.DATABASE_URL = url.toString();
    resetDatabase();
    await getDatabase().query('SELECT 1');
  }, 120000);

  afterAll(async () => {
    await closeDatabase();
    if (inheritedDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = inheritedDatabaseUrl;
    await admin.query(`DROP DATABASE IF EXISTS "${scratchName}" WITH (FORCE)`);
    await admin.end();
  }, 120000);

  projectStoreContract();
  projectEnvVarContract();
});
