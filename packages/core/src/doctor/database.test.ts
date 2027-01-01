import { describe, it, expect } from 'bun:test';
import { checkDatabase, type DatabaseDeps } from './database';

describe('checkDatabase', () => {
  const schemaVersion = {
    createdAppVersion: '0.5.3',
    appVersion: '0.6.0',
    createdAt: '2026-01-01T00:00:00.000Z',
    appliedAt: '2026-07-01T00:00:00.000Z',
  };

  // Each test states only the field it varies.
  function makeDeps(over: Partial<DatabaseDeps> = {}): DatabaseDeps {
    return {
      pool: { query: async () => undefined },
      getDatabaseType: () => 'sqlite',
      getSchemaVersion: async () => schemaVersion,
      getMissingTables: async () => [],
      describeMissingTables: tables => `lost: ${tables.join(', ')}`,
      ...over,
    };
  }

  it('returns pass when query succeeds', async () => {
    const result = await checkDatabase(makeDeps());
    expect(result.status).toBe('pass');
    expect(result.message).toContain('sqlite');
  });

  it('reports postgres dbType when configured', async () => {
    const result = await checkDatabase(makeDeps({ getDatabaseType: () => 'postgres' }));
    expect(result.status).toBe('pass');
    expect(result.message).toContain('postgres');
  });

  // Schema vintage (#2316): a bug report has to be able to state which build
  // created the database and which last wrote to it.
  it('reports both schema vintages when recorded', async () => {
    const result = await checkDatabase(makeDeps());
    expect(result.message).toContain('schema created by 0.5.3');
    expect(result.message).toContain('last applied by 0.6.0');
  });

  it('says the creation vintage is unknown rather than inventing one', async () => {
    const result = await checkDatabase(
      makeDeps({ getSchemaVersion: async () => ({ ...schemaVersion, createdAppVersion: null }) })
    );
    expect(result.status).toBe('pass');
    expect(result.message).toContain('predates version tracking');
    expect(result.message).toContain('last applied by 0.6.0');
  });

  it('reports an unrecorded vintage without failing the check', async () => {
    const result = await checkDatabase(makeDeps({ getSchemaVersion: async () => null }));
    expect(result.status).toBe('pass');
    expect(result.message).toContain('schema vintage not recorded');
  });

  it('stays "pass" when the vintage read throws — the database is still reachable', async () => {
    const result = await checkDatabase(
      makeDeps({
        getSchemaVersion: async () => {
          throw new Error('no such table: remote_agent_schema_version');
        },
      })
    );
    expect(result.status).toBe('pass');
    expect(result.message).toContain('reachable (sqlite)');
    expect(result.message).toContain('schema vintage not recorded');
  });

  it('fails and names every missing engine table', async () => {
    const result = await checkDatabase(
      makeDeps({
        getMissingTables: async () => ['remote_agent_messages', 'remote_agent_sessions'],
      })
    );
    expect(result.status).toBe('fail');
    expect(result.message).toContain('lost: remote_agent_messages, remote_agent_sessions');
    expect(result.message).toContain('last applied by 0.6.0');
  });

  it('stays "pass" without echoing the error when the table check throws', async () => {
    const result = await checkDatabase(
      makeDeps({
        getMissingTables: async () => {
          throw new Error('connect postgres://archon:secret@db/archon failed');
        },
      })
    );
    expect(result.status).toBe('pass');
    expect(result.message).toContain('reachable (sqlite)');
    expect(result.message).toContain('table check could not run');
    expect(result.message).not.toContain('secret');
  });

  it('returns fail with "not reachable" when query throws', async () => {
    const result = await checkDatabase(
      makeDeps({
        pool: {
          query: async () => {
            throw new Error('connection refused');
          },
        },
        getDatabaseType: () => 'postgres',
      })
    );
    expect(result.status).toBe('fail');
    expect(result.message).toContain('not reachable');
    expect(result.message).toContain('connection refused');
  });
});
