import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { workflowRunStatusSchema } from '@archon/workflows/schemas/workflow-run';
import type { IDatabase } from './adapters/types';
import type { IsolationEnvironmentRow } from '@archon/isolation';

export function isolationStatusReadTests(
  getDb: () => IDatabase,
  createEnv: (name: string) => Promise<IsolationEnvironmentRow>
): void {
  async function seedRun(envId: string, status: string, id = randomUUID()): Promise<string> {
    const db = getDb();
    const conversationId = randomUUID();
    await db.query(
      `INSERT INTO remote_agent_conversations (id, platform_type, platform_conversation_id)
       VALUES ($1, 'cli', $2)`,
      [conversationId, conversationId]
    );
    await db.query(
      `INSERT INTO remote_agent_workflow_runs (id, conversation_id, workflow_name, user_message, status, metadata)
       VALUES ($1, $2, 'isolation-status', 'test', $3, $4)`,
      [id, conversationId, status, JSON.stringify({ isolation_env_id: envId })]
    );
    return id;
  }

  test('isolation reads preserve absence and every supported status', async () => {
    const db = getDb();
    const { readCheckoutHolders } = await import('./isolation-env-users');
    const { getRunByIsolationEnvId } = await import('./workflow-run-reads');
    const env = await createEnv(randomUUID());
    expect((await readCheckoutHolders(env.id)).holder).toBeNull();
    expect(await getRunByIsolationEnvId(env.id)).toBeNull();
    const id = await seedRun(env.id, 'pending');
    for (const status of workflowRunStatusSchema.options) {
      await db.query('UPDATE remote_agent_workflow_runs SET status = $1 WHERE id = $2', [
        status,
        id,
      ]);
      expect((await getRunByIsolationEnvId(env.id))?.status).toBe(status);
    }
  });

  test('environment lookup returns the newest run and inventory returns all matching runs', async () => {
    const db = getDb();
    const { getRunByIsolationEnvId, getRunIdsByIsolationEnvId } = await import(
      './workflow-run-reads'
    );
    const env = await createEnv(randomUUID());
    expect(await getRunIdsByIsolationEnvId(env.id)).toEqual([]);
    const failed = await seedRun(env.id, 'failed');
    const completed = await seedRun(env.id, 'completed');
    const otherEnv = await createEnv(randomUUID());
    await seedRun(otherEnv.id, 'completed');
    for (const [id, date] of [
      [failed, '2020-01-02'],
      [completed, '2020-01-03'],
    ]) {
      await db.query('UPDATE remote_agent_workflow_runs SET started_at = $1 WHERE id = $2', [
        date,
        id,
      ]);
    }
    expect((await getRunByIsolationEnvId(env.id))?.id).toBe(completed);
    expect(await getRunIdsByIsolationEnvId(env.id)).toEqual([failed, completed].sort());
  });

  test('a run that created the checkout holds it by its creation proof alone', async () => {
    const { readCheckoutHolders } = await import('./isolation-env-users');
    const env = await createEnv(randomUUID());
    const id = await seedRun(randomUUID(), 'paused');
    expect((await readCheckoutHolders(env.id)).holder).toBeNull();
    await getDb().query('UPDATE remote_agent_workflow_runs SET metadata = $1 WHERE id = $2', [
      JSON.stringify({ owned_worktree: { envId: env.id } }),
      id,
    ]);
    expect((await readCheckoutHolders(env.id)).holder).toMatchObject({
      reason: 'live_run',
      runId: id,
    });
  });

  test('of holders started at the same time, the lower run id is reported', async () => {
    const { readCheckoutHolders } = await import('./isolation-env-users');
    const env = await createEnv(randomUUID());
    // Inserted highest id first, so insertion order does not pass for the id order.
    const ids = [randomUUID(), randomUUID(), randomUUID()].sort();
    for (const id of [...ids].reverse()) await seedRun(env.id, 'failed', id);
    await getDb().query(
      'UPDATE remote_agent_workflow_runs SET started_at = $1 WHERE id IN ($2, $3, $4)',
      ['2026-01-01 00:00:00', ...ids]
    );
    const [first, second] = ids;
    expect((await readCheckoutHolders(env.id)).holder).toMatchObject({ runId: first });
    expect((await readCheckoutHolders(env.id, { excludeRunId: first })).holder).toMatchObject({
      runId: second,
    });
    const settled = await readCheckoutHolders(env.id, { release: { kind: 'settled' } });
    expect(settled).toMatchObject({ holder: null, releasedRun: { id: first } });
  });

  /** A completed run owning `envId` whose end handed its checkout to a start, still pending. */
  async function seedHandoff(envId: string) {
    return handOff(await seedRun(envId, 'completed'));
  }

  /** What run `from`'s end records: a receipt whose binding hands on its checkout. */
  async function handOff(from: string, query: IDatabase['query'] = getDb().query.bind(getDb())) {
    const db = getDb();
    const receiptId = randomUUID();
    await query(
      `INSERT INTO remote_agent_start_receipts (id, source_instance_id, content_digest, received_at, outcome)
       VALUES ($1, 'run-ended', 'digest', $2, 'matched')`,
      [receiptId, new Date().toISOString()]
    );
    const checkoutFrom = { runId: from, branch: 'task-build', commit: 'a'.repeat(40) };
    await query(
      `INSERT INTO remote_agent_start_receipt_bindings (receipt_id, binding_id, checkout_from, preparation_status)
       VALUES ($1, 'next', $2, 'pending')`,
      [receiptId, JSON.stringify(checkoutFrom)]
    );
    const setBinding = (status: string) =>
      db.query(
        'UPDATE remote_agent_start_receipt_bindings SET preparation_status = $1 WHERE receipt_id = $2',
        [status, receiptId]
      );
    /** Prepares the start and queues its request behind capacity. */
    const queue = async (): Promise<string> => {
      await setBinding('complete');
      const requestId = randomUUID();
      await db.query(
        'INSERT INTO remote_agent_resource_slots (resource_key, capacity) VALUES ($1, 1) ON CONFLICT DO NOTHING',
        ['handoff-test']
      );
      await db.query(
        `INSERT INTO remote_agent_resource_start_requests (id, resource_key, host_id, overlap_policy, status, launch, receipt_id, binding_id)
         VALUES ($1, 'handoff-test', 'host', 'queue', 'queued', '{}', $2, 'next')`,
        [requestId, receiptId]
      );
      return requestId;
    };
    /** What admission writes: the request admitted and its pending run, with no env yet. */
    const admit = async (
      requestId: string,
      query: IDatabase['query'] = db.query.bind(db)
    ): Promise<void> => {
      const conversationId = randomUUID();
      await query(
        `INSERT INTO remote_agent_conversations (id, platform_type, platform_conversation_id)
         VALUES ($1, 'cli', $2)`,
        [conversationId, conversationId]
      );
      await query(
        `INSERT INTO remote_agent_workflow_runs (id, conversation_id, workflow_name, user_message, status, metadata)
         VALUES ($1, $2, 'next-stage', 'test', 'pending', $3)`,
        [
          requestId,
          conversationId,
          JSON.stringify({ checkout_handoff: { ...checkoutFrom, lane: 'continue' } }),
        ]
      );
      await query(
        "UPDATE remote_agent_resource_start_requests SET status = 'admitted' WHERE id = $1",
        [requestId]
      );
    };
    return { from, setBinding, queue, admit };
  }

  async function cleanupLock(env: IsolationEnvironmentRow) {
    const { getCleanupRunLock } = await import('../services/cleanup/run-lock');
    const { toRepoPath } = await import('@archon/git');
    return getCleanupRunLock(
      { id: env.id, working_path: env.working_path, branch_name: null },
      toRepoPath('/tmp/no-repo'),
      { kind: 'merged' }
    );
  }

  test('a queued start whose branch was promised to a waiting start goes back to preparation', async () => {
    const db = getDb();
    const { drainResourceStarts } = await import('./resource-starts');
    const { refusePromisedBranch } = await import('./promised-checkout');
    const { checkoutHeldBy, PromisedCheckoutError } = await import('@archon/isolation/types');
    const env = await createEnv(randomUUID());
    const branch = randomUUID();
    await db.query(
      "UPDATE remote_agent_isolation_environments SET workflow_type = 'task', workflow_id = $1 WHERE id = $2",
      [branch, env.id]
    );
    const [requestId, receiptId, resource] = [randomUUID(), randomUUID(), randomUUID()];
    const launch = {
      version: 2 as const,
      run: {
        id: requestId,
        workflow_name: 'build',
        codebase_id: env.codebase_id,
        user_message: '',
        metadata: { resource_start: { receiptId, bindingId: 'build' } },
      },
      execution: {
        cwd: '/repo',
        conversationId: 'conversation',
        isolation: { kind: 'worktree' as const, branch },
      },
    };
    await db.query(
      `INSERT INTO remote_agent_start_receipts (id, source_instance_id, content_digest, received_at, outcome)
       VALUES ($1, 'fire', 'digest', $2, 'matched')`,
      [receiptId, new Date().toISOString()]
    );
    await db.query(
      `INSERT INTO remote_agent_start_receipt_bindings (receipt_id, binding_id, preparation_status)
       VALUES ($1, 'build', 'complete')`,
      [receiptId]
    );
    await db.query(
      'INSERT INTO remote_agent_resource_slots (resource_key, capacity) VALUES ($1, 1)',
      [resource]
    );
    await db.query(
      `INSERT INTO remote_agent_resource_start_requests (id, resource_key, host_id, overlap_policy, status, launch, receipt_id, binding_id)
       VALUES ($1, $2, 'host', 'queue', 'queued', $3, $4, 'build')`,
      [requestId, resource, JSON.stringify(launch), receiptId]
    );
    const { from, queue } = await seedHandoff(env.id);
    const promised = await queue();

    const refusal = await db
      .withTransaction(query => refusePromisedBranch(query, launch))
      .catch((error: unknown) => error);
    if (!(refusal instanceof PromisedCheckoutError)) throw new Error('Expected a refusal');
    expect(checkoutHeldBy(refusal.holder)).toEqual({
      runId: from,
      waitingFor: 'capacity',
      requestId: promised,
    });
    expect(await drainResourceStarts({ resource, hostId: 'host' })).toEqual([
      { status: 'returned', requestId, launch },
    ]);
    const left = await db.query<{ preparation_status: string; status: string; runs: unknown }>(
      `SELECT b.preparation_status, q.status,
              (SELECT COUNT(*) FROM remote_agent_workflow_runs w WHERE w.id = q.id) AS runs
         FROM remote_agent_start_receipt_bindings b, remote_agent_resource_start_requests q
        WHERE b.receipt_id = $1 AND q.id = $2`,
      [receiptId, requestId]
    );
    expect(left.rows.map(row => ({ ...row, runs: Number(row.runs) }))).toEqual([
      { preparation_status: 'pending', status: 'withdrawn', runs: 0 },
    ]);
  });

  test('cleanup keeps a checkout handed to a waiting start, and only while it waits', async () => {
    const db = getDb();
    const env = await createEnv(randomUUID());
    // An environment the handing run never owned: nothing handed to it, so nothing pins it.
    const other = await createEnv(randomUUID());
    await seedRun(other.id, 'completed');
    const lock = () => cleanupLock(env);
    const { from, setBinding, queue, admit } = await seedHandoff(env.id);

    for (const status of ['pending', 'preparing', 'failed']) {
      await setBinding(status);
      expect(await lock()).toMatchObject({
        kind: 'locked',
        blocker: { reason: 'pending_handoff', waitingFor: 'preparation', fromRunId: from },
      });
    }
    expect(await cleanupLock(other)).toEqual({ kind: 'free', release: { kind: 'settled' } });
    for (const status of ['rejected', 'unmatched']) {
      await setBinding(status);
      expect(await lock()).toEqual({ kind: 'free', release: { kind: 'settled' } });
    }

    // Prepared and queued behind capacity: the request still waits for a slot.
    await setBinding('complete');
    expect(await lock()).toEqual({ kind: 'free', release: { kind: 'settled' } });
    const requestId = await queue();
    const queued = await lock();
    expect(queued).toMatchObject({
      kind: 'locked',
      blocker: { reason: 'pending_handoff', waitingFor: 'capacity', requestId },
    });
    expect(queued.kind === 'locked' && queued.blocker.display).toContain(
      `archon trigger withdraw ${requestId}`
    );
    expect(await cleanupLock(other)).toEqual({ kind: 'free', release: { kind: 'settled' } });
    const setRequest = (status: string) =>
      db.query('UPDATE remote_agent_resource_start_requests SET status = $1 WHERE id = $2', [
        status,
        requestId,
      ]);
    for (const status of ['withdrawn', 'skipped']) {
      await setRequest(status);
      expect(await lock()).toEqual({ kind: 'free', release: { kind: 'settled' } });
    }

    // Admitted: its run holds the checkout before its lane records an environment.
    await admit(requestId);
    expect(await lock()).toMatchObject({
      kind: 'locked',
      blocker: { reason: 'live_run', runId: requestId, runStatus: 'pending' },
    });
    expect(await cleanupLock(other)).toEqual({ kind: 'free', release: { kind: 'settled' } });
    await db.query("UPDATE remote_agent_workflow_runs SET status = 'completed' WHERE id = $1", [
      requestId,
    ]);
    expect(await lock()).toEqual({ kind: 'free', release: { kind: 'settled' } });
  });

  test('ownership moving to or from a waiting start during a lock read keeps the checkout', async () => {
    const db = getDb();
    const { readCheckoutHolders } = await import('./isolation-env-users');
    /** Runs `move` right after the first query `read` makes, whichever read that is. */
    async function movedAfterFirstQuery<T>(
      read: () => Promise<T>,
      move: (query: IDatabase['query']) => Promise<void>
    ): Promise<T> {
      const query = db.query.bind(db);
      let moved = false;
      db.query = (async (...args: Parameters<IDatabase['query']>) => {
        const result = await query(...args);
        if (!moved) {
          moved = true;
          await move(query);
        }
        return result;
      }) as IDatabase['query'];
      try {
        return await read();
      } finally {
        db.query = query;
      }
    }
    // Admission: a queued request becomes a pending run.
    const admitted = async <T>(read: (env: IsolationEnvironmentRow) => Promise<T>) => {
      const env = await createEnv(randomUUID());
      const { queue, admit } = await seedHandoff(env.id);
      const requestId = await queue();
      return movedAfterFirstQuery(
        () => read(env),
        query => admit(requestId, query)
      );
    };
    // Completion: a running owner completes and records the start its end hands on.
    const completed = async <T>(read: (env: IsolationEnvironmentRow) => Promise<T>) => {
      const env = await createEnv(randomUUID());
      const from = await seedRun(env.id, 'running');
      return movedAfterFirstQuery(
        () => read(env),
        async query => {
          await query("UPDATE remote_agent_workflow_runs SET status = 'completed' WHERE id = $1", [
            from,
          ]);
          await handOff(from, query);
        }
      );
    };
    for (const moved of [admitted, completed]) {
      expect(await moved(cleanupLock)).toMatchObject({ kind: 'locked' });
      expect((await moved(env => readCheckoutHolders(env.id))).holder).not.toBeNull();
    }
  });

  /**
   * A completed asking run on an item that recorded `env`'s checkout for the start its
   * asks or waits lead to (`asks_checkout`), as completion writes it.
   */
  async function seedAskingRun(env: IsolationEnvironmentRow, recorded: 'handoff' | 'refused') {
    const db = getDb();
    const id = await seedRun(randomUUID(), 'completed');
    const itemId = randomUUID();
    const itemKey = `issue-${itemId.slice(0, 8)}`;
    await db.query('INSERT INTO remote_agent_items (id, project_key, key) VALUES ($1, $2, $3)', [
      itemId,
      'acme/web',
      itemKey,
    ]);
    const asksCheckout =
      recorded === 'refused'
        ? { refused: 'the worktree is gone' }
        : {
            handoff: { runId: id, branch: 'task-ask', commit: 'a'.repeat(40) },
            worktree: env.working_path,
          };
    await db.query(
      `UPDATE remote_agent_workflow_runs SET codebase_id = $1, item_id = $2, metadata = $3, working_path = $4
       WHERE id = $5`,
      [
        env.codebase_id,
        itemId,
        JSON.stringify({ asks_checkout: asksCheckout }),
        env.working_path,
        id,
      ]
    );
    const ask = () =>
      db.query(
        `INSERT INTO remote_agent_item_asks (item_id, run_id, workflow_name, position, ask)
         VALUES ($1, $2, 'asking', 0, '{}')`,
        [itemId, id]
      );
    const wait = () =>
      db.query(
        `INSERT INTO remote_agent_item_waits (item_id, run_id, workflow_name, position, event, about, deadline_at)
         VALUES ($1, $2, 'asking', 0, 'pr.merged', 'the PR', $3)`,
        [itemId, id, new Date(Date.now() + 86_400_000).toISOString()]
      );
    const close = (table: 'remote_agent_item_asks' | 'remote_agent_item_waits') =>
      db.query(`UPDATE ${table} SET closed_as = 'withdrawn' WHERE run_id = $1`, [id]);
    return { id, itemKey, ask, wait, close };
  }

  /** An environment at a checkout path of its own, so a recorded worktree names only it. */
  async function createEnvAtOwnPath(): Promise<IsolationEnvironmentRow> {
    const env = await createEnv(randomUUID());
    const workingPath = `/tmp/held-${randomUUID()}`;
    await getDb().query(
      'UPDATE remote_agent_isolation_environments SET working_path = $1 WHERE id = $2',
      [workingPath, env.id]
    );
    return { ...env, working_path: workingPath };
  }

  test('cleanup keeps a checkout the open asks or waits of an ended run will hand over', async () => {
    const { readCheckoutHolders } = await import('./isolation-env-users');
    const holderOf = async (envId: string) => (await readCheckoutHolders(envId)).holder;
    const env = await createEnvAtOwnPath();
    const other = await createEnvAtOwnPath();
    const asking = await seedAskingRun(env, 'handoff');
    expect(await holderOf(env.id)).toBeNull();

    await asking.ask();
    expect(await holderOf(env.id)).toMatchObject({
      reason: 'pending_handoff',
      waitingFor: 'asks',
      fromRunId: asking.id,
      itemKey: asking.itemKey,
    });
    const held = await cleanupLock(env);
    expect(held).toMatchObject({ kind: 'locked', blocker: { reason: 'pending_handoff' } });
    expect(held.kind === 'locked' && held.blocker.display).toContain(
      `archon workflow runs --item ${asking.itemKey}`
    );
    // Only the recorded worktree is held, not every environment of the codebase.
    expect(await holderOf(other.id)).toBeNull();
    // Nor one another project registered at the same path.
    const codebaseId = randomUUID();
    await getDb().query(
      `INSERT INTO remote_agent_codebases (id, name, default_cwd, kind)
       VALUES ($1, $2, '/tmp/other-project', 'folder')`,
      [codebaseId, `other-${codebaseId}`]
    );
    await getDb().query(
      'UPDATE remote_agent_isolation_environments SET codebase_id = $1, working_path = $2 WHERE id = $3',
      [codebaseId, env.working_path, other.id]
    );
    expect(await holderOf(other.id)).toBeNull();

    await asking.wait();
    await asking.close('remote_agent_item_asks');
    expect(await holderOf(env.id)).toMatchObject({ waitingFor: 'waits' });

    // A start the settled set handed the checkout is what is reported from then on.
    const { from } = await handOff(asking.id);
    expect(await holderOf(env.id)).toMatchObject({
      waitingFor: 'preparation',
      fromRunId: from,
    });

    await asking.close('remote_agent_item_waits');
    await getDb().query('DELETE FROM remote_agent_start_receipt_bindings');
    expect(await holderOf(env.id)).toBeNull();
    expect(await cleanupLock(env)).toEqual({ kind: 'free', release: { kind: 'settled' } });
  });

  test('a refused asks_checkout record holds nothing', async () => {
    const { readCheckoutHolders } = await import('./isolation-env-users');
    const env = await createEnvAtOwnPath();
    const asking = await seedAskingRun(env, 'refused');
    await asking.ask();
    expect((await readCheckoutHolders(env.id)).holder).toBeNull();
  });

  test.each(['unexpected', ''])(
    'isolation reads reject %j without changing persisted state',
    async status => {
      const db = getDb();
      const { readCheckoutHolders } = await import('./isolation-env-users');
      const { getRunByIsolationEnvId, WorkflowStatusReadError } = await import(
        './workflow-run-reads'
      );
      const env = await createEnv(randomUUID());
      const id = await seedRun(env.id, status);
      const snapshot = async () =>
        Promise.all([
          db.query('SELECT * FROM remote_agent_workflow_runs ORDER BY id'),
          db.query('SELECT * FROM remote_agent_isolation_environments ORDER BY id'),
          db.query('SELECT * FROM remote_agent_workflow_events ORDER BY id'),
        ]);
      const before = await snapshot();
      for (const read of [
        () => readCheckoutHolders(env.id),
        () => readCheckoutHolders(env.id, { release: { kind: 'settled' } }),
        () => readCheckoutHolders(env.id, { release: { kind: 'stale', staleDays: 7 } }),
        () => getRunByIsolationEnvId(env.id),
      ]) {
        const result = read();
        await expect(result).rejects.toBeInstanceOf(WorkflowStatusReadError);
        await expect(result).rejects.toMatchObject({ workflowRunId: id, storedStatus: status });
        expect(await snapshot()).toEqual(before);
      }
      expect((await readCheckoutHolders(env.id, { excludeRunId: id })).holder).toBeNull();
    }
  );
}
