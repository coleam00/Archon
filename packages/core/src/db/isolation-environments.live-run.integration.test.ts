// @archon-test-isolated
/**
 * Integration test: holdingRun against a REAL bun:sqlite database.
 *
 * The mock-based isolation-environments.test.ts asserts the SQL string, not its
 * behavior. This file proves the actual query semantics that decide whether
 * `isolation cleanup` may remove an environment (#2868): a non-terminal run pins
 * an env through either attachment route, while historical conversation rows and
 * terminal runs never do.
 *
 * Runs in its own `bun test` invocation (declared by @archon-test-isolated) — it mock.module's
 * ./connection with a real adapter, conflicting with isolation-environments.test.ts's
 * fake.
 */
import type { FailedRunRelease } from '@archon/isolation';
import { describe, test, expect, mock } from 'bun:test';
import { mkdir, mkdtemp, realpath, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import { resolveCheckoutPath } from '@archon/workflows/checkout-path';
import { isolationStatusReadTests } from './isolation-status-read-harness';

const paths = await import('@archon/paths');
mock.module('@archon/paths', () => ({
  ...paths,
  createLogger: () => ({
    info() {},
    warn() {},
    error() {},
    debug() {},
    trace() {},
    fatal() {},
  }),
}));

const { SqliteAdapter, sqliteDialect } = await import('./adapters/sqlite');
const db = new SqliteAdapter(':memory:');

mock.module('./connection', () => ({
  pool: db,
  getDatabase: () => db,
  getDialect: () => sqliteDialect,
  getDatabaseType: () => 'sqlite',
}));

const { create } = await import('./isolation-environments');
const { listCheckoutPaths, readCheckoutHolders } = await import('./isolation-env-users');

/** The run the lease reads as holding `envId`'s checkout. */
async function holdingRun(
  envId: string,
  release?: FailedRunRelease,
  excludeRunId?: string
): Promise<{ id: string; status: string } | null> {
  const { holder } = await readCheckoutHolders(envId, { release, excludeRunId });
  return holder?.reason === 'live_run' ? { id: holder.runId, status: holder.runStatus } : null;
}

// isolation_environments.codebase_id is NOT NULL with an enforced FK — seed a parent.
await db.query(
  `INSERT INTO remote_agent_codebases (id, name, default_cwd, kind)
   VALUES ('cb-1', 'ops-client', '/tmp/ops-client', 'folder')`,
  []
);

async function seedConversation(id: string, envId: string | null): Promise<void> {
  await db.query(
    `INSERT INTO remote_agent_conversations (id, platform_type, platform_conversation_id, isolation_env_id)
     VALUES ($1, 'cli', $1, $2)`,
    [id, envId]
  );
}

async function seedRun(
  id: string,
  conversationId: string,
  status: string,
  metadata: Record<string, unknown> = {}
): Promise<void> {
  await db.query(
    `INSERT INTO remote_agent_workflow_runs (id, conversation_id, workflow_name, user_message, status, metadata)
     VALUES ($1, $2, 'test-wf', 'test', $3, $4)`,
    [id, conversationId, status, JSON.stringify(metadata)]
  );
}

/** Same as seedRun with an explicit started_at, to order two runs on one env. */
async function seedRunAt(
  id: string,
  conversationId: string,
  status: string,
  startedAt: string
): Promise<void> {
  await db.query(
    `INSERT INTO remote_agent_workflow_runs (id, conversation_id, workflow_name, user_message, status, metadata, started_at)
     VALUES ($1, $2, 'test-wf', 'test', $3, '{}', $4)`,
    [id, conversationId, status, startedAt]
  );
}

/** Stamp a failed run's failure time the way failWorkflowRun's datetime('now') does. */
async function failedDaysAgo(id: string, days: number): Promise<void> {
  await db.query(
    `UPDATE remote_agent_workflow_runs SET completed_at = datetime('now', '-' || $1 || ' days') WHERE id = $2`,
    [days, id]
  );
}

describe('the run that holds a checkout — real SQLite behavior', () => {
  test('an env whose conversation holds only terminal runs is NOT pinned (#2868)', async () => {
    const env = await create({
      codebase_id: 'cb-1',
      workflow_type: 'task',
      workflow_id: 'task-historical',
      working_path: '/tmp/ops-client',
      branch_name: '' as never,
    });
    await seedConversation('conv-historical', env.id);
    await seedRun('run-done', 'conv-historical', 'completed');

    await expect(holdingRun(env.id)).resolves.toBeNull();
  });

  test('a running run attached through its conversation pins the env', async () => {
    const env = await create({
      codebase_id: 'cb-1',
      workflow_type: 'task',
      workflow_id: 'task-live-conv',
      working_path: '/tmp/ops-client',
      branch_name: '' as never,
    });
    await seedConversation('conv-live', env.id);
    await seedRun('run-old', 'conv-live', 'completed');
    await seedRun('run-active', 'conv-live', 'running');

    await expect(holdingRun(env.id)).resolves.toEqual({
      id: 'run-active',
      status: 'running',
    });
  });

  test('a paused run attached through run metadata (sub-run / container stamp) pins the env', async () => {
    const env = await create({
      codebase_id: 'cb-1',
      workflow_type: 'task',
      workflow_id: 'task-live-meta',
      working_path: '/tmp/ops-client',
      branch_name: '' as never,
    });
    await seedConversation('conv-detached', null);
    await seedRun('run-paused', 'conv-detached', 'paused', { isolation_env_id: env.id });

    await expect(holdingRun(env.id)).resolves.toEqual({
      id: 'run-paused',
      status: 'paused',
    });
  });

  test('a conversation with no runs never pins the env', async () => {
    const env = await create({
      codebase_id: 'cb-1',
      workflow_type: 'task',
      workflow_id: 'task-no-runs',
      working_path: '/tmp/ops-client',
      branch_name: '' as never,
    });
    await seedConversation('conv-empty', env.id);

    await expect(holdingRun(env.id)).resolves.toBeNull();
  });

  // 'failed' is terminal but resumable: without a release it keeps its pin while
  // completed and cancelled runs let go.
  test('a failed run still pins the env — it remains resumable', async () => {
    const env = await create({
      codebase_id: 'cb-1',
      workflow_type: 'task',
      workflow_id: 'task-failed',
      working_path: '/tmp/ops-client',
      branch_name: '' as never,
    });
    await seedConversation('conv-failed', env.id);
    await seedRun('run-failed', 'conv-failed', 'failed');

    await expect(holdingRun(env.id)).resolves.toEqual({
      id: 'run-failed',
      status: 'failed',
    });
  });

  test('a failed run stops pinning once a sweep settles its outcome', async () => {
    const env = await create({
      codebase_id: 'cb-1',
      workflow_type: 'task',
      workflow_id: 'task-failed-settled',
      working_path: '/tmp/ops-client',
      branch_name: '' as never,
    });
    await seedConversation('conv-failed-settled', env.id);
    await seedRun('run-failed-settled', 'conv-failed-settled', 'failed');

    await expect(holdingRun(env.id, { kind: 'settled' })).resolves.toBeNull();
  });

  test('a failed run stops pinning only once it has been inactive past the stale window', async () => {
    const env = await create({
      codebase_id: 'cb-1',
      workflow_type: 'task',
      workflow_id: 'task-failed-stale',
      working_path: '/tmp/ops-client',
      branch_name: '' as never,
    });
    await seedConversation('conv-failed-stale', env.id);
    await seedRun('run-failed-stale', 'conv-failed-stale', 'failed');
    const stale = { kind: 'stale', staleDays: 7 } as const;

    await failedDaysAgo('run-failed-stale', 1);
    await expect(holdingRun(env.id, stale)).resolves.toEqual({
      id: 'run-failed-stale',
      status: 'failed',
    });

    await failedDaysAgo('run-failed-stale', 10);
    await expect(holdingRun(env.id, stale)).resolves.toBeNull();
  });

  // The cutoff is datetime() text ('YYYY-MM-DD HH:MM:SS'). Compared as raw text, an
  // ISO time on the cutoff's own date always sorts after it ('T' > ' '), so a run
  // that went stale earlier that day would keep its pin.
  test('a failed run with an ISO completed_at is released by its time, not its format', async () => {
    const env = await create({
      codebase_id: 'cb-1',
      workflow_type: 'task',
      workflow_id: 'task-failed-iso',
      working_path: '/tmp/ops-client',
      branch_name: '' as never,
    });
    await seedConversation('conv-failed-iso', env.id);
    await seedRun('run-failed-iso', 'conv-failed-iso', 'failed');
    await db.query(
      `UPDATE remote_agent_workflow_runs
       SET completed_at = strftime('%Y-%m-%dT00:00:00.000Z', 'now', '-7 days') WHERE id = $1`,
      ['run-failed-iso']
    );

    await expect(holdingRun(env.id, { kind: 'stale', staleDays: 7 })).resolves.toBeNull();
  });

  test('a paused run pins the env through every release, whatever its age', async () => {
    const env = await create({
      codebase_id: 'cb-1',
      workflow_type: 'task',
      workflow_id: 'task-old-paused',
      working_path: '/tmp/ops-client',
      branch_name: '' as never,
    });
    await seedConversation('conv-old-paused', env.id);
    await seedRunAt('run-old-paused', 'conv-old-paused', 'paused', '2020-01-01 00:00:00');
    await seedRunAt('run-newer-failed', 'conv-old-paused', 'failed', '2020-01-02 00:00:00');
    await failedDaysAgo('run-newer-failed', 30);
    const paused = { id: 'run-old-paused', status: 'paused' } as const;

    await expect(holdingRun(env.id, { kind: 'settled' })).resolves.toEqual(paused);
    await expect(holdingRun(env.id, { kind: 'stale', staleDays: 7 })).resolves.toEqual(paused);
  });

  test.each(['completed', 'cancelled'])(
    'a %s run does not pin the env — it can never claim it back',
    async status => {
      const env = await create({
        codebase_id: 'cb-1',
        workflow_type: 'task',
        workflow_id: `task-${status}`,
        working_path: '/tmp/ops-client',
        branch_name: '' as never,
      });
      await seedConversation(`conv-${status}`, env.id);
      await seedRun(`run-${status}`, `conv-${status}`, status);

      await expect(holdingRun(env.id)).resolves.toBeNull();
    }
  );

  // The container reaper used to take the newest run row and only then check its
  // status, so a newer terminal run hid an older claimable one. Filtering status
  // inside the query is what makes that impossible.
  test('a newer terminal run does not shadow an older claimable one', async () => {
    const env = await create({
      codebase_id: 'cb-1',
      workflow_type: 'task',
      workflow_id: 'task-shadowed',
      working_path: '/tmp/ops-client',
      branch_name: '' as never,
    });
    await seedConversation('conv-shadowed', env.id);
    await seedRunAt('run-still-paused', 'conv-shadowed', 'paused', '2026-08-01T00:00:00.000Z');
    await seedRunAt('run-newer-done', 'conv-shadowed', 'completed', '2026-08-02T00:00:00.000Z');

    await expect(holdingRun(env.id)).resolves.toEqual({
      id: 'run-still-paused',
      status: 'paused',
    });
  });

  test('excludeRunId leaves out the deciding run but not another claimant', async () => {
    const env = await create({
      codebase_id: 'cb-1',
      workflow_type: 'task',
      workflow_id: 'task-exclude',
      working_path: '/tmp/ops-client',
      branch_name: '' as never,
    });
    await seedConversation('conv-exclude', env.id);
    await seedRunAt('run-deciding', 'conv-exclude', 'running', '2026-08-02T00:00:00.000Z');
    const deciding = { id: 'run-deciding', status: 'running' } as const;

    await expect(holdingRun(env.id)).resolves.toEqual(deciding);
    await expect(holdingRun(env.id, undefined, 'run-deciding')).resolves.toBeNull();

    await seedRunAt('run-other', 'conv-exclude', 'failed', '2026-08-01T00:00:00.000Z');
    const other = { id: 'run-other', status: 'failed' } as const;
    await expect(holdingRun(env.id, undefined, 'run-deciding')).resolves.toEqual(other);
    // The exclusion's placeholder follows the release filter's parameters.
    await expect(
      holdingRun(env.id, { kind: 'stale', staleDays: 7 }, 'run-deciding')
    ).resolves.toEqual(other);
    await expect(holdingRun(env.id, { kind: 'settled' }, 'run-deciding')).resolves.toBeNull();
  });
});

test.each(['pending', 'running', 'paused', 'failed'])(
  'same-path %s run pins environment without a conversation link',
  async status => {
    const env = await create({
      codebase_id: 'cb-1',
      workflow_type: 'task',
      workflow_id: `path-${status}`,
      working_path: `/tmp/path-${status}`,
      branch_name: '' as never,
    });
    const conversation = `path-conv-${status}`;
    const run = `path-run-${status}`;
    await seedConversation(conversation, null);
    await seedRun(run, conversation, status);
    await db.query(
      'UPDATE remote_agent_workflow_runs SET codebase_id = $1, working_path = $2 WHERE id = $3',
      ['cb-1', env.working_path, run]
    );
    await expect(holdingRun(env.id)).resolves.toEqual({ id: run, status });
  }
);

// SQLite stores metadata as unvalidated TEXT, so such a row can exist there only.
test('a run with malformed metadata holds by conversation or path, and breaks no other read', async () => {
  const envAt = (name: string) =>
    create({
      codebase_id: 'cb-1',
      workflow_type: 'task',
      workflow_id: name,
      working_path: `/tmp/${name}`,
      branch_name: '' as never,
    });
  const byConversation = await envAt('malformed-conversation');
  const byPath = await envAt('malformed-path');
  const unrelated = await envAt('malformed-unrelated');
  await seedConversation('malformed-linked', byConversation.id);
  await seedConversation('malformed-unlinked', null);
  await seedRun('malformed-a', 'malformed-linked', 'running');
  await seedRun('malformed-b', 'malformed-unlinked', 'running');
  await db.query(
    "UPDATE remote_agent_workflow_runs SET codebase_id = 'cb-1', working_path = $1 WHERE id = 'malformed-b'",
    [byPath.working_path]
  );
  await db.query(
    "UPDATE remote_agent_workflow_runs SET metadata = '{bad' WHERE id IN ('malformed-a', 'malformed-b')"
  );

  try {
    expect(await holdingRun(byConversation.id)).toMatchObject({ id: 'malformed-a' });
    expect(await holdingRun(byPath.id)).toMatchObject({ id: 'malformed-b' });
    expect(await holdingRun(unrelated.id)).toBeNull();
  } finally {
    await db.query(
      "DELETE FROM remote_agent_workflow_runs WHERE id IN ('malformed-a', 'malformed-b')"
    );
  }
});

// The lease joins a run to its worktree record by the path text, so a run started by the real
// path of a worktree recorded through a link must record the link spelling to be seen.
test('a run started by the real path of a link-spelled worktree record is held by it', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'archon-lease-link-')));
  try {
    const [real, link] = [join(root, 'real'), join(root, 'link')];
    await mkdir(real);
    // 'junction' is the Windows link type that needs no elevation; POSIX ignores it.
    await symlink(real, link, 'junction');
    const env = await create({
      codebase_id: 'cb-1',
      workflow_type: 'task',
      workflow_id: 'task-link-spelled',
      working_path: link,
      branch_name: '' as never,
    });
    const store = { listCheckoutPaths };
    const at = await resolveCheckoutPath(store, real);
    expect(at).toEqual({ path: link, spellings: [link, real] });
    await seedConversation('conv-link-spelled', null);
    await seedRun('run-link-spelled', 'conv-link-spelled', 'running');
    await db.query(
      "UPDATE remote_agent_workflow_runs SET codebase_id = 'cb-1', working_path = $1 WHERE id = 'run-link-spelled'",
      [at.path]
    );
    expect(await holdingRun(env.id)).toEqual({ id: 'run-link-spelled', status: 'running' });
  } finally {
    await db.query("DELETE FROM remote_agent_workflow_runs WHERE id = 'run-link-spelled'");
    await removeTempTree(root);
  }
});

isolationStatusReadTests(
  () => db,
  workflow_id =>
    create({
      codebase_id: 'cb-1',
      workflow_type: 'task',
      workflow_id,
      working_path: '/tmp/status-read',
      branch_name: '' as never,
    })
);
