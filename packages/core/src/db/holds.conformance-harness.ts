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
import { unmetHoldItems } from '@archon/workflows/unmet-hold-items';
import {
  CONFORMANCE_CONVERSATION_ID,
  resourceStartFixtures,
  type WorkflowStoreHarness,
} from '@archon/workflows/store-conformance';
import type { IDatabase } from './adapters/types';
import { readHoldCover } from './holds';

type Harness = WorkflowStoreHarness & { db: IDatabase };
const byCli = { via: 'cli', by: null, byProof: null, fromRun: null } as const;
const INSTALL: SetTarget = { scope: 'install' };

/** A registered project: its key, and launches of starts in it. */
export async function project(db: IDatabase, name: string, cwd = `/holds/${name}`) {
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
/**
 * Opens the pool's connections. Without it the second of two calls made together connects only
 * after the first has committed, so they never meet and a missing lock goes unnoticed.
 */
const openConnections = (db: IDatabase) => Promise.all([1, 2, 3].map(() => db.query('SELECT 1')));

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

  /** A project with items, and the facts a condition is judged by. */
  const conditions = async (store: IWorkflowStore, db: IDatabase) => {
    const site = await project(db, 'conditions');
    const target = (key: string) =>
      ({ scope: 'item', projectKey: site.key, key }) as const satisfies SetTarget;
    const item = (key: string) => store.recordItemTitle({ projectKey: site.key, key, title: key });
    return {
      site,
      target,
      item,
      until: (key: string, awaitedKey: string) =>
        store.setCondition({
          target: target(key),
          until: { kind: 'item_landed', key: awaitedKey },
          setBy: 'stage',
          reason: null,
        }),
      merge: (key: string) =>
        store.recordItemMerge({
          projectKey: site.key,
          key,
          change: 'https://example.com/pull/1',
          commit: null,
          at: new Date().toISOString(),
          via: 'cli',
          fromRun: null,
        }),
      end: async (key: string) =>
        store.recordItemEnd({ itemId: (await item(key)).id, key, reason: 'dropped', ...byCli }),
      part: (from: string, to: string) =>
        store.recordItemLink({
          projectKey: site.key,
          fromKey: from,
          toKey: to,
          kind: 'part_of',
          ...byCli,
        }),
      rows: async () => (await db.query('SELECT id FROM remote_agent_until_holds')).rows.length,
      refusal: (call: Promise<unknown>) =>
        call.then(
          () => undefined,
          (error: unknown) => {
            if (error instanceof HoldRefusedError)
              return { code: error.code, message: error.message };
            throw error;
          }
        ),
    };
  };

  test('an item held until another lands starts nothing, and starts once every condition is met', async () => {
    await withStore(async (store, db) => {
      const { site, item, until, merge, target, rows } = await conditions(store, db);
      await item('b');
      await item('c');
      const { hold, alreadySet } = await until('a', 'b');
      expect(alreadySet).toBe(false);
      expect(hold).toMatchObject({
        target: { scope: 'item', item: { key: 'a' } },
        until: {
          kind: 'item_landed',
          item: { key: 'b' },
          read: { answer: 'not_yet', why: 'b is open' },
        },
      });
      expect(await until('a', 'b')).toMatchObject({ hold: { id: hold.id }, alreadySet: true });
      const { hold: other } = await until('a', 'c');

      const receipt = await fire(store, 'a');
      expect(await prepare(store, receipt, site)).toMatchObject({
        status: 'held',
        // Set within one second, so their order is not fixed.
        holds: expect.arrayContaining([
          expect.objectContaining({ id: hold.id }),
          expect.objectContaining({ id: other.id }),
        ]),
      });
      await merge('b');
      expect(await prepare(store, receipt, site)).toMatchObject({
        status: 'held',
        holds: [{ until: { item: { key: 'c' } } }],
      });
      expect((await store.liftMetHolds()).map(lifted => lifted.id)).toEqual([hold.id]);
      await merge('c');
      expect(await store.holdsKeeping({ projectKey: site.key, itemKey: 'a' })).toEqual([]);
      expect(await prepare(store, receipt, site)).toMatchObject({ status: 'admitted' });

      // The landing is recorded again and two passes look at once: the condition goes once.
      await merge('c');
      await openConnections(db);
      const lifted = await Promise.all([store.liftMetHolds(), store.liftMetHolds()]);
      expect(lifted.flat()).toHaveLength(1);
      expect(await rows()).toBe(0);
      expect(await store.withdrawHold(target('a'))).toEqual({ withdrawn: null });
    });
  });

  test('a condition on an item that has landed keeps nothing and is not stored', async () => {
    await withStore(async (store, db) => {
      const { site, item, until, merge, rows } = await conditions(store, db);
      await item('b');
      await merge('b');
      expect(await until('a', 'b')).toMatchObject({
        hold: { until: { read: { answer: 'met', why: 'b has landed' } } },
        alreadySet: false,
      });
      expect(await rows()).toBe(0);
      expect(await start(store, site, 'a')).toMatchObject({ status: 'admitted' });
    });
  });

  test('a condition and a person’s hold are apart: each keeps the item without the other', async () => {
    await withStore(async (store, db) => {
      const { site, item, until, merge, target } = await conditions(store, db);
      await item('b');
      const { hold: condition } = await until('a', 'b');
      const { hold: own, alreadySet } = await holdOn(store, target('a'));
      expect({ alreadySet, until: own.until }).toEqual({ alreadySet: false, until: null });
      const keeping = async () =>
        (await store.holdsKeeping({ projectKey: site.key, itemKey: 'a' })).map(hold => hold.id);
      expect((await keeping()).sort()).toEqual([condition.id, own.id].sort());

      // Without a set id only the person's hold goes.
      expect(await store.withdrawHold(target('a'))).toMatchObject({ hold: { id: own.id } });
      expect(await keeping()).toEqual([condition.id]);
      expect(await store.withdrawHold(target('a'))).toEqual({ withdrawn: null });
      expect(await keeping()).toEqual([condition.id]);

      const { hold: again } = await holdOn(store, target('a'));
      await merge('b');
      await store.liftMetHolds();
      expect(await keeping()).toEqual([again.id]);
      await store.withdrawHold(target('a'));

      await item('c');
      const { hold: second } = await until('a', 'c');
      expect(await store.withdrawHold(target('a'), { setId: String(second.setId) })).toMatchObject({
        withdrawn: 'hold',
        hold: { id: second.id },
      });
      expect(await start(store, site, 'a')).toMatchObject({ status: 'admitted' });
    });
  });

  test('items made to wait on each other are refused by name, and nothing is stored', async () => {
    await withStore(async (store, db) => {
      const { item, until, part, rows, refusal } = await conditions(store, db);
      expect(await refusal(until('a', 'typo'))).toMatchObject({ code: 'unknown_item' });
      for (const key of ['a', 'b', 'c', 'x1', 'x2']) await item(key);
      await until('b', 'c');
      await until('c', 'a');
      await part('m', 'o');
      const loops: [string, string, string][] = [
        ['a', 'a', 'a waits for a'],
        ['a', 'c', 'c waits for a, which waits for c'],
        ['a', 'b', 'b waits for c, which waits for a, which waits for b'],
        ['o', 'm', 'm waits, as part of o, for m'],
        ['m', 'o', 'o waits for its part m, which waits for o'],
      ];
      for (const [held, awaited, chain] of loops)
        expect(await refusal(until(held, awaited))).toMatchObject({
          code: 'waits_on_itself',
          message: expect.stringContaining(chain),
        });
      expect(await rows()).toBe(2);

      // Set at the same time, one of two opposite conditions wins; the other sees it.
      await openConnections(db);
      const set = await Promise.all([refusal(until('x1', 'x2')), refusal(until('x2', 'x1'))]);
      expect(set.map(found => found?.code).sort()).toEqual(['waits_on_itself', undefined]);
      expect(await rows()).toBe(3);
    });
  });

  test('a condition that can no longer be met is asked about until its facts change', async () => {
    await withStore(async (store, db) => {
      const { site, item, until, end, part } = await conditions(store, db);
      const asked = async () => (await unmetHoldItems(store)).map(({ why }) => why);
      await item('b');
      await until('a', 'b');
      expect(await asked()).toEqual([]);
      await end('b');
      expect(await asked()).toEqual(['b ended without a merge']);
      // Two reads of the same facts are equal, so a watch reports the item once.
      expect(await unmetHoldItems(store)).toEqual(await unmetHoldItems(store));
      expect((await unmetHoldItems(store))[0]).toMatchObject({
        kind: 'unmet_hold',
        item: { key: 'a' },
        until: { kind: 'item_landed', item: { key: 'b' } },
      });
      expect(await store.liftMetHolds()).toEqual([]);

      // Work on the awaited item opens its end again, and the held item still waits.
      expect(await start(store, site, 'b', 'b')).toMatchObject({ status: 'admitted' });
      expect(await asked()).toEqual([]);
      expect(await start(store, site, 'a')).toMatchObject({ status: 'held' });

      // A link recorded after the condition closes a loop: b is now done only through a.
      const { link } = await part('a', 'b');
      expect(await asked()).toEqual(['b waits for its part a, which waits for b']);
      await store.withdrawItemLink({ linkId: link.id, ...byCli });
      expect(await asked()).toEqual([]);

      // Nothing more is waited for on an item that is closed itself.
      await item('d');
      await until('c', 'd');
      await end('d');
      expect(await asked()).toEqual(['d ended without a merge']);
      await end('c');
      expect(await asked()).toEqual([]);
    });
  });

  test('a condition this version cannot judge keeps the item, and no pass removes it', async () => {
    await withStore(async (store, db) => {
      const { site, item } = await conditions(store, db);
      const { id } = await item('a');
      await db.query(
        `INSERT INTO remote_agent_until_holds (id, item_id, kind, set_by)
           VALUES ($1, $2, 'from_a_newer_version', 'x')`,
        [crypto.randomUUID(), id]
      );
      expect(await store.liftMetHolds()).toEqual([]);
      expect(await start(store, site, 'a')).toMatchObject({
        status: 'held',
        holds: [{ until: { kind: 'unreadable', read: { answer: 'not_yet' } } }],
      });
    });
  });

  test('no allow lets a member past its order’s condition, with a person’s hold there or not', async () => {
    await withStore(async (store, db) => {
      const { site, item, until, part, target, refusal } = await conditions(store, db);
      await item('b');
      await part('m', 'o');
      const { hold } = await until('o', 'b');
      expect(await start(store, site, 'm')).toMatchObject({
        status: 'held',
        holds: [{ id: hold.id }],
      });
      const allow = () => store.allowHold({ target: target('m'), setBy: 'x', reason: null });
      const refused = {
        code: 'conditional',
        message: expect.stringContaining(`--item o --set-id ${String(hold.setId)}`),
      };
      expect(await refusal(allow())).toMatchObject(refused);
      await holdOn(store, { scope: 'project', projectKey: site.key });
      expect(await refusal(allow())).toMatchObject(refused);
      expect((await store.listHolds()).allows).toEqual([]);
    });
  });

  test('a start off a condition’s chain costs no fact read, and conditions on one item share theirs', async () => {
    await withStore(async (store, db) => {
      const { site, item, until } = await conditions(store, db);
      const readsFor = async (itemKey: string): Promise<number> => {
        let reads = 0;
        const cover = await readHoldCover((sql, params) => {
          if (sql.includes('remote_agent_item_merges')) reads += 1;
          return db.query(sql, params);
        });
        await cover.keeping({ projectKey: site.key, itemKey });
        await cover.keeping({ projectKey: site.key, itemKey });
        return reads;
      };
      await item('b');
      await item('free');
      await until('a', 'b');
      await until('c', 'b');
      await until('c', 'free');
      expect(await readsFor('free')).toBe(0);
      expect(await readsFor('a')).toBe(1);
      expect(await readsFor('c')).toBe(2);
    });
  });
}
