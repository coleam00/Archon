/**
 * Conformance for stop writers on the SQL stores, run by the SQLite and PostgreSQL
 * integration tests: rewriting a stop changes only the part the writer means to change and
 * keeps every part a newer binary wrote that this binary cannot read.
 */
import { expect, test } from 'bun:test';
import { ITEM_STOPPED_METADATA_KEY, readItemStopped } from '@archon/workflows/schemas/run-metadata';
import { RUN_ENDED_SOURCE_ACTOR } from '@archon/workflows/schemas/resource-start';
import type { Harness } from './item-asks.conformance';
import { createOnItem } from './item-stops.conformance';
import { changeHandOffIncomplete, dropRetriedRefusal, recordRunRefusedStart } from './item-stops';

export function describeSqlItemStopPreservationConformance(
  makeHarness: () => Promise<Harness>
): void {
  test('a stop keeps every unread part a newer binary wrote when this binary rewrites it', async () => {
    const harness = await makeHarness();
    try {
      const runId = await createOnItem(harness, 'plan');
      await harness.store.claimPendingWorkflowRun(runId);
      const validLimit = {
        name: 'check',
        starts: 2,
        granted: 1,
        used: 1,
        bindingId: 'b-limit',
        workflow: 'review',
        receiptId: 'r-limit',
      };
      const changedLimit = { ...validLimit, starts: 'two', laterField: 'kept' };
      const entry = {
        bindingId: 'b-1',
        workflow: 'review',
        refusedAt: '2026-12-01T10:00:00.000Z',
      };
      const unknownOrigin = {
        ...entry,
        receiptId: 'r-newer',
        bindingId: 'b-newer',
        reason: 'file_setting_missing',
        fileSetting: { setting: 'token', path: '/tmp/token', origin: 'origin_from_newer' },
        laterField: 'kept',
      };
      const parsedWithExtra = {
        ...entry,
        receiptId: 'r-parsed',
        bindingId: 'b-parsed',
        reason: 'item_missing',
        laterField: { nested: true },
      };
      const handed = {
        file: '/triggers/handed.json',
        reason: 'unread before',
        fix: 'fix it',
        laterField: 1,
      };
      const keptUnread = {
        file: '/triggers/kept.json',
        reason: 'still unread',
        fix: 'fix it',
        laterField: 'kept',
      };
      const futureUnread = { file: '/triggers/future.json', newerShape: true };
      const freshReport = { file: '/triggers/fresh.json', reason: 'not readable', fix: 'fix it' };
      const stored = {
        summary: 'Planned.',
        limit: changedLimit,
        refused: [unknownOrigin, parsedWithExtra],
        handOffIncomplete: [handed, keptUnread, futureUnread],
        laterTopLevel: { nested: [1, 2] },
      };
      await harness.store.completeWorkflowRun(
        runId,
        { duration_ms: 1 },
        // Written raw, as a newer binary would: this binary's schemas do not read these parts.
        { item_stopped: stored },
        { outcome: { kind: 'enum', value: 'planned' } }
      );
      const receiptId = crypto.randomUUID();
      await harness.store.acceptStartReceipt({
        receipt: {
          id: receiptId,
          sourceInstanceId: 'run-ended',
          deliveryId: runId,
          contentDigest: receiptId,
          receivedAt: new Date().toISOString(),
          occurredAt: null,
          sourceActor: { source: RUN_ENDED_SOURCE_ACTOR, id: runId },
          itemKey: 'pr-7',
        },
        outcome: 'unmatched',
        bindings: [],
      });
      const known = { ...entry, receiptId, reason: 'item_missing' as const, retryable: false };
      const query = harness.db.query.bind(harness.db);
      const rawStop = async () =>
        (await harness.store.getWorkflowRun(runId))?.metadata[ITEM_STOPPED_METADATA_KEY];

      await recordRunRefusedStart(query, runId, { refused: known });
      expect(await rawStop()).toEqual({
        ...stored,
        refused: [unknownOrigin, parsedWithExtra, known],
      });

      await dropRetriedRefusal(query, { receiptId, bindingId: 'b-1' });
      expect(await rawStop()).toEqual(stored);

      await changeHandOffIncomplete(query, runId, new Set(['/triggers/handed.json']), [
        freshReport,
      ]);
      expect(await rawStop()).toEqual({
        ...stored,
        handOffIncomplete: [keptUnread, futureUnread, freshReport],
      });

      // The read projection shows only what this binary can read, and does not fail on the rest.
      expect(readItemStopped((await harness.store.getWorkflowRun(runId))?.metadata ?? {})).toEqual({
        summary: 'Planned.',
        refused: [
          {
            ...entry,
            receiptId: 'r-parsed',
            bindingId: 'b-parsed',
            reason: 'item_missing',
          },
        ],
        handOffIncomplete: [
          { file: '/triggers/kept.json', reason: 'still unread', fix: 'fix it' },
          freshReport,
        ],
      });

      // A new limit replaces only the limit, in this binary's strict shape; everything else stays.
      const replacement = {
        ...validLimit,
        starts: 3,
        granted: 2,
        used: 2,
        receiptId: crypto.randomUUID(),
      };
      await recordRunRefusedStart(query, runId, { limit: replacement });
      expect(await rawStop()).toEqual({
        ...stored,
        limit: replacement,
        handOffIncomplete: [keptUnread, futureUnread, freshReport],
      });
    } finally {
      await harness.close();
    }
  });

  test('a writer on a run that recorded no stop writes none', async () => {
    const harness = await makeHarness();
    try {
      const runId = await createOnItem(harness, 'plan');
      await harness.store.claimPendingWorkflowRun(runId);
      await harness.store.completeWorkflowRun(
        runId,
        { duration_ms: 1 },
        {},
        { outcome: { kind: 'enum', value: 'planned' } }
      );
      const query = harness.db.query.bind(harness.db);
      const metadata = async () => (await harness.store.getWorkflowRun(runId))?.metadata ?? {};

      // Settling asks calls this with nothing unread: writing a stop would stop the item.
      await changeHandOffIncomplete(query, runId, new Set(['/triggers/x.json']));
      expect(ITEM_STOPPED_METADATA_KEY in (await metadata())).toBe(false);

      // A retry of a start this run never refused has nothing to drop.
      const receiptId = crypto.randomUUID();
      await harness.store.acceptStartReceipt({
        receipt: {
          id: receiptId,
          sourceInstanceId: 'run-ended',
          deliveryId: runId,
          contentDigest: receiptId,
          receivedAt: new Date().toISOString(),
          occurredAt: null,
          sourceActor: { source: RUN_ENDED_SOURCE_ACTOR, id: runId },
          itemKey: 'pr-7',
        },
        outcome: 'unmatched',
        bindings: [],
      });
      await dropRetriedRefusal(query, { receiptId, bindingId: 'b-1' });
      expect(ITEM_STOPPED_METADATA_KEY in (await metadata())).toBe(false);
    } finally {
      await harness.close();
    }
  });

  test('a retry retires a refusal whose route a newer binary wrote', async () => {
    const harness = await makeHarness();
    try {
      const runId = await createOnItem(harness, 'plan');
      await harness.store.claimPendingWorkflowRun(runId);
      const receiptId = crypto.randomUUID();
      const refused = {
        receiptId,
        bindingId: 'b-1',
        workflow: 'review',
        reason: 'item_missing',
        refusedAt: '2026-12-01T10:00:00.000Z',
      };
      await harness.store.completeWorkflowRun(
        runId,
        { duration_ms: 1 },
        // Written raw, as a newer binary would: this binary's schema does not read the route.
        {
          item_stopped: {
            summary: null,
            refused: [{ ...refused, route: { kind: 'newer_route' } }],
          },
        },
        { outcome: { kind: 'enum', value: 'planned' } }
      );
      await harness.store.acceptStartReceipt({
        receipt: {
          id: receiptId,
          sourceInstanceId: 'run-ended',
          deliveryId: runId,
          contentDigest: receiptId,
          receivedAt: new Date().toISOString(),
          occurredAt: null,
          sourceActor: { source: RUN_ENDED_SOURCE_ACTOR, id: runId },
          itemKey: 'pr-7',
        },
        outcome: 'unmatched',
        bindings: [],
      });
      const query = harness.db.query.bind(harness.db);
      const metadata = async () => (await harness.store.getWorkflowRun(runId))?.metadata ?? {};
      const rawStop = async () => (await metadata())[ITEM_STOPPED_METADATA_KEY];
      const stopped = async () => readItemStopped(await metadata());

      // The reader shows the refusal, without the route it cannot read, so a retry retires it.
      expect(await stopped()).toEqual({ summary: null, refused: [refused] });

      await dropRetriedRefusal(query, { receiptId, bindingId: 'b-1' });
      expect(await rawStop()).toEqual({ summary: null });
      expect(await stopped()).toEqual({ summary: null });
    } finally {
      await harness.close();
    }
  });
}
