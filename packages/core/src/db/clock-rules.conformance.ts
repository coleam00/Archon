/**
 * Conformance for clock rules on the SQL stores, run by the SQLite and PostgreSQL integration
 * tests: one start per time whoever records it, only the last missed time, and the attention item
 * of a time that did not start.
 */
import { expect, setSystemTime, test } from 'bun:test';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import { type AttentionQueueItem, listAttentionQueue } from '@archon/workflows/attention-queue';
import { isAttentionDegraded } from '@archon/workflows/schemas/attention-degraded';
import { runFailedItems } from '@archon/workflows/queue-items-without-run';
import { RESOURCE_START_METADATA_KEY } from '@archon/workflows/schemas/resource-start';
import { CONFORMANCE_CODEBASE_ID } from '@archon/workflows/store-conformance';
import { attentionQueueSource } from '../operations/attention-queue';
import { observeHostAttention } from '../services/attention-observer';
import { startOwedClockTimes } from '../workflows/clock-pass';
import {
  DAILY_AT_EIGHT,
  minutesPastEight,
  placeClockFile,
} from '../workflows/clock-rules.test-fixture';
import { createWorkflowHostStore } from '../workflows/sql-host';
import { getTriggersPath, readWatchedBindings } from '../workflows/trigger-files';
import type { Harness } from './item-asks.conformance';

const everyHost = () => true;

export function describeSqlClockRuleConformance(makeHarness: () => Promise<Harness>): void {
  /** `body` over a store and a home of its own, with a user a rule can run as. */
  const withHome = async (
    body: (at: {
      harness: Harness;
      home: string;
      runAsUserId: string;
      pass: (now: Date) => ReturnType<typeof startOwedClockTimes>;
    }) => Promise<void>
  ) => {
    const harness = await makeHarness();
    const saved = process.env.ARCHON_HOME;
    const home = await mkdtemp(join(tmpdir(), 'archon-clock-conformance-'));
    process.env.ARCHON_HOME = home;
    try {
      const records = createWorkflowHostStore();
      const user = await records.users.findOrCreateUserByPlatformIdentity('cli', 'operator');
      if (!user) throw new Error('Expected a user');
      const host = { deps: { store: harness.store }, records } as Parameters<
        typeof startOwedClockTimes
      >[0];
      const pass = async (now: Date) =>
        startOwedClockTimes(
          host,
          everyHost,
          (await readWatchedBindings(getTriggersPath())).clock,
          now
        );
      await body({ harness, home, runAsUserId: user.id, pass });
    } finally {
      if (saved === undefined) delete process.env.ARCHON_HOME;
      else process.env.ARCHON_HOME = saved;
      await harness.close();
      await removeTempTree(home);
    }
  };

  test('of two missed clock times the later starts once, and tells the run and the receipt which it is', () =>
    withHome(async ({ harness: { store }, home, runAsUserId, pass }) => {
      await placeClockFile(home, { runAsUserId });
      // Nothing ran from the day the rule was added until 10:00 three days later.
      const now = minutesPastEight(3, 120);
      const passes = await Promise.all([pass(now), pass(now)]);
      const started = passes.flatMap(entry => entry.started);
      expect(passes.flatMap(({ failures }) => failures)).toEqual([]);
      expect(started).toHaveLength(1);
      const due = minutesPastEight(3, 0);
      expect(Date.parse(started[0]?.scheduledFor ?? '')).toBe(due.getTime());
      const receipt = await store.getStartReceipt(started[0]?.receiptId ?? '');
      expect(receipt).toMatchObject({
        deliveryId: `clock:${started[0]?.scheduledFor.slice(0, 16)}[Europe/Stockholm]`,
        bindings: [{ intent: { eventInputs: { scheduled_for: started[0]?.scheduledFor } } }],
      });
      expect(Date.parse(receipt?.occurredAt ?? '')).toBe(due.getTime());
      expect(started[0]?.startId).toBeString();
      expect(started[0]?.startId).toBe(receipt?.bindings[0]?.startId ?? '');

      // Another host's file of the rule names another input: the same time all the same.
      await placeClockFile(home, { runAsUserId, clock: { ...DAILY_AT_EIGHT, input: 'other' } });
      expect(await pass(now)).toEqual({ started: [], failures: [] });
      expect(await store.listStartReceipts(10)).toHaveLength(1);
    }));

  test('the failures of one clock rule are one attention entry, which its next completed run closes', () =>
    withHome(async ({ harness: { store }, home, runAsUserId, pass }) => {
      await placeClockFile(home, { runAsUserId });
      /** The run of the rule's time on `day`, claimed. */
      const runOf = async (day: number): Promise<string> => {
        const [started] = (await pass(minutesPastEight(day, 1))).started;
        if (!started) throw new Error('Expected a start');
        const { receiptId, bindingId } = started;
        const { id } = await store.createWorkflowRun({
          workflow_name: 'weekly',
          user_message: '',
          codebase_id: CONFORMANCE_CODEBASE_ID,
          metadata: { [RESOURCE_START_METADATA_KEY]: { receiptId, bindingId } },
        });
        await store.claimPendingWorkflowRun(id);
        return id;
      };
      await store.failWorkflowRun(await runOf(2), 'boom');
      await store.failWorkflowRun(await runOf(3), 'boom');
      expect(await runFailedItems(store)).toMatchObject([
        { timer: { bindingId: 'report', count: 2 } },
      ]);
      await store.completeWorkflowRun(await runOf(4), { duration_ms: 1 });
      expect(await runFailedItems(store)).toEqual([]);
    }));

  test('attention lists a clock time without a start after five minutes until its start is recorded, and a clock file that does not read', () =>
    withHome(async ({ harness: { store }, home, runAsUserId, pass }) => {
      const queue = attentionQueueSource(store, {
        findLatestByCodebaseAndWorkingPath: async () => null,
        listActive: async () => [],
      });
      /** The items of `kind` the attention list has at `now`; the list reads the real clock. */
      const listedAt = async (now: Date, kind: AttentionQueueItem['kind']) => {
        setSystemTime(now);
        try {
          return (await listAttentionQueue(queue)).filter(
            item => !isAttentionDegraded(item) && item.kind === kind
          );
        } finally {
          setSystemTime();
        }
      };
      const file = await placeClockFile(home, { runAsUserId });
      const digest = await observeHostAttention(store);
      expect(await listedAt(new Date(), 'overdue_clock')).toEqual([]);
      expect(await listedAt(minutesPastEight(2, 4), 'overdue_clock')).toEqual([]);
      const now = minutesPastEight(2, 6);
      expect(await listedAt(now, 'overdue_clock')).toMatchObject([
        {
          pausedAt: minutesPastEight(2, 0).toISOString(),
          rules: [{ bindingId: 'report', file, workflow: 'weekly', timeZone: 'Europe/Stockholm' }],
          watched: false,
          startWith: expect.arrayContaining(['archon workflow wake schedule install']),
        },
      ]);
      // The host's observer sees it with no write, so a blocked reader returns for it.
      expect(await observeHostAttention(store, now)).not.toBe(digest);

      const broken = await placeClockFile(home, {
        runAsUserId,
        name: 'broken',
        clock: { at: '8:00' },
      });
      expect(await listedAt(now, 'unread_trigger_files')).toMatchObject([
        { files: [{ file: broken, fix: 'archon trigger remove broken' }] },
      ]);

      await store.setHold({ target: { scope: 'install' }, setBy: 'operator', reason: null });
      expect((await pass(now)).started).toHaveLength(1);
      expect(await listedAt(now, 'overdue_clock')).toEqual([]);
      const held = (await store.listHeldStarts()).filter(({ holds }) => holds.length > 0);
      expect(held).toMatchObject([{ kind: 'trigger', bindingId: 'report' }]);
    }));
}
