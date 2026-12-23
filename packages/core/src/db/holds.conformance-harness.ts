/**
 * Holds on a project or an item, and allows through them, on both SQL stores, at each
 * admission boundary: a binding start once prepared, the drain of queued starts, a hand
 * start's claim and slot, and the resume of a failed run. Called from each backend's
 * conformance test with its harness factory.
 */
import { pauseAtAttention } from '../test/pause-at-attention';
import { expect, test } from 'bun:test';
import { mkdtemp, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { projectKeyForCodebase } from '@archon/paths/archon-paths';
import { removeTempTree } from '@archon/paths/test-utils';
import { HoldRefusedError, StartHeldError, type IWorkflowStore } from '@archon/workflows/store';
import type { SetTarget } from '@archon/workflows/schemas/hold';
import {
  CONFORMANCE_CONVERSATION_ID,
  resourceStartFixtures,
  type WorkflowStoreHarness,
} from '@archon/workflows/store-conformance';
import type { IDatabase } from './adapters/types';

type Harness = WorkflowStoreHarness & { db: IDatabase };
const byCli = { via: 'cli', by: null, byProof: null, fromRun: null } as const;
const INSTALL: SetTarget = { scope: 'install' };

/** A registered project: its key, and launches of starts in it. */
async function project(db: IDatabase, name: string, cwd = `/holds/${name}`) {
  const id = crypto.randomUUID();
  await db.query('INSERT INTO remote_agent_codebases (id, name, default_cwd) VALUES ($1, $2, $3)', [
    id,
    name,
    cwd,
  ]);
  return {
    id,
    key: projectKeyForCodebase({ name, default_cwd: cwd, storage_key: null }, cwd),
    launch: resourceStartFixtures(id, CONFORMANCE_CONVERSATION_ID).launch,
  };
}
type Project = Awaited<ReturnType<typeof project>>;

/**
 * A binding start on `item`, accepted and not prepared yet. The default checkout does not
 * exist, so acceptance places the start in no project.
 */
async function fire(
  store: IWorkflowStore,
  item: string,
  resource = 'pool',
  cwd = '/holds'
): Promise<string> {
  const receiptId = crypto.randomUUID();
  await store.acceptStartReceipt({
    receipt: {
      id: receiptId,
      sourceInstanceId: 'holds',
      deliveryId: null,
      contentDigest: receiptId,
      receivedAt: new Date().toISOString(),
      occurredAt: null,
      sourceActor: null,
      itemKey: item,
    },
    outcome: 'matched',
    bindings: [
      {
        bindingId: 'stage',
        bindingRevision: null,
        hostId: 'host',
        runAsUserId: 'operator',
        resource,
        capacity: 1,
        overlap: 'queue',
        launch: {
          cwd,
          workflowName: 'stage',
          inputs: {},
          isolation: { kind: 'in-place' },
        },
      },
    ],
  });
  return receiptId;
}

/** Prepare the receipt's binding in `site`, as a host's drain does; its disposition. */
async function prepare(store: IWorkflowStore, receiptId: string, site: Project) {
  const identity = { receiptId, bindingId: 'stage', ownerId: crypto.randomUUID() };
  expect(await store.claimStartBindingPreparation(identity)).toBe(true);
  return store.completeStartBindingPreparation({ ...identity, launch: site.launch() });
}

/** A binding start on `item` in `site`, accepted and prepared at once. */
async function start(store: IWorkflowStore, site: Project, item: string, resource = 'pool') {
  return prepare(store, await fire(store, item, resource), site);
}

const holdOn = (store: IWorkflowStore, target: SetTarget, setBy = 'operator') =>
  store.setHold({ target, setBy, reason: null });

export function describeHoldConformance(makeHarness: () => Promise<Harness>): void {
  const withStore = async (body: (store: IWorkflowStore, db: IDatabase) => Promise<void>) => {
    const harness = await makeHarness();
    try {
      await body(harness.store, harness.db);
    } finally {
      await harness.close();
    }
  };

  test('a held project keeps its starts and not another project’s; the withdrawal starts them', async () => {
    await withStore(async (store, db) => {
      const archon = await project(db, 'archon');
      const sasha = await project(db, 'sasha');
      const { hold } = await holdOn(store, { scope: 'project', projectKey: archon.key });

      expect(await start(store, sasha, 'review-1')).toMatchObject({ status: 'admitted' });
      const held = await fire(store, 'issue-1', 'other');
      expect(await prepare(store, held, archon)).toEqual({ status: 'held', holds: [hold] });

      expect(await store.withdrawHold({ scope: 'project', projectKey: archon.key })).toMatchObject({
        withdrawn: 'hold',
        hold,
      });
      expect(await prepare(store, held, archon)).toMatchObject({ status: 'admitted' });
    });
  });

  test('a first start writes its item as it is accepted, and its run lands on that item', async () => {
    const cwd = await realpath(await mkdtemp(join(tmpdir(), 'archon-holds-')));
    try {
      await withStore(async (store, db) => {
        const site = await project(db, 'first', cwd);
        const scope = { scope: 'project', projectKey: site.key } as const;
        const itemId = async (key: string) => (await store.getItemRuns(site.key, key))?.item.id;

        // With no hold set, the item is there before any host prepares the start.
        await fire(store, 'unheld', 'other', cwd);
        expect(await itemId('unheld')).toBeString();

        const { hold } = await holdOn(store, scope);
        const receiptId = await fire(store, 'first', 'pool', cwd);
        const written = await itemId('first');
        expect(written).toBeString();
        expect(await prepare(store, receiptId, site)).toEqual({ status: 'held', holds: [hold] });

        await store.withdrawHold(scope);
        const admitted = await prepare(store, receiptId, site);
        if (admitted?.status !== 'admitted') throw new Error('Expected the start admitted');
        expect(await store.getItemRuns(site.key, 'first')).toMatchObject({
          item: { id: written },
          runs: [{ id: admitted.runId }],
        });
        const items = await store.listProjectItems({
          projectKey: site.key,
          afterItemId: null,
          limit: 10,
        });
        expect(items.map(item => item.key).sort()).toEqual(['first', 'unheld']);
      });
    } finally {
      await removeTempTree(cwd);
    }
  });

  test('a held work order keeps the new starts of its members at any depth, until the withdrawal', async () => {
    await withStore(async (store, db) => {
      const site = await project(db, 'orders');
      const link = (from: string, to: string) =>
        store.recordItemLink({
          projectKey: site.key,
          fromKey: from,
          toKey: to,
          kind: 'part_of',
          ...byCli,
        });
      // Held before any member names it.
      const order = { scope: 'item', projectKey: site.key, key: 'wo' } as const;
      const { hold } = await holdOn(store, order);
      await link('member', 'wo');
      await link('task', 'member');

      expect(await start(store, site, 'task', 'a')).toEqual({ status: 'held', holds: [hold] });
      expect(await start(store, site, 'member', 'b')).toEqual({ status: 'held', holds: [hold] });
      expect(await start(store, site, 'loose', 'c')).toMatchObject({ status: 'admitted' });
      expect(await store.holdsKeeping({ projectKey: site.key, itemKey: 'task' })).toEqual([hold]);

      await store.withdrawHold(order);
      expect(await start(store, site, 'task', 'd')).toMatchObject({ status: 'admitted' });
    });
  });

  test('a start two holds keep waits for both, and each read names the one still set', async () => {
    await withStore(async (store, db) => {
      const site = await project(db, 'twice');
      const item = { scope: 'item', projectKey: site.key, key: 'issue-2' } as const;
      const scope = { scope: 'project', projectKey: site.key } as const;
      const { hold: onItem } = await holdOn(store, item);
      const { hold: onProject } = await holdOn(store, scope);
      const receiptId = await fire(store, 'issue-2');
      const both = await prepare(store, receiptId, site);
      expect(both?.status === 'held' && both.holds.map(hold => hold.id).sort()).toEqual(
        [onItem.id, onProject.id].sort()
      );

      await store.withdrawHold(item);
      expect(await prepare(store, receiptId, site)).toEqual({
        status: 'held',
        holds: [onProject],
      });
      await store.withdrawHold(scope);
      expect(await prepare(store, receiptId, site)).toMatchObject({ status: 'admitted' });
    });
  });

  test('a queued start a hold keeps does not stall another project’s start behind it', async () => {
    await withStore(async (store, db) => {
      const archon = await project(db, 'archon');
      const sasha = await project(db, 'sasha');
      const holder = await start(store, sasha, 'holder');
      if (holder?.status !== 'admitted') throw new Error('Expected the holder admitted');
      const first = await start(store, archon, 'issue-1');
      const second = await start(store, sasha, 'review-1');
      expect([first?.status, second?.status]).toEqual(['queued', 'queued']);
      const scope = { scope: 'project', projectKey: archon.key } as const;
      await holdOn(store, scope);
      await store.claimPendingWorkflowRun(holder.runId);
      await store.completeWorkflowRun(holder.runId, { duration_ms: 1 });

      if (second?.status !== 'queued') throw new Error('Expected the second start queued');
      expect(await store.drainResourceStarts({ resource: 'pool', hostId: 'host' })).toMatchObject([
        { status: 'admitted', requestId: second.requestId },
      ]);
      expect(await store.listHeldStarts()).toMatchObject([
        { kind: 'queued', holds: [{ target: scope }] },
      ]);
      await store.withdrawHold(scope);
      expect(await store.listHeldStarts()).toMatchObject([{ kind: 'queued', holds: [] }]);
    });
  });

  test('a hand start, its slot and a failed run’s resume are held in a held project only', async () => {
    await withStore(async (store, db) => {
      const held = await project(db, 'held');
      const free = await project(db, 'free');
      const scope = { scope: 'project', projectKey: held.key } as const;
      const failed = await store.createWorkflowRun({
        workflow_name: 'hand',
        user_message: '',
        codebase_id: held.id,
      });
      await store.claimPendingWorkflowRun(failed.id);
      await store.failWorkflowRun(failed.id, 'boom');
      const paused = await store.createWorkflowRun({
        workflow_name: 'hand',
        user_message: '',
        codebase_id: held.id,
      });
      await store.claimPendingWorkflowRun(paused.id);
      await pauseAtAttention(store, paused.id, { pauseId: 'first' });
      const { hold } = await holdOn(store, scope);

      const handId = crypto.randomUUID();
      const hand = await store.createWorkflowRun({
        id: handId,
        workflow_name: 'hand',
        user_message: '',
        codebase_id: held.id,
      });
      const refused = await store.claimPendingWorkflowRun(hand.id).catch((e: unknown) => e);
      expect(refused).toBeInstanceOf(StartHeldError);
      expect((refused as StartHeldError).holds).toEqual([hold]);
      const slot = held.launch(handId);
      await expect(
        store.admitPendingRun({ resource: 'hand', capacity: 1, launch: slot })
      ).rejects.toBeInstanceOf(StartHeldError);
      await expect(store.resumeWorkflowRun(failed.id)).rejects.toBeInstanceOf(StartHeldError);
      // A paused run continuing is not a start.
      expect((await store.resumeWorkflowRun(paused.id)).status).toBe('running');

      const other = await store.createWorkflowRun({
        workflow_name: 'hand',
        user_message: '',
        codebase_id: free.id,
      });
      expect(await store.claimPendingWorkflowRun(other.id)).toMatchObject({ status: 'running' });

      await store.withdrawHold(scope);
      expect(
        await store.admitPendingRun({ resource: 'hand', capacity: 1, launch: slot })
      ).toBeNull();
      expect((await store.resumeWorkflowRun(failed.id)).status).toBe('running');
    });
  });

  test('an allow lets a project through the install hold, and ends with that hold', async () => {
    await withStore(async (store, db) => {
      const archon = await project(db, 'archon');
      const sasha = await project(db, 'sasha');
      const allowSasha = { scope: 'project', projectKey: sasha.key } as const;
      const { hold } = await holdOn(store, INSTALL);
      const { allows } = await store.allowHold({
        target: allowSasha,
        setBy: 'lead',
        reason: 'reviews',
      });
      expect(allows).toMatchObject([{ target: allowSasha, excepts: hold, reason: 'reviews' }]);

      expect(await start(store, sasha, 'review-1', 'a')).toMatchObject({ status: 'admitted' });
      expect(await start(store, archon, 'issue-1', 'b')).toEqual({ status: 'held', holds: [hold] });

      expect(await store.withdrawHold(INSTALL)).toMatchObject({ withdrawn: 'hold', hold, allows });
      expect((await store.listHolds()).allows).toEqual([]);
      // A new install hold is another hold: the allow of the old one does not carry over.
      const { hold: again } = await holdOn(store, INSTALL);
      expect(await start(store, sasha, 'review-2', 'c')).toEqual({
        status: 'held',
        holds: [again],
      });
    });
  });

  test('an item allowed through its project’s hold runs, with its members; the rest wait', async () => {
    await withStore(async (store, db) => {
      const site = await project(db, 'archon');
      const scope = { scope: 'project', projectKey: site.key } as const;
      const { hold } = await holdOn(store, scope);
      const allowed = { scope: 'item', projectKey: site.key, key: 'hotfix' } as const;
      await store.allowHold({ target: allowed, setBy: 'lead', reason: null });
      await store.recordItemLink({
        projectKey: site.key,
        fromKey: 'part',
        toKey: 'hotfix',
        kind: 'part_of',
        ...byCli,
      });

      expect(await start(store, site, 'hotfix', 'a')).toMatchObject({ status: 'admitted' });
      expect(await start(store, site, 'part', 'b')).toMatchObject({ status: 'admitted' });
      expect(await start(store, site, 'other', 'c')).toEqual({ status: 'held', holds: [hold] });

      // Withdrawing the allow holds the item again; withdrawing the hold would have ended the allow.
      expect(await store.withdrawHold(allowed)).toMatchObject({ withdrawn: 'allow' });
      expect(await start(store, site, 'hotfix', 'd')).toEqual({ status: 'held', holds: [hold] });
    });
  });

  test('a set id names one set of a hold, also when a hold set again has the same time', async () => {
    await withStore(async (store, db) => {
      const site = await project(db, 'sets');
      const allowSite = { scope: 'project', projectKey: site.key } as const;
      // One whole second, so both stores keep it exactly: the time cannot tell the sets apart.
      const tick = '2026-01-01 00:00:00';
      const atTick = () => db.query('UPDATE remote_agent_install_hold SET set_at = $1', [tick]);
      const mine = await holdOn(store, INSTALL, 'updater');
      await atTick();
      await store.allowHold({ target: allowSite, setBy: 'lead', reason: null });
      expect((await store.listHolds()).allows).toMatchObject([{ target: allowSite }]);
      // Withdrawn as an older binary withdraws it: the row goes, the allow stays behind.
      await db.query("DELETE FROM remote_agent_install_hold WHERE id = 'install'");
      const theirs = await holdOn(store, INSTALL, 'owner');
      await atTick();
      if (!mine.hold.setId || !theirs.hold.setId)
        throw new Error('an install hold was set without a set id');
      expect(theirs.hold.setId).not.toBe(mine.hold.setId);

      // The allow excepted the earlier set, so it does not open the one set again.
      expect((await store.listHolds()).allows).toEqual([]);
      const [held] = (await store.listHolds()).holds;
      expect(await store.withdrawHold(INSTALL, { setId: mine.hold.setId })).toEqual({
        withdrawn: null,
      });
      expect((await store.listHolds()).holds).toEqual([held]);
      expect(await store.withdrawHold(INSTALL, { setId: theirs.hold.setId })).toMatchObject({
        withdrawn: 'hold',
        hold: { setBy: 'owner' },
      });

      // A scoped hold's set id is its own id, new on each set.
      const scoped = await holdOn(store, allowSite);
      expect(scoped.hold.setId).toBe(scoped.hold.id);
      await store.withdrawHold(allowSite);
      const again = await holdOn(store, allowSite);
      expect(await store.withdrawHold(allowSite, { setId: scoped.hold.id })).toEqual({
        withdrawn: null,
      });
      expect(await store.withdrawHold(allowSite, { setId: again.hold.id })).toMatchObject({
        withdrawn: 'hold',
      });
    });
  });

  test('an allow an older binary wrote, with no set id, does not open an install hold this binary set', async () => {
    await withStore(async (store, db) => {
      const site = await project(db, 'legacy-allow');
      const tick = '2026-01-01 00:00:00';
      // Left behind by an older binary's withdrawal of an install hold set at `tick`.
      await db.query(
        `INSERT INTO remote_agent_hold_allows (id, scope, project_key, set_by, excepts_install_at)
           VALUES ($1, 'project', $2, 'lead', $3)`,
        [crypto.randomUUID(), site.key, tick]
      );
      await holdOn(store, INSTALL, 'owner');
      await db.query('UPDATE remote_agent_install_hold SET set_at = $1', [tick]);
      expect((await store.listHolds()).allows).toEqual([]);
      const [hold] = (await store.listHolds()).holds;
      expect(await start(store, site, 'issue-1', 'a')).toEqual({ status: 'held', holds: [hold] });
    });
  });

  test('an install hold an older binary set has no set id: a named withdrawal keeps it, an allow still counts', async () => {
    await withStore(async (store, db) => {
      const site = await project(db, 'older');
      const allowSite = { scope: 'project', projectKey: site.key } as const;
      await db.query(
        "INSERT INTO remote_agent_install_hold (id, set_by, reason) VALUES ('install', 'older', NULL)"
      );
      const { hold, alreadySet } = await holdOn(store, INSTALL);
      expect({ alreadySet, setId: hold.setId }).toEqual({ alreadySet: true, setId: null });
      const { allows } = await store.allowHold({ target: allowSite, setBy: 'lead', reason: null });
      expect(allows).toMatchObject([{ excepts: hold }]);
      expect((await store.listHolds()).allows).toHaveLength(1);
      expect(await store.withdrawHold(INSTALL, { setId: 'any' })).toEqual({ withdrawn: null });
      expect(await store.withdrawHold(INSTALL)).toMatchObject({ withdrawn: 'hold', hold });
    });
  });

  test('an allow needs a broader hold, and a scope is held or allowed, not both', async () => {
    await withStore(async (store, db) => {
      const site = await project(db, 'scopes');
      const scope = { scope: 'project', projectKey: site.key } as const;
      const item = { scope: 'item', projectKey: site.key, key: 'issue-1' } as const;
      const refusal = (call: Promise<unknown>) =>
        call.then(
          () => undefined,
          (error: unknown) => (error instanceof HoldRefusedError ? error.code : error)
        );
      expect(await refusal(store.allowHold({ target: scope, setBy: 'x', reason: null }))).toBe(
        'not_held'
      );
      // A hold on the item itself is not broader than the item.
      await holdOn(store, item);
      expect(await refusal(store.allowHold({ target: item, setBy: 'x', reason: null }))).toBe(
        'held'
      );
      await store.withdrawHold(item);
      await holdOn(store, scope);
      await store.allowHold({ target: item, setBy: 'x', reason: null });
      expect(await refusal(holdOn(store, item))).toBe('allowed');
      expect(await store.allowHold({ target: item, setBy: 'x', reason: null })).toMatchObject({
        alreadySet: true,
      });
      expect((await store.listHolds()).allows).toHaveLength(1);
    });
  });
}
