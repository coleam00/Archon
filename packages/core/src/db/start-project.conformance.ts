/**
 * Conformance for the project a start records (`startProject`), run by the SQLite and PostgreSQL
 * integration tests: reading a start never needs its folder, so one that stops an item stays on it
 * while the folder is gone, and leaves only with its project. In attention, that start and one
 * still being prepared carry their item with its title. A wake whose folder is in no project is
 * refused, with its reason masked.
 */
import { expect, test } from 'bun:test';
import { mkdtempSync, realpathSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { projectKeyForCodebase } from '@archon/paths/archon-paths';
import { removeTempTree, trackTempRoots } from '@archon/paths/test-utils';
import { listAttentionQueue } from '@archon/workflows/attention-queue';
import { RUN_ENDED_SOURCE_ACTOR } from '@archon/workflows/schemas/resource-start';
import { CONFORMANCE_CODEBASE_ID } from '@archon/workflows/store-conformance';
import { attentionQueueSource } from '../operations/attention-queue';
import { withdrawStart } from '../workflows/withdraw-start';
import { deleteCodebase } from './codebases';
import type { Harness } from './item-asks.conformance';
import { accept, HEAD, readReceipt, wakeReceipt } from './item-waits.conformance';
import { starts } from './start-limits.conformance';

const ACT = { via: 'cli', by: null, byProof: null, fromRun: null } as const;

export function describeSqlStartProjectConformance(makeHarness: () => Promise<Harness>): void {
  const tempRoot = trackTempRoots();

  /** A start on item `issue-7` refused before launch, no run its cause, and its project's folder. */
  const refusedOnItem = async (harness: Harness) => {
    const { store, db } = harness;
    const folder = tempRoot(realpathSync(mkdtempSync(join(tmpdir(), 'archon-start-project-'))));
    await db.query('UPDATE remote_agent_codebases SET default_cwd = $1 WHERE id = $2', [
      folder,
      CONFORMANCE_CODEBASE_ID,
    ]);
    const { receiptId, bindingId, ownerId } = await starts(harness).claimed(
      'issue-7',
      { cwd: folder },
      null
    );
    await store.failStartBindingPreparation({
      receiptId,
      bindingId,
      ownerId,
      error: 'launch_preparation_failed',
      refusal: 'no_default_provider',
    });
    const read = async () => (await store.getStartReceipt(receiptId))?.bindings[0];
    return {
      receiptId,
      folder,
      read,
      withdraw: async () => withdrawStart(store, ACT, (await read())?.startId ?? ''),
      itemKey: async () =>
        (await store.listRefusedStarts()).find(start => start.receiptId === receiptId)?.item?.key,
    };
  };

  const withHarness = async (run: (harness: Harness) => Promise<void>): Promise<void> => {
    const harness = await makeHarness();
    try {
      await run(harness);
    } finally {
      await harness.close();
    }
  };

  test('a wake whose folder is in no project is refused, with a login in the reason masked', () =>
    withHarness(async harness => {
      const wake = wakeReceipt(HEAD, { cwd: 'https://user:hunter2@example.com/x' });
      const reason = expect.stringContaining(
        "launch.cwd 'https://***@example.com/x' is in no registered project"
      );
      expect(await readReceipt(harness, await accept(wake, null))).toMatchObject({
        reason,
        bindings: [{ status: 'rejected', error: reason }],
      });
    }));

  test('a refused start stays on its item and is not withdrawn while the folder of its project is gone', () =>
    withHarness(async harness => {
      const { folder, read, withdraw, itemKey } = await refusedOnItem(harness);
      expect((await read())?.codebaseId).toBe(CONFORMANCE_CODEBASE_ID);
      await removeTempTree(folder);
      expect(await itemKey()).toBe('issue-7');
      expect(await withdraw()).toMatchObject({ code: 'stops_item' });
      expect(await read()).toMatchObject({ status: 'rejected', withdrawn: false });

      // Its project removed, no item of it is left to stop.
      await deleteCodebase(CONFORMANCE_CODEBASE_ID);
      expect(await withdraw()).toMatchObject({ from: 'refused', source: 'not_captured' });
      expect((await read())?.withdrawn).toBe(true);
    }));

  test('a refused start and one being prepared are in attention with the title of their item, null until one is set', () =>
    withHarness(async harness => {
      const { store, db } = harness;
      const { folder } = await refusedOnItem(harness);
      const projectKey = projectKeyForCodebase(
        { name: 'conformance', default_cwd: folder, storage_key: null },
        folder
      );
      // A start being prepared has an item only once something else has written the item.
      await store.recordItemChange({
        projectKey,
        key: 'issue-8',
        change: 'x',
        number: null,
        fromRun: null,
      });
      const preparing = await starts(harness).claimed('issue-8', { cwd: folder }, null);
      // Attention lists it once its preparer is provably gone: a process of this host that exited.
      const preparer = Bun.spawn(['true']);
      await preparer.exited;
      await db.query(
        'UPDATE remote_agent_start_receipt_bindings SET preparation_process = $2 WHERE receipt_id = $1',
        [
          preparing.receiptId,
          JSON.stringify({ host: hostname(), pid: preparer.pid, instance: 'x' }),
        ]
      );
      const source = attentionQueueSource(store, {
        findLatestByCodebaseAndWorkingPath: async () => null,
        listActive: async () => [],
      });
      expect(await listAttentionQueue(source)).toMatchObject([
        { kind: 'refused_start', item: { projectKey, key: 'issue-7', title: null } },
        { kind: 'preparation_lost', item: { projectKey, key: 'issue-8', title: null } },
      ]);

      await store.recordItemTitle({ projectKey, key: 'issue-7', title: 'Refused' });
      await store.recordItemTitle({ projectKey, key: 'issue-8', title: 'Being prepared' });
      expect(await listAttentionQueue(source)).toMatchObject([
        { kind: 'refused_start', item: { key: 'issue-7', title: 'Refused' } },
        { kind: 'preparation_lost', item: { key: 'issue-8', title: 'Being prepared' } },
      ]);
    }));

  test('a start an older binary recorded has no project and is read by its folder', () =>
    withHarness(async harness => {
      const { folder, withdraw, itemKey } = await refusedOnItem(harness);
      await harness.db.query('UPDATE remote_agent_start_receipt_bindings SET codebase_id = NULL');
      expect(await itemKey()).toBe('issue-7');
      expect(await withdraw()).toMatchObject({ code: 'stops_item' });
      await removeTempTree(folder);
      expect(await itemKey()).toBeUndefined();
      expect(await withdraw()).toMatchObject({ from: 'refused' });
    }));

  test('a start recorded while its folder is gone takes the project of the start it retries, or of the run that caused it', () =>
    withHarness(async harness => {
      const { receiptId, folder } = await refusedOnItem(harness);
      await removeTempTree(folder);
      const { claimed } = starts(harness);
      const run = await harness.store.createWorkflowRun({
        workflow_name: 'plan',
        user_message: '',
        codebase_id: CONFORMANCE_CODEBASE_ID,
      });
      const recorded = [
        await claimed('issue-7', { cwd: folder }, null, { refused: receiptId }),
        await claimed('issue-7', { cwd: folder }, { source: RUN_ENDED_SOURCE_ACTOR, id: run.id }),
        await claimed('issue-7', { cwd: folder }, null),
      ];
      const projects = await Promise.all(
        recorded.map(
          async start =>
            (await harness.store.getStartReceipt(start.receiptId))?.bindings[0]?.codebaseId
        )
      );
      expect(projects).toEqual([CONFORMANCE_CODEBASE_ID, CONFORMANCE_CODEBASE_ID, null]);
    }));
}
