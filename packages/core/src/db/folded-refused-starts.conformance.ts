/**
 * Conformance for where a refused start shows in attention (`foldRefusedStartsOntoStops` in
 * `operations/attention-queue.ts`), run by the SQLite and PostgreSQL integration tests: exactly
 * once, on the item's listed stop, whatever its reason, and on its own while no stop of its item is
 * listed, whatever else runs on the item and after the item ended.
 */
import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { listAttentionQueue } from '@archon/workflows/attention-queue';
import { attentionItemWithoutRunLines } from '@archon/workflows/attention-text';
import {
  RESOURCE_START_METADATA_KEY,
  RUN_ENDED_SOURCE_ACTOR,
  RUN_FAILED_SOURCE_ACTOR,
} from '@archon/workflows/schemas/resource-start';
import { itemStoppedMetadata } from '@archon/workflows/schemas/run-metadata';
import type { StartGrant } from '@archon/workflows/schemas/start-grant';
import { CONFORMANCE_CODEBASE_ID } from '@archon/workflows/store-conformance';
import { retryRefusedStart } from '../workflows/retry-start';
import { bindingReceipt } from '../workflows/run-ended';
import { createWorkflowHostStore } from '../workflows/sql-host';
import { getTriggersPath, readOnBindings } from '../workflows/trigger-files';
import { itemDeps, type Harness } from './item-asks.conformance';
import {
  completeOnItem,
  createOnItem,
  failOnItem,
  standingAndStops,
} from './item-stops.conformance';
import { acceptRestart } from './refused-restart-stops.conformance';
import { starts } from './start-limits.conformance';

export function describeSqlFoldedRefusedStartConformance(
  makeHarness: () => Promise<Harness>
): void {
  const tempRoot = trackTempRoots();
  /** The attention entries on item `key`, in queue order. */
  const entriesOn = async (harness: Harness, key: string) =>
    (await listAttentionQueue(itemDeps(harness).queue)).filter(
      entry => 'kind' in entry && entry.item?.key === key
    );

  /**
   * A fire's start limit of one on item `key`, its first round admitted and running. Its
   * binding's checkout is the conformance project's: a start no run caused records the project
   * of its checkout, which must exist then. A second round in one harness takes the
   * first's `checkout`, so the first item stays in the project.
   */
  const fireRound = async (
    harness: Harness,
    key: string,
    checkout = tempRoot(realpathSync(mkdtempSync(join(tmpdir(), 'archon-fire-'))))
  ) => {
    await harness.db.query('UPDATE remote_agent_codebases SET default_cwd = $1 WHERE id = $2', [
      checkout,
      CONFORMANCE_CODEBASE_ID,
    ]);
    const fields = { limit: { name: 'check', starts: 1 }, cwd: checkout };
    const { start, claimed } = starts(harness);
    const first = (await start(key, fields)).result;
    if (first?.status !== 'admitted') throw new Error('Expected the first round admitted');
    await harness.store.claimPendingWorkflowRun(first.runId);
    return {
      checkout,
      runId: first.runId,
      // A fire: no run caused it.
      fire: (retry?: { refused: string; grant: StartGrant }) => start(key, fields, null, retry),
      // A fire of the same binding refused before launch: on this item as preparing it finds no
      // default AI provider, or, with no item key, as its workflow runs on an item.
      fireRefusedBeforeLaunch: async (onItem = true) => {
        const identity = await claimed(onItem ? key : undefined, { cwd: checkout }, null);
        const failed = await harness.store.failStartBindingPreparation({
          ...identity,
          error: 'launch_preparation_failed',
          refusal: onItem ? 'no_default_provider' : 'item_missing',
        });
        if (!failed) throw new Error('Expected the start refused');
        return identity.receiptId;
      },
      // As the executor completes a step that started nothing: a recorded stop, or none as a
      // binary from before stops were recorded completed it.
      complete: (recordsStop = true) =>
        harness.store.completeWorkflowRun(
          first.runId,
          { duration_ms: 1 },
          recordsStop ? itemStoppedMetadata(null) : undefined
        ),
    };
  };

  /**
   * Hand run `cause`'s end on to one trigger file, `bindingId`, whose binding starts the workflow of
   * that name or cannot.
   */
  const handOn = async (
    { store }: Harness,
    cause: { source: string; id: string },
    key: string,
    bindingId: string,
    cannotStart: boolean
  ) => {
    const receiptId = randomUUID();
    const refusal = {
      status: 'rejected' as const,
      reason: 'the binding cannot start',
      refused: {
        workflow: bindingId,
        reason: 'inputs_unmapped' as const,
        binding: { file: 'next.json', reason: 'reads an undeclared input', fix: 'declare it' },
      },
    };
    await store.acceptStartReceipt({
      receipt: {
        id: receiptId,
        sourceInstanceId: bindingId,
        deliveryId: cause.id,
        contentDigest: receiptId,
        receivedAt: new Date().toISOString(),
        occurredAt: null,
        sourceActor: cause,
        itemKey: key,
      },
      outcome: 'unmatched',
      bindings: [],
      evaluatedBindings: [
        {
          bindingId,
          bindingRevision: null,
          ...(cannotStart ? refusal : { status: 'unmatched' as const, reason: 'started below' }),
        },
      ],
    });
    return receiptId;
  };
  /** Every place attention shows the refused start of `receiptId`. */
  const shown = async (harness: Harness, key: string, receiptId: string) =>
    (await entriesOn(harness, key)).flatMap(entry => {
      if (!('kind' in entry)) return [];
      if (entry.kind === 'refused_start')
        return entry.start.receiptId === receiptId ? ['self'] : [];
      if (entry.kind !== 'stopped') return [];
      return [...(entry.refused ?? []), ...(entry.refusedStarts ?? [])].flatMap(start =>
        start.receiptId === receiptId ? [`stop of ${entry.stoppedIn.runId}`] : []
      );
    });
  /** A harness whose install has one rule, `next`, which a run's end starts `next` by. */
  const withRule = async (body: (harness: Harness) => Promise<void>): Promise<void> => {
    const saved = process.env.ARCHON_HOME;
    const home = tempRoot(realpathSync(mkdtempSync(join(tmpdir(), 'archon-rule-'))));
    const harness = await makeHarness();
    process.env.ARCHON_HOME = home;
    try {
      mkdirSync(getTriggersPath(), { recursive: true });
      writeFileSync(
        join(getTriggersPath(), 'next.json'),
        JSON.stringify({
          version: 1,
          sourceInstanceId: 'next',
          binding: {
            bindingId: 'next',
            bindingRevision: null,
            hostId: 'host',
            runAsUserId: 'operator',
            resource: 'next',
            overlap: 'queue',
            launch: {
              cwd: '/c',
              workflowName: 'next',
              inputs: {},
              isolation: { kind: 'in-place' },
            },
          },
          on: {
            runEnded: {
              workflowName: 'plan',
              outcome: 'done',
              inputs: { plan: { result: '/plan' } },
            },
          },
        })
      );
      await body(harness);
    } finally {
      if (saved === undefined) delete process.env.ARCHON_HOME;
      else process.env.ARCHON_HOME = saved;
      await harness.close();
    }
  };
  /** The start the rule makes of run `cause`'s end on item `key`, refused for a missing file. */
  const ruleRefused = async ({ store }: Harness, cause: string, key: string): Promise<string> => {
    const [rule] = (await readOnBindings(getTriggersPath())).bindings;
    if (rule === undefined) throw new Error('Expected the rule to read');
    const accepted = await store.acceptStartReceipt(
      bindingReceipt(
        rule,
        {
          deliveryId: cause,
          sourceActor: { source: RUN_ENDED_SOURCE_ACTOR, id: cause },
          itemKey: key,
        },
        { inputs: { plan: 'Planned.' } },
        undefined,
        new Date()
      )
    );
    const start = { receiptId: accepted.receiptId, bindingId: 'next', ownerId: 'owner' };
    await store.claimStartBindingPreparation(start);
    await store.failStartBindingPreparation({
      ...start,
      error: 'launch_preparation_failed',
      refusal: 'file_setting_missing',
      fileSetting: { setting: 'policy', path: '/p/docs/policy.md', origin: 'project' },
    });
    return accepted.receiptId;
  };
  /** `archon start retry` of `refused` records its start again and takes its entry off the list. */
  const expectRetryClears = async (harness: Harness, key: string, refused: string) => {
    const retried = await retryRefusedStart(
      { deps: { store: harness.store }, records: createWorkflowHostStore() } as Parameters<
        typeof retryRefusedStart
      >[0],
      async () => ({ kind: 'not_kept' }),
      refused
    );
    if (retried.kind !== 'retried') throw new Error(`${key}: ${retried.message}`);
    expect((await harness.store.getStartReceipt(retried.receiptId))?.bindings).toMatchObject([
      { bindingId: 'next', status: 'pending' },
    ]);
    expect(await shown(harness, key, refused)).toEqual([]);
  };

  test('a fire refused at its limit shows on the item stop, with its grant, not on its own', async () => {
    const harness = await makeHarness();
    try {
      const round = await fireRound(harness, 'fs');
      await round.complete();
      const refused = await round.fire();
      expect(refused.result?.status).toBe('refused');

      const entries = await entriesOn(harness, 'fs');
      expect(entries).toEqual([
        expect.objectContaining({
          kind: 'stopped',
          stoppedIn: expect.objectContaining({ runId: round.runId }),
          refusedStarts: [
            expect.objectContaining({ receiptId: refused.receiptId, reason: 'start_limit' }),
          ],
        }),
      ]);
      const [entry] = entries;
      const read = await harness.store.getStartReceipt(refused.receiptId);
      if (entry === undefined || !('kind' in entry) || entry.kind !== 'stopped')
        throw new Error('Expected the stop');
      expect(entry.cause).toContain("was refused at start limit 'check'");
      expect(entry.cause).not.toContain('its start of');
      expect(attentionItemWithoutRunLines(entry)).toContainEqual(
        expect.stringContaining(
          `archon start retry --start ${read?.bindings[0]?.startId ?? ''} --grant`
        )
      );
    } finally {
      await harness.close();
    }
  });

  test('a fire refused before launch shows on the item stop, with its fix, not on its own', async () => {
    const harness = await makeHarness();
    try {
      const round = await fireRound(harness, 'fp');
      await round.complete();
      const receiptId = await round.fireRefusedBeforeLaunch();

      const entries = await entriesOn(harness, 'fp');
      expect(entries).toEqual([
        expect.objectContaining({
          kind: 'stopped',
          stoppedIn: expect.objectContaining({ runId: round.runId }),
          refusedStarts: [expect.objectContaining({ receiptId, reason: 'no_default_provider' })],
        }),
      ]);
      const [entry] = entries;
      if (entry === undefined || !('kind' in entry) || entry.kind !== 'stopped')
        throw new Error('Expected the stop');
      expect(entry.cause).toContain('was refused: no default AI provider is set');
      expect(attentionItemWithoutRunLines(entry)).toContain(
        'set one: archon ai default <provider>'
      );
    } finally {
      await harness.close();
    }
  });

  test('a fire refused at its limit on an item no stop is listed for is its own entry', async () => {
    const harness = await makeHarness();
    try {
      const round = await fireRound(harness, 'fn');
      await round.complete(false);
      const refused = await round.fire();
      expect(refused.result?.status).toBe('refused');
      expect(await entriesOn(harness, 'fn')).toEqual([
        expect.objectContaining({
          kind: 'refused_start',
          start: expect.objectContaining({ receiptId: refused.receiptId }),
        }),
      ]);
    } finally {
      await harness.close();
    }
  });

  test('a fire refused at its limit while the step runs shows on the stop the step leaves, until a granted retry', async () => {
    const harness = await makeHarness();
    try {
      const { store } = harness;
      const round = await fireRound(harness, 'fr');
      const refused = await round.fire();
      expect(refused.result?.status).toBe('refused');
      const listed = async () =>
        (await entriesOn(harness, 'fr')).filter(
          entry => 'kind' in entry && (entry.kind === 'stopped' || entry.kind === 'refused_start')
        );
      // The item is not stopped while the step runs: only the missing start is listed.
      expect(await listed()).toEqual([
        expect.objectContaining({
          kind: 'refused_start',
          start: expect.objectContaining({ receiptId: refused.receiptId }),
        }),
      ]);
      await round.complete();
      expect(await listed()).toEqual([
        expect.objectContaining({
          kind: 'stopped',
          stoppedIn: expect.objectContaining({ runId: round.runId }),
          refusedStarts: [expect.objectContaining({ receiptId: refused.receiptId })],
        }),
      ]);

      // A granted retry answers the refusal, and its step closes the stop.
      const grant: StartGrant = {
        itemId: (await store.getWorkflowRun(round.runId))?.item_id ?? '',
        limitName: 'check',
        act: { via: 'cli', by: { declared: 'maintainer' }, byProof: 'declared', fromRun: null },
      };
      const granted = await round.fire({ refused: refused.receiptId, grant });
      expect(granted.result?.status).toBe('admitted');
      expect(await listed()).toEqual([]);
    } finally {
      await harness.close();
    }
  });

  test('each refused start shows exactly once: folded on its stop, on its own item, or on no item', async () => {
    const harness = await makeHarness();
    try {
      const stopped = await fireRound(harness, 'once-stopped');
      await stopped.complete();
      const folded = (await stopped.fire()).receiptId;
      const quiet = await fireRound(harness, 'once-quiet', stopped.checkout);
      await quiet.complete(false);
      const standalone = (await quiet.fire()).receiptId;
      const noItem = await quiet.fireRefusedBeforeLaunch(false);
      const ids: string[] = [folded, standalone, noItem];

      const shown = (await listAttentionQueue(itemDeps(harness).queue)).flatMap(entry =>
        !('kind' in entry)
          ? []
          : entry.kind === 'refused_start'
            ? [{ receiptId: entry.start.receiptId, on: entry.item?.key ?? null }]
            : entry.kind === 'stopped'
              ? (entry.refusedStarts ?? []).map(start => ({
                  receiptId: start.receiptId,
                  on: `stop of ${entry.item?.key}`,
                }))
              : []
      );
      expect(shown.filter(entry => ids.includes(entry.receiptId))).toEqual(
        expect.arrayContaining([
          { receiptId: folded, on: 'stop of once-stopped' },
          { receiptId: standalone, on: 'once-quiet' },
          { receiptId: noItem, on: null },
        ])
      );
      expect(shown.filter(entry => ids.includes(entry.receiptId))).toHaveLength(3);
    } finally {
      await harness.close();
    }
  });

  test('a start whose binding cannot start shows as every refusal does: on its stop, by itself once a sibling stepped past or while a restart waits', async () => {
    const harness = await makeHarness();
    try {
      const { store } = harness;
      const ended = await completeOnItem(harness, 'plan', 'done', undefined, 'cs');
      const cause = { source: RUN_ENDED_SOURCE_ACTOR, id: ended };
      const refused = await handOn(harness, cause, 'cs', 'next', true);
      expect(await shown(harness, 'cs', refused)).toEqual([`stop of ${ended}`]);
      // A sibling file of the same end starts a step, which is no answer to the refusal.
      const siblingReceipt = await handOn(harness, cause, 'cs', 'sibling', false);
      const sibling = await store.createWorkflowRun({
        workflow_name: 'sibling',
        user_message: '',
        codebase_id: CONFORMANCE_CODEBASE_ID,
        item_key: 'cs',
        metadata: {
          [RESOURCE_START_METADATA_KEY]: { receiptId: siblingReceipt, bindingId: 'sibling' },
        },
      });
      await store.claimPendingWorkflowRun(sibling.id);
      await store.completeWorkflowRun(sibling.id, { duration_ms: 1 });
      expect(await shown(harness, 'cs', refused)).toEqual(['self']);

      const failed = await failOnItem(harness, 'plan', 'cf');
      const afterFailure = { source: RUN_FAILED_SOURCE_ACTOR, id: failed };
      const refusedToo = await handOn(harness, afterFailure, 'cf', 'next', true);
      expect(await shown(harness, 'cf', refusedToo)).toEqual([`stop of ${failed}`]);
      await acceptRestart(harness, failed, 'cf');
      expect(await shown(harness, 'cf', refusedToo)).toEqual(['self']);
    } finally {
      await harness.close();
    }
  });

  test('of two starts from one run end, the refused one shows once and is retried while the other runs, after it completed and after the next stage started', async () => {
    await withRule(async harness => {
      const { store } = harness;
      for (const until of ['running', 'completed', 'next stage'] as const) {
        const key = `two ${until}`;
        const ended = await completeOnItem(harness, 'plan', 'done', 'Planned.', key);
        const cause = { source: RUN_ENDED_SOURCE_ACTOR, id: ended };
        const refused = await ruleRefused(harness, ended, key);
        expect(await shown(harness, key, refused)).toEqual([`stop of ${ended}`]);
        const sibling = await store.createWorkflowRun({
          workflow_name: 'sibling',
          user_message: '',
          codebase_id: CONFORMANCE_CODEBASE_ID,
          item_key: key,
          metadata: {
            [RESOURCE_START_METADATA_KEY]: {
              receiptId: await handOn(harness, cause, key, 'sibling', false),
              bindingId: 'sibling',
            },
          },
        });
        await store.claimPendingWorkflowRun(sibling.id);
        if (until !== 'running') await store.completeWorkflowRun(sibling.id, { duration_ms: 1 });
        if (until === 'next stage')
          await store.claimPendingWorkflowRun(await createOnItem(harness, 'build', key));
        // The entry is about the missing step: the item is not listed as stopped beside it.
        expect(await shown(harness, key, refused)).toEqual(['self']);
        expect((await standingAndStops(harness, ended)).stops).toEqual([]);
        await expectRetryClears(harness, key, refused);
      }
    });
  });

  test('a start refused on an item that had merged or ended shows and is retried; only an operator ending the item later hides it', async () => {
    await withRule(async harness => {
      const { store } = harness;
      const act = { via: 'cli', by: null, byProof: null, fromRun: null } as const;
      const landed = async (key: string, ends: boolean) => {
        const run = await createOnItem(harness, 'land', key);
        await store.claimPendingWorkflowRun(run);
        await store.completeWorkflowRun(
          run,
          { duration_ms: 1 },
          undefined,
          ends ? { end: { reason: 'landed', node: 'report' } } : undefined
        );
        const item = await store.getItem(String((await store.getWorkflowRun(run))?.item_id));
        if (item === null) throw new Error('Expected the item');
        return { item, run };
      };
      const endItem = ({ item }: Awaited<ReturnType<typeof landed>>) =>
        store.recordItemEnd({ itemId: item.id, key: item.key, reason: 'Done.', ...act });

      const merged = await landed('merged', false);
      await store.recordItemMerge({
        projectKey: merged.item.projectKey,
        key: 'merged',
        change: 'https://example.test/pull/1',
        commit: null,
        at: new Date().toISOString(),
        via: 'cli',
        fromRun: null,
      });
      const afterMerge = await ruleRefused(harness, merged.run, 'merged');
      expect(await shown(harness, 'merged', afterMerge)).toEqual(['self']);
      expect((await standingAndStops(harness, merged.run)).state).toBe('done');
      // As an older binary recorded it, the merge that hides its stop hides it too.
      const seenEnds = (value: number | null) =>
        harness.db.query(
          'UPDATE remote_agent_start_receipt_bindings SET item_ends_seen = $1 WHERE receipt_id = $2',
          [value, afterMerge]
        );
      await seenEnds(null);
      expect(await shown(harness, 'merged', afterMerge)).toEqual([]);
      await seenEnds(0);
      await expectRetryClears(harness, 'merged', afterMerge);

      const closed = await landed('closed', false);
      await endItem(closed);
      const afterEnd = await ruleRefused(harness, closed.run, 'closed');
      expect(await shown(harness, 'closed', afterEnd)).toEqual(['self']);
      await expectRetryClears(harness, 'closed', afterEnd);

      const endedLater = await landed('ended later', false);
      const beforeEnd = await ruleRefused(harness, endedLater.run, 'ended later');
      await endItem(endedLater);
      expect(await shown(harness, 'ended later', beforeEnd)).toEqual([]);

      const outcome = await landed('outcome', false);
      const beforeOutcome = await ruleRefused(harness, outcome.run, 'outcome');
      await landed('outcome', true);
      expect(await shown(harness, 'outcome', beforeOutcome)).toEqual(['self']);
      await expectRetryClears(harness, 'outcome', beforeOutcome);
    });
  });
}
