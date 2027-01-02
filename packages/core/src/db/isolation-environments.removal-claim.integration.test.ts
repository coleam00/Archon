// @archon-test-isolated
/**
 * Integration tests: worktree removal claims against a REAL SQLite file.
 *
 * `withCheckoutRemoval` must run `remove()` with no write transaction open, so a
 * second connection can write during git removal, while the committed claim still
 * refuses a replacement registration and only a provably dead owner's claim is released.
 * Inside the claim it reads the checkout's holders and refuses with the one it finds.
 *
 * Runs in its own `bun test` invocation: it mock.module's ./connection with a real adapter.
 */
import { describe, test, expect, mock, afterAll } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import {
  WORKTREE_REMOVAL_OWNER,
  WorktreeRemovalInProgressError,
  type IsolationEnvironmentRow,
} from '@archon/isolation';
import { retireMissingCheckout } from '@archon/isolation/types';
import { ResumeCheckoutReleasedError } from '@archon/workflows/store';

const paths = { ...(await import('@archon/paths')) };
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

const root = mkdtempSync(join(tmpdir(), 'removal-claim-'));
// Resume reads the install's run limit; a scratch home keeps it off the operator's config.
process.env.ARCHON_HOME = root;
const dbPath = join(root, 'archon.db');
const { SqliteAdapter, sqliteDialect } = await import('./adapters/sqlite');
const db = new SqliteAdapter(dbPath);

const connection = { ...(await import('./connection')) };
mock.module('./connection', () => ({
  ...connection,
  pool: db,
  getDatabase: () => db,
  getDialect: () => sqliteDialect,
  getDatabaseType: () => 'sqlite',
}));

const { create, getById, updateMetadata, withCheckoutRemoval } = await import(
  './isolation-environments'
);
const { claimPendingWorkflowRun } = await import('./workflow-run-transitions');
const { recoverCancelledFanOutRun, resumeWorkflowRun } = await import('./workflow-run-resume');

afterAll(async () => {
  await db.close();
  await removeTempTree(root);
});

await db.query(
  `INSERT INTO remote_agent_codebases (id, name, default_cwd, kind)
   VALUES ('cb-1', 'claims', '/tmp/claims', 'folder')`,
  []
);

function createEnv(workflowId: string, workingPath = `/tmp/claims/${workflowId}`) {
  return create({
    codebase_id: 'cb-1',
    workflow_type: 'task',
    workflow_id: workflowId,
    working_path: workingPath,
    branch_name: 'claims-branch' as never,
  });
}

async function seedPendingRun(workingPath: string): Promise<string> {
  return seedRun(workingPath, 'pending');
}

async function seedRun(
  workingPath: string,
  status: 'pending' | 'failed' | 'paused' | 'cancelled',
  metadata: Record<string, unknown> = {}
) {
  const id = crypto.randomUUID();
  await db.query(
    `INSERT INTO remote_agent_conversations (id, platform_type, platform_conversation_id)
     VALUES ($1, 'cli', $1)`,
    [id]
  );
  await db.query(
    `INSERT INTO remote_agent_workflow_runs
       (id, conversation_id, workflow_name, user_message, status, metadata, codebase_id, working_path)
     VALUES ($1, $1, 'claims-wf', 'test', $3, $4, 'cb-1', $2)`,
    [id, workingPath, status, JSON.stringify(metadata)]
  );
  return id;
}

async function runState(id: string) {
  const run = await db.query<{ status: string }>(
    'SELECT status FROM remote_agent_workflow_runs WHERE id = $1',
    [id]
  );
  const resumed = await db.query<{ n: number }>(
    `SELECT COUNT(*) AS n FROM remote_agent_workflow_events
      WHERE workflow_run_id = $1 AND event_type = 'workflow_resumed'`,
    [id]
  );
  return { status: run.rows[0]?.status, resumedEvents: Number(resumed.rows[0]?.n) };
}

async function setClaim(env: IsolationEnvironmentRow, owner: Record<string, unknown>) {
  await db.query(
    `UPDATE remote_agent_isolation_environments SET metadata = json_set(metadata, '$.${WORKTREE_REMOVAL_OWNER}', json($1)) WHERE id = $2`,
    [JSON.stringify(owner), env.id]
  );
}

describe('worktree removal claims on SQLite', () => {
  test('removal holds no write lock, and the claim is gone after retirement', async () => {
    const env = await createEnv('no-lock');
    await withCheckoutRemoval(env, {}, async markDestroyed => {
      const other = new Database(dbPath);
      try {
        other.run('PRAGMA busy_timeout = 0');
        other.run('BEGIN IMMEDIATE');
        other.run('UPDATE remote_agent_isolation_environments SET status = status WHERE id = ?', [
          env.id,
        ]);
        other.run('COMMIT');
      } finally {
        other.close();
      }
      await markDestroyed();
    });
    const retired = await getById(env.id);
    expect(retired?.status).toBe('destroyed');
    expect(retired?.metadata).toEqual(env.metadata);
  });

  test('a same-workflow registration during removal is refused, not published', async () => {
    const env = await createEnv('replacement');
    await withCheckoutRemoval(env, {}, async markDestroyed => {
      await expect(createEnv('replacement', '/tmp/claims/elsewhere')).rejects.toBeInstanceOf(
        WorktreeRemovalInProgressError
      );
      await markDestroyed();
    });
    expect((await getById(env.id))?.status).toBe('destroyed');
    const fresh = await createEnv('replacement', '/tmp/claims/elsewhere');
    expect(fresh.status).toBe('active');
    expect(fresh.id).not.toBe(env.id);
  });

  // Forced, so the pending run's hold does not refuse the claim: the claim's own fence is
  // what is tested here.
  test('adoption, another claim and run activation refuse while the claim is held', async () => {
    const env = await createEnv('fenced');
    const runId = await seedPendingRun(env.working_path);
    await expect(
      withCheckoutRemoval(env, { force: true }, async () => {
        await expect(
          withCheckoutRemoval(env, { force: true }, markDestroyed => markDestroyed())
        ).rejects.toBeInstanceOf(WorktreeRemovalInProgressError);
        await expect(updateMetadata(env.id, { adopted: true }, env)).rejects.toBeInstanceOf(
          WorktreeRemovalInProgressError
        );
        await expect(claimPendingWorkflowRun(runId)).rejects.toMatchObject({
          reason: 'checkout_released',
        });
        throw new Error('removal failed');
      })
    ).rejects.toThrow('removal failed');
    expect((await getById(env.id))?.metadata).toEqual(env.metadata);
    expect((await claimPendingWorkflowRun(runId))?.status).toBe('running');
  });

  test('run activation refuses while a checkout shared with another registration is removed', async () => {
    const env = await createEnv('shared-removed', '/tmp/claims/shared');
    await createEnv('shared-sibling', '/tmp/claims/shared');
    const runId = await seedPendingRun(env.working_path);
    await withCheckoutRemoval(env, { force: true }, async markDestroyed => {
      await expect(claimPendingWorkflowRun(runId)).rejects.toMatchObject({
        reason: 'checkout_released',
      });
      await markDestroyed();
    });
    expect((await claimPendingWorkflowRun(runId))?.status).toBe('running');
  });

  test('retiring a missing checkout another route already retired is done, not a conflict', async () => {
    const env = await createEnv('retired-twice');
    const store = { withCheckoutRemoval, getById };
    expect((await retireMissingCheckout(store, env)).kind).toBe('claimed');
    expect((await retireMissingCheckout(store, env)).kind).toBe('claimed');
    expect((await getById(env.id))?.status).toBe('destroyed');
  });

  test('a failed removal releases the claim and leaves the registration active', async () => {
    const env = await createEnv('failed');
    await expect(
      withCheckoutRemoval(env, {}, async markDestroyed => {
        await markDestroyed();
        throw new Error('filesystem removal incomplete');
      })
    ).rejects.toThrow('filesystem removal incomplete');
    const kept = await getById(env.id);
    expect(kept?.status).toBe('active');
    expect(kept?.metadata).toEqual(env.metadata);
    await withCheckoutRemoval(kept!, {}, markDestroyed => markDestroyed());
    expect((await getById(env.id))?.status).toBe('destroyed');
  });

  test('a dead owner claim is released, while another host claim refuses untouched', async () => {
    const stale = await createEnv('stale-claim');
    await setClaim(stale, { host: hostname(), pid: process.pid, instance: 'previous-incarnation' });
    await withCheckoutRemoval(stale, {}, markDestroyed => markDestroyed());
    const retired = await getById(stale.id);
    expect(retired?.status).toBe('destroyed');
    expect(retired?.metadata[WORKTREE_REMOVAL_OWNER]).toBeUndefined();

    const held = await createEnv('foreign-claim');
    await setClaim(held, { host: 'other-host', pid: 1, instance: 'x' });
    const claimed = await getById(held.id);
    const remove = mock(async () => undefined);
    await expect(withCheckoutRemoval(held, {}, remove)).rejects.toBeInstanceOf(
      WorktreeRemovalInProgressError
    );
    expect(remove).not.toHaveBeenCalled();
    expect(await getById(held.id)).toEqual(claimed);
  });

  test('a failed run resumed while the removal claim is held is refused and stays failed', async () => {
    const env = await createEnv('resume-refused');
    const runId = await seedRun(env.working_path, 'failed');
    await expect(
      withCheckoutRemoval(env, { force: true }, async () => {
        await expect(resumeWorkflowRun(runId)).rejects.toBeInstanceOf(ResumeCheckoutReleasedError);
        expect(await runState(runId)).toEqual({ status: 'failed', resumedEvents: 0 });
        throw new Error('removal failed');
      })
    ).rejects.toThrow('removal failed');
    // The claim was released with the checkout kept, so the resume now proceeds.
    expect((await resumeWorkflowRun(runId)).status).toBe('running');
  });

  test.each([
    ['ordinary', {}],
    ['sweep of settled runs', { release: { kind: 'settled' } }],
  ] as const)(
    'a removal that read the record before a resume keeps the checkout: %s',
    async (name, lease) => {
      const observed = await createEnv(`resume-first-${name}`);
      const runId = await seedRun(observed.working_path, 'failed');
      await resumeWorkflowRun(runId);
      const remove = mock(async () => undefined);
      expect(await withCheckoutRemoval(observed, lease, remove)).toEqual({
        kind: 'held',
        holder: expect.objectContaining({ runId, runStatus: 'running' }),
      });
      expect(remove).not.toHaveBeenCalled();
      expect((await getById(observed.id))?.status).toBe('active');
    }
  );

  // Force overrides every holder; the resume neither changes the record nor stops it.
  test('a forced removal that read the record before a resume still removes the checkout', async () => {
    const observed = await createEnv('resume-first-forced');
    await resumeWorkflowRun(await seedRun(observed.working_path, 'failed'));
    expect(
      await withCheckoutRemoval(observed, { force: true }, markDestroyed => markDestroyed())
    ).toEqual({ kind: 'claimed', result: undefined });
    expect((await getById(observed.id))?.status).toBe('destroyed');
  });

  test('a failed run whose checkout was removed is refused on resume', async () => {
    const env = await createEnv('resume-after-removal');
    const runId = await seedRun(env.working_path, 'failed');
    await withCheckoutRemoval(env, { force: true }, markDestroyed => markDestroyed());
    await expect(resumeWorkflowRun(runId)).rejects.toBeInstanceOf(ResumeCheckoutReleasedError);
    expect(await runState(runId)).toEqual({ status: 'failed', resumedEvents: 0 });
    // On a pull request's head the refusal names what starts its work again, not a restart.
    const onHead = await seedRun(env.working_path, 'failed', { pr_head: { pr: { number: 7 } } });
    const refusal: unknown = await resumeWorkflowRun(onHead).catch((error: unknown) => error);
    expect(refusal).toMatchObject({
      name: 'ResumeCheckoutReleasedError',
      restartCommand: undefined,
      message: expect.stringContaining('start its work again with a new event its binding matches'),
    });
    expect(String(refusal)).not.toContain('workflow restart');
  });

  test('a paused run resumed while the removal claim is held is refused and stays paused', async () => {
    const env = await createEnv('resume-paused');
    const runId = await seedRun(env.working_path, 'paused');
    await expect(
      withCheckoutRemoval(env, { force: true }, async () => {
        await expect(resumeWorkflowRun(runId)).rejects.toBeInstanceOf(ResumeCheckoutReleasedError);
        expect(await runState(runId)).toEqual({ status: 'paused', resumedEvents: 0 });
        throw new Error('removal failed');
      })
    ).rejects.toThrow('removal failed');
    expect((await resumeWorkflowRun(runId)).status).toBe('running');
  });

  test('a cancelled fan-out child is not recovered while the removal claim is held', async () => {
    const env = await createEnv('fan-out-recovery');
    const runId = await seedRun(env.working_path, 'cancelled', {
      cancelled_reason: 'fan_out_sibling',
    });
    await expect(
      withCheckoutRemoval(env, { force: true }, async () => {
        await expect(recoverCancelledFanOutRun(runId)).rejects.toBeInstanceOf(
          ResumeCheckoutReleasedError
        );
        expect((await runState(runId)).status).toBe('cancelled');
        throw new Error('removal failed');
      })
    ).rejects.toThrow('removal failed');
    expect((await recoverCancelledFanOutRun(runId)).status).toBe('running');
  });
});

describe('the checkout lease refuses removal while something holds the checkout', () => {
  async function claimLeft(id: string) {
    return (await getById(id))?.metadata[WORKTREE_REMOVAL_OWNER];
  }

  test('a run on the checkout is named, and the claim is released untouched', async () => {
    const env = await createEnv('held-by-run');
    const runId = await seedRun(env.working_path, 'paused');
    const remove = mock(async () => undefined);
    expect(await withCheckoutRemoval(env, {}, remove)).toEqual({
      kind: 'held',
      holder: {
        reason: 'live_run',
        display: `run ${runId.slice(0, 8)} is paused`,
        runId,
        runStatus: 'paused',
      },
    });
    expect(remove).not.toHaveBeenCalled();
    expect(await getById(env.id)).toEqual({ ...env, created_at: expect.any(Date) });
    expect(await claimLeft(env.id)).toBeUndefined();
  });

  test('open asks that will hand the checkout on hold it', async () => {
    const env = await createEnv('held-by-asks');
    const asking = await seedRun('/tmp/claims/elsewhere', 'paused');
    await db.query("UPDATE remote_agent_workflow_runs SET status = 'completed' WHERE id = $1", [
      asking,
    ]);
    const itemId = crypto.randomUUID();
    await db.query(
      "INSERT INTO remote_agent_items (id, project_key, key) VALUES ($1, 'claims', 'issue-1')",
      [itemId]
    );
    await db.query(
      'UPDATE remote_agent_workflow_runs SET item_id = $1, metadata = $2 WHERE id = $3',
      [itemId, JSON.stringify({ asks_checkout: { worktree: env.working_path } }), asking]
    );
    await db.query(
      `INSERT INTO remote_agent_item_asks (item_id, run_id, workflow_name, position, ask)
       VALUES ($1, $2, 'asking', 0, '{}')`,
      [itemId, asking]
    );
    const removal = await withCheckoutRemoval(env, {}, markDestroyed => markDestroyed());
    expect(removal).toMatchObject({
      kind: 'held',
      holder: { reason: 'pending_handoff', waitingFor: 'asks', fromRunId: asking },
    });
    expect((await getById(env.id))?.status).toBe('active');
  });

  test("a failed run holds unless the caller's release lets it go", async () => {
    const env = await createEnv('held-by-failed');
    const runId = await seedRun(env.working_path, 'failed');
    expect(await withCheckoutRemoval(env, {}, markDestroyed => markDestroyed())).toMatchObject({
      kind: 'held',
      holder: { runId, runStatus: 'failed' },
    });
    expect(
      await withCheckoutRemoval(env, { release: { kind: 'settled' } }, markDestroyed =>
        markDestroyed()
      )
    ).toEqual({ kind: 'claimed', result: undefined });
    expect((await getById(env.id))?.status).toBe('destroyed');
  });

  test('force skips the holder read and nothing else', async () => {
    const env = await createEnv('forced');
    await seedRun(env.working_path, 'paused');
    expect(
      await withCheckoutRemoval(env, { force: true }, markDestroyed => markDestroyed())
    ).toEqual({ kind: 'claimed', result: undefined });
    expect((await getById(env.id))?.status).toBe('destroyed');
  });
});
