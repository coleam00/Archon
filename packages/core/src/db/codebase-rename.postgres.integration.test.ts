// @archon-test-isolated
// @archon-test-postgres
import { expect, mock, test } from 'bun:test';
import { Pool } from 'pg';
import { PostgresAdapter, postgresDialect } from './adapters/postgres';

const baseUrl = process.env.ARCHON_TEST_PG_URL;
const ROUNDS = 25;

test.skipIf(!baseUrl)(
  'PostgreSQL serializes project storage claims and renames',
  async () => {
    if (!baseUrl) throw new Error('ARCHON_TEST_PG_URL is required');
    const admin = new Pool({ connectionString: baseUrl });
    const scratchName = `archon_codebase_rename_${crypto.randomUUID().replaceAll('-', '')}`;
    let db: PostgresAdapter | undefined;
    let created = false;
    try {
      await admin.query(`CREATE DATABASE "${scratchName}"`);
      created = true;
      const scratchUrl = new URL(baseUrl);
      scratchUrl.pathname = `/${scratchName}`;
      db = new PostgresAdapter(scratchUrl.toString());
      const adapter = db;
      mock.module('./connection', () => ({
        pool: adapter,
        getDatabase: () => adapter,
        getDialect: () => postgresDialect,
        getDatabaseType: () => 'postgresql',
      }));
      const codebases = await import('./codebases');

      const claims = await Promise.allSettled([
        codebases.createCodebase({ name: 'My App', kind: 'folder', default_cwd: '/first' }),
        codebases.createCodebase({ name: 'my-app', kind: 'folder', default_cwd: '/second' }),
      ]);
      expect(claims.filter(claim => claim.status === 'fulfilled')).toHaveLength(1);
      const managed = await Promise.all([
        codebases.createManagedCodebase({
          name: 'acme/api',
          default_cwd: '/first',
          repository_url: 'https://github.com/acme/api',
        }),
        codebases.createManagedCodebase({
          name: 'acme/api',
          default_cwd: '/second',
          repository_url: 'https://gitlab.example/acme/api',
        }),
      ]);
      expect(new Set(managed.map(project => project.name)).size).toBe(2);
      expect(new Set(managed.map(project => project.default_cwd)).size).toBe(2);

      // Two clones of one remote: only the registration that gets the row places its checkout.
      const place = mock(async () => undefined);
      const clones = await Promise.allSettled(
        ['first', 'second'].map(name =>
          codebases.createCodebase(
            {
              name: `clones/${name}`,
              default_cwd: `/clones/${name}`,
              repository_url: 'https://github.com/acme/cloned',
            },
            { place }
          )
        )
      );
      expect(clones.filter(clone => clone.status === 'fulfilled')).toHaveLength(1);
      expect(place).toHaveBeenCalledTimes(1);

      // Checkout placement relies on this: no two callers are ever inside the lock together.
      let inside = 0;
      const together = await Promise.all(
        Array.from({ length: 8 }, () =>
          codebases.withRegistrationLock(async registered => {
            inside++;
            await Bun.sleep(5);
            const count = inside;
            inside--;
            return { count, registered: registered.length };
          })
        )
      );
      const rows = (await codebases.listCodebaseClaims()).length;
      expect(together).toEqual(Array(8).fill({ count: 1, registered: rows }));

      // Under READ COMMITTED, a NOT EXISTS check in two concurrent UPDATEs of
      // different rows sees neither rename; repeat to make an unguarded race show.
      for (let round = 0; round < ROUNDS; round++) {
        const [a, b] = await Promise.all([
          codebases.createCodebase({
            name: `a-${round}`,
            default_cwd: `/repos/${round}/a-${round}`,
          }),
          codebases.createCodebase({
            name: `b-${round}`,
            default_cwd: `/repos/${round}/b-${round}`,
          }),
        ]);
        const target = `qes-${round}`;
        const results = await Promise.allSettled([
          codebases.renameCodebase(a.id, target),
          codebases.renameCodebase(b.id, target),
        ]);
        const rejected = results.filter(r => r.status === 'rejected');
        expect(rejected).toHaveLength(1);
        expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(
          codebases.CodebaseNameTakenError
        );
        const owners = await adapter.query<{ id: string }>(
          'SELECT id FROM remote_agent_codebases WHERE name = $1',
          [target]
        );
        expect(owners.rows).toHaveLength(1);
      }

      const taken = await codebases.createCodebase({ name: 'acme api', default_cwd: '/acme-api' });
      const other = await codebases.createCodebase({ name: 'b', default_cwd: '/b' });
      await expect(codebases.renameCodebase(other.id, 'Acme API')).rejects.toBeInstanceOf(
        codebases.CodebaseNameTakenError
      );
      expect((await codebases.getCodebase(other.id))?.name).toBe('b');
      expect((await codebases.renameCodebase(taken.id, 'Acme API')).project.name).toBe('Acme API');

      // A row an older version wrote records where it resolves, in the write of its new name.
      await adapter.query('UPDATE remote_agent_codebases SET storage_key = NULL WHERE id = $1', [
        other.id,
      ]);
      const { project: renamed } = await codebases.renameCodebase(other.id, 'acme/b');
      expect(renamed.storage_key).toBe('_local/b');
      expect((await codebases.renameCodebase(other.id, 'acme/c')).project.storage_key).toBe(
        '_local/b'
      );
    } finally {
      await db?.close();
      if (created) await admin.query(`DROP DATABASE "${scratchName}"`);
      await admin.end();
    }
  },
  60_000
);
