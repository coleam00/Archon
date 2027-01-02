/**
 * Conformance for the turn that writes ending or resuming runs on one item take
 * (`takeItemTurn`), on PostgreSQL: two that overlap wait for each other and neither is a
 * deadlock victim. SQLite has one writer.
 */
import { describe, expect, test } from 'bun:test';
import { Pool } from 'pg';
import {
  OUTLASTED_BY_METADATA_KEY,
  RUN_FAILED_METADATA_KEY,
} from '@archon/workflows/schemas/item-role';
import {
  CONTINUATION_METADATA_KEY,
  CONTINUATION_MODES,
} from '@archon/workflows/schemas/run-metadata';
import {
  CONFORMANCE_CODEBASE_ID,
  CONFORMANCE_CONVERSATION_ID,
} from '@archon/workflows/store-conformance';
import { endPgPool } from '../test/end-pg-pool';
import { lockWaiters } from '../test/lock-waiters';
import type { TransactionOptions } from './adapters/types';
import type { Harness } from './item-asks.conformance';
import { refuseRestart } from './refused-restart-stops.conformance';
import type { TransactionQuery } from './resource-slots';
import { starts } from './start-limits.conformance';
import { cancelResumableRunsForConversation } from './workflow-run-transitions';

type PostgresHarness = Harness & { url: string };
type NewRun = Parameters<Harness['store']['createWorkflowRun']>[0];

const KEY = 'issue-1';
const done = { duration_ms: 1 };
const reset = (): Promise<unknown> =>
  cancelResumableRunsForConversation(CONFORMANCE_CONVERSATION_ID);

/** Start a run of `workflow` on the item, from the conversation `reset` resets. */
async function start(
  { store }: Harness,
  workflow: string,
  extra: Partial<NewRun> = {}
): Promise<string> {
  const run = await store.createWorkflowRun({
    workflow_name: workflow,
    user_message: '',
    codebase_id: CONFORMANCE_CODEBASE_ID,
    item_key: KEY,
    origin: { conversationId: CONFORMANCE_CONVERSATION_ID },
    ...extra,
  });
  await store.claimPendingWorkflowRun(run.id);
  return run.id;
}

async function fail(harness: Harness, workflow: string): Promise<string> {
  const id = await start(harness, workflow);
  await harness.store.failWorkflowRun(id, 'boom');
  return id;
}

async function pause({ db }: Harness, id: string): Promise<void> {
  await db.query("UPDATE remote_agent_workflow_runs SET status = 'paused' WHERE id = $1", [id]);
}

/**
 * Run `first` and `second` so that they overlap: run row `held` is locked until both wait, `first`
 * before `second` starts. A deadlock victim is retried and succeeds, so each transaction must
 * have run once.
 */
async function overlap(
  { db, url }: PostgresHarness,
  held: string,
  first: () => Promise<unknown>,
  second: () => Promise<unknown>
): Promise<void> {
  const gate = new Pool({ connectionString: url, max: 1 });
  const withTransaction = db.withTransaction.bind(db);
  const attempts: number[] = [];
  db.withTransaction = async <T>(
    fn: (query: TransactionQuery) => Promise<T>,
    options?: TransactionOptions
  ): Promise<T> => {
    const call = attempts.push(0) - 1;
    return withTransaction(query => {
      attempts[call] = (attempts[call] ?? 0) + 1;
      return fn(query);
    }, options);
  };
  try {
    await gate.query('BEGIN');
    await gate.query('SELECT 1 FROM remote_agent_workflow_runs WHERE id = $1 FOR UPDATE', [held]);
    const writes = [first()];
    await lockWaiters(db, 1);
    writes.push(second());
    await lockWaiters(db, 2);
    await gate.query('COMMIT');
    await Promise.all(writes);
    expect(attempts).toEqual([1, 1]);
  } finally {
    db.withTransaction = withTransaction;
    await endPgPool(gate);
  }
}

export function describePostgresItemTurnConformance(
  makeHarness: () => Promise<PostgresHarness>
): void {
  describe('writes that end or resume runs on one item and overlap do not deadlock', () => {
    const scene = (name: string, body: (harness: PostgresHarness) => Promise<void>): void =>
      test(name, async () => {
        const harness = await makeHarness();
        try {
          await body(harness);
        } finally {
          await harness.close();
        }
      });

    scene('two workflows complete after an earlier run failed', async harness => {
      const { store } = harness;
      const failed = await fail(harness, 'build');
      const older = await start(harness, 'plan');
      const newest = await start(harness, 'review');
      await overlap(
        harness,
        failed,
        () => store.completeWorkflowRun(older, done),
        () => store.completeWorkflowRun(newest, done)
      );
      expect((await store.getWorkflowRun(older))?.status).toBe('completed');
      expect((await store.getWorkflowRun(failed))?.metadata[RUN_FAILED_METADATA_KEY]).toBe(false);
      const last = await store.getWorkflowRun(newest);
      expect(last?.status).toBe('completed');
      expect(last?.metadata[OUTLASTED_BY_METADATA_KEY]).toBe(older);
    });

    scene('an older run completes while the restart of a failed run fails', async harness => {
      const { store } = harness;
      const failed = await fail(harness, 'build');
      const older = await start(harness, 'plan');
      const restart = await start(harness, 'build', {
        adopted_from_run_id: failed,
        metadata: { [CONTINUATION_METADATA_KEY]: { mode: CONTINUATION_MODES.supersede } },
      });
      await overlap(
        harness,
        failed,
        () => store.completeWorkflowRun(older, done),
        () => store.failWorkflowRun(restart, 'boom again')
      );
    });

    scene('an older run completes while its conversation is reset', async harness => {
      const failed = await fail(harness, 'build');
      const older = await start(harness, 'plan');
      await pause(harness, await start(harness, 'review'));
      await overlap(harness, failed, () => harness.store.completeWorkflowRun(older, done), reset);
    });

    // A reset locks the conversation's runs newest first; the next two start with an older one.
    scene('an older run is cancelled while its conversation is reset', async harness => {
      const older = await start(harness, 'plan');
      await pause(harness, older);
      await pause(harness, await start(harness, 'review'));
      await overlap(harness, older, () => harness.store.cancelWorkflowRun(older), reset);
    });

    // The resume goes first in the next two: without the turn it gets the held row before the
    // other write does, and the two deadlock.
    scene(
      'a failed run resumes while a later run completes, under a start limit',
      async harness => {
        const { store } = harness;
        // Before the failure: a completed step ends the item's failures.
        await starts(harness).admitted(KEY);
        const failed = await fail(harness, 'build');
        const later = await start(harness, 'review');
        await overlap(
          harness,
          failed,
          () => store.resumeWorkflowRun(failed),
          () => store.completeWorkflowRun(later, done)
        );
        expect((await store.getWorkflowRun(failed))?.status).toBe('running');
        expect((await store.getWorkflowRun(later))?.status).toBe('completed');
      }
    );

    scene(
      'a restart with a refused restart resumes while its failure is abandoned',
      async harness => {
        const { store } = harness;
        const failed = await fail(harness, 'plan');
        const restart = await start(harness, 'plan', {
          adopted_from_run_id: failed,
          metadata: { [CONTINUATION_METADATA_KEY]: { mode: CONTINUATION_MODES.supersede } },
        });
        await store.failWorkflowRun(restart, 'boom again');
        await refuseRestart(harness, restart, KEY);
        await overlap(
          harness,
          restart,
          () => store.resumeWorkflowRun(restart),
          () => store.cancelWorkflowRun(failed)
        );
        expect((await store.getWorkflowRun(restart))?.status).toBe('running');
        expect((await store.getWorkflowRun(failed))?.status).toBe('cancelled');
      }
    );

    scene('an operator ends the item while a reset abandons its failures', async harness => {
      const { store } = harness;
      // An end locks the item's failures in id order.
      const ids = [await fail(harness, 'plan'), await fail(harness, 'review')];
      const lowest = ids.sort()[0] ?? '';
      await harness.backdate(lowest, { started_at: new Date('2026-01-01T00:00:00Z') });
      const itemId = (await store.getWorkflowRun(lowest))?.item_id ?? '';
      await overlap(
        harness,
        lowest,
        () =>
          store.recordItemEnd({
            itemId,
            key: KEY,
            reason: 'Not needed.',
            via: 'cli',
            by: null,
            byProof: null,
            fromRun: null,
          }),
        reset
      );
    });
  });
}
