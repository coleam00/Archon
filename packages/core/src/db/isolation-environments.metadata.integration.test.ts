// @archon-test-isolated
/**
 * Integration test: isolation-environment `metadata` normalization against a REAL
 * bun:sqlite database.
 *
 * SQLite hands `metadata` back as a JSON string, PostgreSQL as a parsed object. A reader
 * that missed the difference once leaked a container. These tests show that the raw column
 * is a string and that `normalizeEnvironmentRow` turns it into an object for every
 * consumer. The same goes for `created_at`, which must arrive as the UTC `Date` the type
 * promises, not zone-less text.
 *
 * Runs in its own `bun test` invocation (declared by @archon-test-isolated) because it
 * replaces ./connection with an adapter of its own.
 */
import { afterAll, describe, test, expect, mock } from 'bun:test';
import {
  sameWorktreeRegistration,
  WorktreeRegistrationChangedError,
} from '@archon/isolation/types';
import { toBranchName } from '@archon/git';
import { getLogLevel, setLogLevel, setLogSink } from '@archon/paths';

// The real logger, serialized as it would be written, so a test sees exactly what reaches
// the log (an Error's message and stack included). Warnings are enabled, whatever
// LOG_LEVEL the run inherited.
const logLines: string[] = [];
const inheritedLogLevel = getLogLevel();
setLogLevel('info');
setLogSink(line => logLines.push(line));
afterAll(() => {
  setLogSink(undefined);
  setLogLevel(inheritedLogLevel);
});

const { SqliteAdapter, sqliteDialect } = await import('./adapters/sqlite');
const db = new SqliteAdapter(':memory:');

mock.module('./connection', () => ({
  pool: db,
  getDatabase: () => db,
  getDialect: () => sqliteDialect,
  getDatabaseType: () => 'sqlite',
}));

const {
  create,
  getById,
  listByCodebase,
  updateMetadata,
  findLatestByCodebaseAndWorkingPath,
  withCheckoutRemoval,
} = await import('./isolation-environments');
const { resolveRegisteredWorktree } = await import('../operations/workflow-adoption');

async function storedMetadata(id: string): Promise<unknown> {
  const raw = await db.query<{ metadata: unknown }>(
    'SELECT metadata FROM remote_agent_isolation_environments WHERE id = $1',
    [id]
  );
  return raw.rows[0]?.metadata;
}

// isolation_environments.codebase_id is NOT NULL with an enforced FK — seed a parent.
await db.query(
  `INSERT INTO remote_agent_codebases (id, name, default_cwd, kind)
   VALUES ('cb-1', 'ops-client', '/tmp/ops-client', 'folder')`,
  []
);

describe('isolation-environments metadata — real SQLite round trip', () => {
  test('SQLite stores metadata as a JSON string, but the store returns a parsed object', async () => {
    const metadata = {
      containerName: 'archon-abc',
      volume: 'archon-abc-upper',
      overlayMode: 'fuse',
    };
    const created = await create({
      codebase_id: 'cb-1',
      workflow_type: 'task',
      workflow_id: 'wf-1',
      provider: 'container',
      working_path: '/tmp/ops-client',
      branch_name: '' as never,
      metadata,
    });

    // `create` returns through the same normalize boundary → already an object.
    expect(typeof created.metadata).toBe('object');
    expect(created.metadata).toEqual(metadata);

    // Prove the RAW column is a STRING on SQLite (this is the whole reason the
    // normalization exists — a naive `SELECT *` reader would get a string here).
    const raw = await db.query<{ metadata: unknown }>(
      'SELECT metadata FROM remote_agent_isolation_environments WHERE id = $1',
      [created.id]
    );
    expect(typeof raw.rows[0]?.metadata).toBe('string');

    // The store's getById normalizes that string into a real object.
    const fetched = await getById(created.id);
    expect(typeof fetched?.metadata).toBe('object');
    expect(fetched?.metadata).toEqual(metadata);
    // The container-leak field is now readable (was `undefined` off the string).
    expect((fetched?.metadata as { containerName?: string }).containerName).toBe('archon-abc');
  });

  test('list reads normalize metadata for every row', async () => {
    await db.query(
      `INSERT INTO remote_agent_codebases (id, name, default_cwd)
       VALUES ('cb-list', 'list', '/tmp/list')`,
      []
    );
    const createListed = (name: string) =>
      create({
        codebase_id: 'cb-list',
        workflow_type: 'task',
        workflow_id: name,
        provider: 'container',
        working_path: '/tmp/list',
        branch_name: toBranchName(name),
        metadata: { containerName: name },
      });
    const first = await createListed('first');
    const second = await createListed('second');
    const corrupt = await createListed('corrupt');
    await db.query('UPDATE remote_agent_isolation_environments SET metadata = $1 WHERE id = $2', [
      '{not json',
      corrupt.id,
    ]);

    const rows = await listByCodebase('cb-list');
    expect(Object.fromEntries(rows.map(row => [row.id, row.metadata]))).toEqual({
      [first.id]: { containerName: 'first' },
      [second.id]: { containerName: 'second' },
      [corrupt.id]: {},
    });
  });

  test('a corrupt metadata string normalizes to {} rather than throwing the read', async () => {
    const created = await create({
      codebase_id: 'cb-1',
      workflow_type: 'task',
      workflow_id: 'wf-corrupt',
      provider: 'container',
      working_path: '/tmp/ops-client',
      branch_name: '' as never,
      metadata: { containerName: 'archon-corrupt' },
    });
    // Simulate a corrupt column (external tampering / a bad write).
    await db.query('UPDATE remote_agent_isolation_environments SET metadata = $1 WHERE id = $2', [
      // Bun's parse error quotes the unexpected token, so a logged SyntaxError would carry it.
      '{"key": leakmarker}',
      created.id,
    ]);
    logLines.length = 0;

    const fetched = await getById(created.id);
    expect(fetched?.metadata).toEqual({});
    const warnings = logLines.map(line => JSON.parse(line) as Record<string, unknown>);
    expect(warnings).toContainEqual(
      expect.objectContaining({ envId: created.id, msg: 'db.metadata_not_object' })
    );
    expect(logLines.join('')).not.toContain('leakmarker');
  });

  test.each(['null', '[1]', '7'])(
    'stored JSON %s that is not an object reads as {}, unrewritten, and cleanup still retires it',
    async stored => {
      const created = await create({
        codebase_id: 'cb-1',
        workflow_type: 'task',
        workflow_id: `wf-not-object-${stored}`,
        provider: 'worktree',
        working_path: `/tmp/ops-client-not-object-${stored}`,
        branch_name: '' as never,
        metadata: {},
      });
      await db.query('UPDATE remote_agent_isolation_environments SET metadata = $1 WHERE id = $2', [
        stored,
        created.id,
      ]);

      const observed = await getById(created.id);
      expect(observed?.metadata).toEqual({});
      expect(await storedMetadata(created.id)).toBe(stored);

      // A cleanup that observed this row recognises it as unchanged and retires it.
      if (!observed) throw new Error('row missing');
      const removed = mock(async (markDestroyed: () => Promise<void>) => {
        await markDestroyed();
      });
      await withCheckoutRemoval(observed, {}, removed);
      expect(removed).toHaveBeenCalledTimes(1);
      expect((await getById(created.id))?.status).toBe('destroyed');
    }
  );

  // A tokenless registration is fenced by its whole stored snapshot, so a change between
  // two values that both read as {} is still a change.
  test.each([
    ['null', '{"replaced":true}'],
    ['{}', '[1]'],
    ['[1]', '7'],
  ])(
    'a cleanup that observed metadata %s refuses the row once it holds %s',
    async (before, after) => {
      const created = await create({
        codebase_id: 'cb-1',
        workflow_type: 'task',
        workflow_id: `wf-replaced-${before}-${after}`,
        provider: 'worktree',
        working_path: `/tmp/ops-client-replaced-${before}-${after}`,
        branch_name: '' as never,
        metadata: {},
      });
      const setStored = (value: string) =>
        db.query('UPDATE remote_agent_isolation_environments SET metadata = $1 WHERE id = $2', [
          value,
          created.id,
        ]);
      await setStored(before);
      const observed = await getById(created.id);
      if (!observed) throw new Error('row missing');
      await setStored(after);

      const removed = mock(async () => {});
      await expect(withCheckoutRemoval(observed, {}, removed)).rejects.toBeInstanceOf(
        WorktreeRegistrationChangedError
      );
      expect(removed).not.toHaveBeenCalled();
    }
  );

  test('updateMetadata merge round-trips through the string column and reads back as an object', async () => {
    const created = await create({
      codebase_id: 'cb-1',
      workflow_type: 'task',
      workflow_id: 'wf-merge',
      provider: 'container',
      working_path: '/tmp/ops-client',
      branch_name: '' as never,
      metadata: { containerName: 'archon-merge' },
    });
    await updateMetadata(created.id, { volume: 'archon-merge-upper' });

    const fetched = await getById(created.id);
    expect(fetched?.metadata).toEqual({
      containerName: 'archon-merge',
      volume: 'archon-merge-upper',
    });
  });

  test.each(['null', '[1]', '[]', '7', '"hello"', 'true', null])(
    'updateMetadata into non-object stored metadata %p stores only the patch object',
    async stored => {
      const created = await create({
        codebase_id: 'cb-1',
        workflow_type: 'task',
        workflow_id: `wf-merge-non-object-${String(stored)}`,
        provider: 'container',
        working_path: `/tmp/ops-client-merge-${String(stored)}`,
        branch_name: '' as never,
        metadata: {},
      });
      await db.query('UPDATE remote_agent_isolation_environments SET metadata = $1 WHERE id = $2', [
        stored,
        created.id,
      ]);

      await updateMetadata(created.id, { a: 1 });

      expect(JSON.parse(String(await storedMetadata(created.id)))).toEqual({ a: 1 });
      expect((await getById(created.id))?.metadata).toEqual({ a: 1 });
    }
  );

  test('SQLite stores created_at as zone-less TEXT, but the store returns a UTC-hydrated Date', async () => {
    // Insert EXACTLY as SQLite writes it: created_at as zone-less UTC TEXT via
    // the shape datetime('now') produces — under America/New_York a naive Date
    // parse yields 2026-08-26T09:00 EDT (= 13:00Z), four hours after the true
    // instant; east of UTC the sign flips.
    const id = 'ts-env-1';
    await db.query(
      `INSERT INTO remote_agent_isolation_environments
         (id, codebase_id, workflow_type, workflow_id, provider, working_path, branch_name, status, created_at)
       VALUES ($1, 'cb-1', 'task', 'wf-ts-1', 'container', '/tmp/ts-hydrate', 'impl-ts-1', 'destroyed',
         '2026-08-26 09:00:00')`,
      [id]
    );
    // Prove the RAW column is unzoned TEXT (the naive reader's lie).
    const raw = await db.query<{ created_at: unknown }>(
      'SELECT created_at FROM remote_agent_isolation_environments WHERE id = $1',
      [id]
    );
    expect(raw.rows[0]?.created_at).toBe('2026-08-26 09:00:00');

    const fetched = await getById(id);
    expect(fetched?.created_at).toEqual(new Date('2026-08-26T09:00:00.000Z'));
  });

  test('the historical lookup normalizes its adopted row the same way', async () => {
    const env = await findLatestByCodebaseAndWorkingPath(
      'cb-1',
      '/tmp/ts-hydrate',
      new Date('2026-09-01T00:00:00.000Z')
    );
    expect(env?.id).toBe('ts-env-1');
    expect(env?.created_at).toEqual(new Date('2026-08-26T09:00:00.000Z'));
  });

  test('historical lookup selects the newest estate at or before the run cutoff', async () => {
    const rows = [
      ['history-old', 'wf-history-old', 'old-branch', '2026-08-25 08:00:00'],
      ['history-intended', 'wf-history-intended', 'intended-branch', '2026-08-25 09:00:00'],
      ['history-later', 'wf-history-later', 'later-branch', '2026-08-25 11:00:00'],
    ] as const;
    for (const [id, workflowId, branch, createdAt] of rows) {
      await db.query(
        `INSERT INTO remote_agent_isolation_environments
           (id, codebase_id, workflow_type, workflow_id, provider, working_path,
            branch_name, status, created_at, metadata)
         VALUES ($1, 'cb-1', 'task', $2, 'worktree', '/tmp/shared-estate',
                 $3, 'destroyed', $4, '{}')`,
        [id, workflowId, branch, createdAt]
      );
    }

    const selected = await findLatestByCodebaseAndWorkingPath(
      'cb-1',
      '/tmp/shared-estate',
      new Date('2026-08-25T10:00:00.000Z')
    );

    expect(selected?.id).toBe('history-intended');
    expect(selected?.branch_name).toBe('intended-branch');
  });
});

const legacyMetadataCases = [
  [
    'integer-like key added by metadata merge',
    '{"label":"legacy","1":"step result"}',
    '{"1":"step result","label":"legacy"}',
  ],
  ['nested object key order', '{"nested":{"b":2,"a":1}}', '{"nested":{"a":1,"b":2}}'],
  ['numeric representation', '{"value":1.0}', '{"value":1}'],
  ['array order changed', '{"value":[1,2]}', '{"value":[2,1]}'],
  ['nested value changed', '{"nested":{"value":1}}', '{"nested":{"value":2}}'],
  ['key added', '{}', '{"extra":null}'],
  ['key removed', '{"extra":null}', '{}'],
  ['JSON type changed', '{"value":true}', '{"value":1}'],
  ['empty container changed', '{"value":{}}', '{"value":[]}'],
  ['quoted key changed', '{"a.b":{"c\\\"d":1}}', '{"a.b":{"c\\\"d":2}}'],
] as const;

for (const [name, persisted, selected] of legacyMetadataCases) {
  test(`SQLite conditional adoption agrees with shared registration equality: ${name}`, async () => {
    const created = await create({
      codebase_id: 'cb-1',
      workflow_type: 'task',
      workflow_id: `conformance-${name}`,
      working_path: '/tmp/legacy',
      branch_name: toBranchName('legacy'),
    });
    await db.query('UPDATE remote_agent_isolation_environments SET metadata = $1 WHERE id = $2', [
      persisted,
      created.id,
    ]);
    const current = (await getById(created.id))!;
    const observed = { ...current, metadata: JSON.parse(selected) };
    const matches = sameWorktreeRegistration(current, observed);
    if (matches) {
      await updateMetadata(current.id, { adopted: true }, observed);
      expect((await getById(current.id))?.metadata).toEqual({ ...current.metadata, adopted: true });
    } else {
      await expect(updateMetadata(current.id, { adopted: true }, observed)).rejects.toThrow(
        'changed during adoption'
      );
      expect(await getById(current.id)).toEqual(current);
    }
  });
}

// Adoption's comparison and the store's write fences share one definition of unchanged
// metadata for a registration read through the store: the stored value as parsed JSON, SQL
// NULL as JSON null. A copy whose metadata lost the stored value proves nothing.
const storedRegistrationCases: [string | null, string | null, boolean][] = [
  ['null', 'null', true],
  ['[1]', '[1]', true],
  ['7', '7', true],
  ['{}', '{}', true],
  ['{}', '{ }', true],
  ['[1]', '[ 1.0 ]', true],
  [null, 'null', true],
  ['null', null, true],
  ['[1]', '7', false],
  ['{}', '[1]', false],
  ['null', '{}', false],
  [null, '{}', false],
];

for (const [before, after, unchanged] of storedRegistrationCases) {
  const label = `${before ?? 'SQL NULL'} -> ${after ?? 'SQL NULL'}`;
  // One row per check, so a write by one check does not change what the next one sees.
  async function observeThenStore(check: string) {
    const created = await create({
      codebase_id: 'cb-1',
      workflow_type: 'task',
      workflow_id: `stored-${label}-${check}`,
      working_path: `/tmp/stored-${label}-${check}`,
      branch_name: toBranchName('legacy'),
    });
    const setStored = (value: string | null) =>
      db.query('UPDATE remote_agent_isolation_environments SET metadata = $1 WHERE id = $2', [
        value,
        created.id,
      ]);
    await setStored(before);
    const observed = (await getById(created.id))!;
    await setStored(after);
    return { id: created.id, observed, current: (await getById(created.id))! };
  }

  test(`adoption and both write fences agree on metadata ${label}`, async () => {
    const adoption = await observeThenStore('adoption');
    expect(sameWorktreeRegistration(adoption.current, adoption.observed)).toBe(unchanged);
    // A spread copy of the row shares its metadata object, so it is the same observation.
    expect(sameWorktreeRegistration(adoption.current, { ...adoption.observed })).toBe(unchanged);
    if (!unchanged) {
      await expect(
        resolveRegisteredWorktree(
          { getById },
          { kind: 'reuse-worktree', environment: adoption.observed }
        )
      ).rejects.toThrow('changed during adoption');
    }

    const adoptionWrite = await observeThenStore('write');
    const written = updateMetadata(adoptionWrite.id, { adopted: true }, adoptionWrite.observed);
    if (unchanged) await expect(written).resolves.toBeUndefined();
    else await expect(written).rejects.toThrow('changed during adoption');

    const removal = await observeThenStore('removal');
    const removed = mock(async (markDestroyed: () => Promise<void>) => {
      await markDestroyed();
    });
    const cleanup = withCheckoutRemoval(removal.observed, {}, removed);
    if (unchanged) {
      await cleanup;
      expect((await getById(removal.id))?.status).toBe('destroyed');
    } else {
      await expect(cleanup).rejects.toBeInstanceOf(WorktreeRegistrationChangedError);
      expect(removed).not.toHaveBeenCalled();
    }
  });
}

test('an observation copied without its stored value is refused by both write fences', async () => {
  const created = await create({
    codebase_id: 'cb-1',
    workflow_type: 'task',
    workflow_id: 'stored-copied',
    working_path: '/tmp/stored-copied',
    branch_name: toBranchName('legacy'),
  });
  // Stored as {}, so a fence that fell back to the public {} would match it.
  await db.query('UPDATE remote_agent_isolation_environments SET metadata = $1 WHERE id = $2', [
    '{}',
    created.id,
  ]);
  const current = (await getById(created.id))!;
  const copied = { ...current, metadata: { ...current.metadata } };

  expect(sameWorktreeRegistration(current, copied)).toBe(false);
  await expect(updateMetadata(created.id, { adopted: true }, copied)).rejects.toThrow(
    'changed during adoption'
  );
  const removed = mock(async () => {});
  await expect(withCheckoutRemoval(copied, {}, removed)).rejects.toBeInstanceOf(
    WorktreeRegistrationChangedError
  );
  expect(removed).not.toHaveBeenCalled();
  expect((await getById(created.id))?.status).toBe('active');
});
