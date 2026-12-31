import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, realpath, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import { resolveCheckoutPath } from '../checkout-path';
import { resourceStartFixtures } from '../resource-start-conformance';
import { CheckoutHeldError, ResumeCheckoutHeldError } from '../store/errors';
import { WorkflowNotResumableError } from '../store';
import { ADMISSION_CHECKOUT_GUARD_METADATA_KEY } from '../schemas/resource-start';
import type { WorkflowRun } from '../schemas/workflow-run';
import type { WorkflowStoreHarness } from '../store-conformance';
import { CONFORMANCE_CODEBASE_ID, CONFORMANCE_CONVERSATION_ID, pauseAtAttention } from './fixtures';

/** Who may work in a checkout (`decideCheckout`), decided by the claim and the resume. */
export function describeCheckoutConformance(getHarness: () => WorkflowStoreHarness): void {
  const { start } = resourceStartFixtures(CONFORMANCE_CODEBASE_ID, CONFORMANCE_CONVERSATION_ID);
  const readOnly = { mutatesCheckout: false };
  const create = (
    path: string,
    overrides: Partial<Parameters<WorkflowStoreHarness['store']['createWorkflowRun']>[0]> = {}
  ): Promise<WorkflowRun> =>
    getHarness().store.createWorkflowRun({
      workflow_name: 'checkout',
      user_message: '',
      working_path: path,
      ...overrides,
    });
  const running = async (...args: Parameters<typeof create>): Promise<WorkflowRun> => {
    const run = await create(...args);
    await getHarness().store.claimPendingWorkflowRun(run.id);
    return run;
  };
  const status = async (run: WorkflowRun) =>
    (await getHarness().store.getWorkflowRun(run.id))?.status;
  /** A bound start admitted onto `path` whose executor has not claimed it, ten minutes ago. */
  const admittedLongAgo = async (path: string): Promise<string> => {
    const { store, backdate } = getHarness();
    const intent = start('queue', 'host', 3, { cwd: path });
    intent.launch.run.working_path = path;
    await store.admitResourceStart(intent);
    await backdate(intent.launch.run.id, { started_at: new Date(Date.now() - 600_000) });
    return intent.launch.run.id;
  };

  test('two starts onto one checkout: one claim wins, the other is refused and stays pending', async () => {
    const { store } = getHarness();
    const runs = [await create('/checkout/race'), await create('/checkout/race')];
    const claims = await Promise.allSettled(runs.map(run => store.claimPendingWorkflowRun(run.id)));
    const refused = claims.findIndex(claim => claim.status === 'rejected');
    const [loser, winner] = [runs[refused], runs[1 - refused]];
    if (!loser || !winner) throw new Error('Expected exactly one refusal');
    expect(claims[refused]).toMatchObject({ reason: { holderRunId: winner.id } });
    expect([await status(winner), await status(loser)]).toEqual(['running', 'pending']);
  });

  test('a start queued for a checkout is listed with the run that holds it now, not the one it queued behind', async () => {
    const { store } = getHarness();
    const on = (mutates: boolean) => {
      const intent = start('queue', 'host', 5, { cwd: '/checkout/held-now' });
      intent.launch.run.working_path = '/checkout/held-now';
      intent.launch.run.metadata[ADMISSION_CHECKOUT_GUARD_METADATA_KEY] = mutates;
      return intent;
    };
    // The reader joins from another resource: on its own one it would wait for the writer too.
    const [writer, reader, queued] = [on(true), { ...on(false), resource: 'elsewhere' }, on(true)];
    const writerId = writer.launch.run.id;
    const readerId = reader.launch.run.id;
    const requestId = queued.launch.run.id;
    for (const intent of [writer, reader]) {
      expect(await store.admitResourceStart(intent)).toMatchObject({ status: 'admitted' });
      await store.claimPendingWorkflowRun(intent.launch.run.id, undefined, {
        mutatesCheckout: intent === writer,
      });
    }
    const queuedBehind = { status: 'queued', blocker: { kind: 'run', id: writerId } };
    expect(await store.admitResourceStart(queued)).toMatchObject(queuedBehind);
    const held = { requestId, resource: 'resource', holds: 'checkout' as const };
    expect(await store.listRunHeldStarts()).toEqual([{ ...held, runs: [writerId] }]);

    await store.completeWorkflowRun(writerId, { duration_ms: 1 });
    expect(await store.listRunHeldStarts()).toEqual([{ ...held, runs: [readerId] }]);
    expect(await store.getResourceStartRequest(requestId)).toMatchObject(queuedBehind);

    await store.completeWorkflowRun(readerId, { duration_ms: 1 });
    expect(await store.listRunHeldStarts()).toEqual([]);
  });

  test('the claim removes what the start recorded it waited for', async () => {
    const { store } = getHarness();
    const run = await create('/checkout/start-wait');
    const startWait = { kind: 'checkout', heldBy: 'holder', since: new Date().toISOString() };
    expect(await store.updateWorkflowRunMetadataIfPending(run.id, { start_wait: startWait })).toBe(
      true
    );
    expect((await store.getWorkflowRun(run.id))?.metadata).toMatchObject({ start_wait: startWait });
    expect((await store.claimPendingWorkflowRun(run.id))?.metadata).not.toHaveProperty(
      'start_wait'
    );
    expect((await store.getWorkflowRun(run.id))?.metadata).not.toHaveProperty('start_wait');
  });

  test('an admitted start holds its checkout at any age, and an unadmitted one never does', async () => {
    const { store, backdate } = getHarness();
    const abandoned = await create('/checkout/age');
    await backdate(abandoned.id, { started_at: new Date() });
    const admitted = await admittedLongAgo('/checkout/age');
    const later = await create('/checkout/age');
    await expect(store.claimPendingWorkflowRun(later.id)).rejects.toMatchObject({
      name: 'CheckoutHeldError',
      holderRunId: admitted,
    });
    await store.cancelWorkflowRun(admitted);
    expect((await store.claimPendingWorkflowRun(later.id))?.status).toBe('running');
  });

  test('a run that does not mutate its checkout joins one, and still keeps others out', async () => {
    const { store } = getHarness();
    const admitted = await admittedLongAgo('/checkout/read');
    const reader = await create('/checkout/read');
    expect((await store.claimPendingWorkflowRun(reader.id, undefined, readOnly))?.status).toBe(
      'running'
    );
    // Admission decided the first start before the reader joined; its claim does not again.
    expect((await store.claimPendingWorkflowRun(admitted))?.checkoutShared).toBe(true);
    await store.cancelWorkflowRun(admitted);
    const writer = await create('/checkout/read');
    await expect(store.claimPendingWorkflowRun(writer.id)).rejects.toBeInstanceOf(
      CheckoutHeldError
    );
  });

  test('a failed run whose checkout another run took is refused, stays failed and resumes later', async () => {
    const { store } = getHarness();
    const failed = await running('/checkout/resume');
    await store.failWorkflowRun(failed.id, 'failed');
    const holder = await running('/checkout/resume');
    for (const state of ['running', 'paused'] as const) {
      if (state === 'paused') await pauseAtAttention(store, holder.id);
      const refusal = await store.resumeWorkflowRun(failed.id).catch((error: unknown) => error);
      expect(refusal).toBeInstanceOf(ResumeCheckoutHeldError);
      expect(refusal).toMatchObject({ holderRunId: holder.id, status: 'failed' });
      expect(await status(failed)).toBe('failed');
      expect(await status(holder)).toBe(state);
    }
    await store.cancelWorkflowRun(holder.id);
    expect(await store.resumeWorkflowRun(failed.id)).toMatchObject({
      status: 'running',
      checkoutShared: false,
    });
  });

  test('an admitted start that recorded no checkout is placed by its claim', async () => {
    const { store } = getHarness();
    const admitted = async (branch: string) => {
      const { launch, ...intent } = start('queue', 'host', 3, {
        isolation: { kind: 'worktree', branch },
      });
      expect(await store.admitResourceStart({ ...intent, launch })).toMatchObject({
        status: 'admitted',
      });
      return launch.run.id;
    };
    const path = '/checkout/after-admission';
    const [first, second] = [await admitted('first'), await admitted('second')];
    const holder = await running(path);
    const before = await store.getWorkflowRun(first);
    await expect(store.claimPendingWorkflowRun(first, path)).rejects.toMatchObject({
      name: 'CheckoutHeldError',
      holderRunId: holder.id,
    });
    expect(await store.getWorkflowRun(first)).toEqual(before);
    await store.cancelWorkflowRun(holder.id);
    expect(await store.claimPendingWorkflowRun(first, path)).toMatchObject({
      status: 'running',
      working_path: path,
      checkoutShared: false,
    });
    await expect(store.claimPendingWorkflowRun(second, path)).rejects.toMatchObject({
      holderRunId: first,
    });
  });

  test('a pending run is claimed only in the checkout it recorded', async () => {
    const { store } = getHarness();
    const run = await create('/checkout/recorded');
    const before = await store.getWorkflowRun(run.id);
    for (const use of [undefined, readOnly])
      await expect(
        store.claimPendingWorkflowRun(run.id, '/checkout/elsewhere', use)
      ).rejects.toMatchObject({ name: 'CheckoutMovedError', runId: run.id });
    expect(await store.getWorkflowRun(run.id)).toEqual(before);
    expect((await store.claimPendingWorkflowRun(run.id, '/checkout/recorded'))?.status).toBe(
      'running'
    );
  });

  test('two spellings of one path are one checkout', async () => {
    const { store } = getHarness();
    for (const [recorded, spelled] of [
      ['/checkout/spelling', '/checkout/spelling/'],
      ['/checkout/spelled/.', '/checkout/spelled'],
    ] as const) {
      const failed = await running(recorded);
      await store.failWorkflowRun(failed.id, 'failed');
      const holder = await running(recorded);
      const heldBy = { holderRunId: holder.id };
      const next = await store.createWorkflowRun({ workflow_name: 'next', user_message: '' });
      await expect(store.claimPendingWorkflowRun(next.id, spelled)).rejects.toMatchObject(heldBy);
      await expect(
        store.resumeWorkflowRun(failed.id, undefined, { workingPath: spelled })
      ).rejects.toMatchObject(heldBy);
      const { launch } = start('queue', 'host', 1, { cwd: spelled });
      launch.run = { ...launch.run, id: next.id, working_path: spelled };
      expect(
        await store.admitPendingRun({ resource: 'spelling', capacity: 1, launch })
      ).toMatchObject({ id: holder.id, holds: 'checkout' });
    }
  });

  test('a directory reached through a link and by its real path is one checkout', async () => {
    const { store } = getHarness();
    const root = await realpath(await mkdtemp(join(tmpdir(), 'archon-checkout-link-')));
    try {
      const real = join(root, 'real');
      const link = join(root, 'link');
      await mkdir(real);
      // 'junction' is the Windows link type that needs no elevation; POSIX ignores it.
      await symlink(real, link, 'junction');
      const claimAt = async (run: WorkflowRun, cwd: string) => {
        const at = await resolveCheckoutPath(store, cwd);
        return store.claimPendingWorkflowRun(run.id, at.path, { spellings: at.spellings });
      };
      // A run recorded through the link, as an older binary wrote it, holds the directory
      // against a start by the real path; and a run at the real path against one by the link.
      for (const [recorded, other] of [
        [link, real],
        [real, link],
      ] as const) {
        const holder = await running(recorded);
        const next = await store.createWorkflowRun({ workflow_name: 'next', user_message: '' });
        await expect(claimAt(next, other)).rejects.toMatchObject({ holderRunId: holder.id });
        await store.failWorkflowRun(holder.id, 'done');
        await store.failWorkflowRun(next.id, 'done');
      }
      // A failed run recorded through the link resumes by the real path once nothing holds it,
      // and is held while another run works there.
      const failed = await running(link);
      await store.failWorkflowRun(failed.id, 'failed');
      const holder = await running(real);
      const at = await resolveCheckoutPath(store, real, link);
      const use = { workingPath: at.path, spellings: at.spellings };
      await expect(store.resumeWorkflowRun(failed.id, undefined, use)).rejects.toMatchObject({
        holderRunId: holder.id,
      });
      await store.failWorkflowRun(holder.id, 'done');
      expect((await store.resumeWorkflowRun(failed.id, undefined, use)).working_path).toBe(link);
    } finally {
      await removeTempTree(root);
    }
  });

  test('a resumed run that recorded no checkout is placed by the same rule, and is never moved', async () => {
    const { store } = getHarness();
    const unplaced = async (mode: 'failed' | 'paused' = 'failed') => {
      const run = await store.createWorkflowRun({ workflow_name: 'checkout', user_message: '' });
      if (mode === 'failed') await store.failWorkflowRun(run.id, 'setup failed');
      else {
        await store.claimPendingWorkflowRun(run.id);
        await pauseAtAttention(store, run.id);
      }
      return run;
    };
    const workingPath = '/checkout/placed';
    const [first, second, paused, reader] = [
      await unplaced(),
      await unplaced(),
      await unplaced('paused'),
      await unplaced(),
    ];
    expect(await store.resumeWorkflowRun(first.id, undefined, { workingPath })).toMatchObject({
      status: 'running',
      working_path: workingPath,
      checkoutShared: false,
    });
    expect((await store.getWorkflowRun(first.id))?.working_path).toBe(workingPath);
    for (const run of [second, paused]) {
      const before = await store.getWorkflowRun(run.id);
      await expect(
        store.resumeWorkflowRun(run.id, undefined, { workingPath })
      ).rejects.toMatchObject({ name: 'ResumeCheckoutHeldError', holderRunId: first.id });
      expect(await store.getWorkflowRun(run.id)).toEqual(before);
    }
    // The placed run now keeps a start out, and one that only reads still joins and is recorded.
    const start = await create(workingPath);
    await expect(store.claimPendingWorkflowRun(start.id)).rejects.toMatchObject({
      holderRunId: first.id,
    });
    expect(
      await store.resumeWorkflowRun(reader.id, undefined, { ...readOnly, workingPath })
    ).toMatchObject({ status: 'running', working_path: workingPath });

    await store.failWorkflowRun(first.id, 'failed');
    const before = await store.getWorkflowRun(first.id);
    await expect(
      store.resumeWorkflowRun(first.id, undefined, { workingPath: '/checkout/elsewhere' })
    ).rejects.toThrow('only in the checkout it recorded');
    expect(await store.getWorkflowRun(first.id)).toEqual(before);
  });

  test('a paused run keeps its checkout, so a run that joined it does not stop its resume', async () => {
    const { store } = getHarness();
    const paused = await running('/checkout/paused');
    await pauseAtAttention(store, paused.id);
    const reader = await create('/checkout/paused');
    await store.claimPendingWorkflowRun(reader.id, undefined, readOnly);
    expect((await store.resumeWorkflowRun(paused.id)).status).toBe('running');
  });

  test('a run tree shares its checkout along its line and within one fan-out, not across nodes', async () => {
    const { store } = getHarness();
    const path = '/checkout/tree';
    const parent = await running(path);
    const child = (node: string, index?: number) =>
      create(path, {
        parent_run_id: parent.id,
        metadata: {
          parent_node_id: node,
          ...(index === undefined ? {} : { child_index: index }),
        },
      });
    const first = await child('fan', 0);
    expect((await store.claimPendingWorkflowRun(first.id))?.checkoutShared).toBe(true);
    const sibling = await child('fan', 1);
    expect((await store.claimPendingWorkflowRun(sibling.id))?.status).toBe('running');
    const nephew = await create(path, {
      parent_run_id: sibling.id,
      metadata: { parent_node_id: 'leaf' },
    });
    expect((await store.claimPendingWorkflowRun(nephew.id))?.status).toBe('running');
    const other = await child('other');
    const refusal = await store.claimPendingWorkflowRun(other.id).catch((error: unknown) => error);
    if (!(refusal instanceof CheckoutHeldError)) throw new Error('Expected a held checkout');
    // Its parent is not what holds it out; the fan-out's runs are.
    expect([first.id, sibling.id, nephew.id]).toContain(refusal.holderRunId);
  });

  test('a cancelled fan-out child is not recovered onto a checkout another run took', async () => {
    const { store } = getHarness();
    const child = await running('/checkout/recover');
    await store.cancelFanOutRun(child.id, 'fan_out_orphan');
    const holder = await running('/checkout/recover');
    await expect(store.recoverCancelledFanOutRun(child.id)).rejects.toMatchObject({
      name: 'ResumeCheckoutHeldError',
      holderRunId: holder.id,
    });
    expect(await status(child)).toBe('cancelled');
    await store.cancelWorkflowRun(holder.id);
    expect((await store.recoverCancelledFanOutRun(child.id)).status).toBe('running');
  });

  test('a run that cannot resume says so, whoever holds its checkout', async () => {
    const { store } = getHarness();
    const completed = await running('/checkout/ended');
    await store.completeWorkflowRun(completed.id, { duration_ms: 1 });
    const cancelled = await running('/checkout/ended');
    await store.cancelWorkflowRun(cancelled.id);
    await running('/checkout/ended');
    for (const run of [completed, cancelled])
      await expect(store.resumeWorkflowRun(run.id)).rejects.toBeInstanceOf(
        WorkflowNotResumableError
      );
    for (const run of [completed, cancelled]) {
      const refusal = await store.recoverCancelledFanOutRun(run.id).catch((e: unknown) => e);
      expect(refusal).toBeInstanceOf(Error);
      expect(refusal).not.toBeInstanceOf(ResumeCheckoutHeldError);
    }
  });

  test('a sub-run takes a slot beside the runs it shares its checkout with, and no others', async () => {
    const { store } = getHarness();
    const path = '/checkout/slot';
    const takeSlot = (run: WorkflowRun) => {
      const { launch } = start('queue', 'host', 3, { cwd: path });
      launch.run = { ...launch.run, id: run.id, working_path: path };
      return store.admitPendingRun({ resource: 'sub-run', capacity: 3, launch });
    };
    const parent = await running(path);
    const child = (node: string, index?: number, parentId = parent.id) =>
      create(path, {
        parent_run_id: parentId,
        metadata: {
          parent_node_id: node,
          ...(index === undefined ? {} : { child_index: index }),
        },
      });
    const admitted = async (run: WorkflowRun) => {
      expect(await takeSlot(run)).toBeNull();
      expect((await store.claimPendingWorkflowRun(run.id))?.status).toBe('running');
    };
    const [first, second, third] = [
      await child('fan', 0),
      await child('fan', 1),
      await child('fan', 2),
    ];
    for (const run of [first, second, third]) await admitted(run);
    await store.cancelWorkflowRun(third.id);
    const grandchild = await child('leaf', undefined, first.id);
    await admitted(grandchild);
    for (const run of [grandchild, second]) await store.cancelWorkflowRun(run.id);
    // The parent holds the checkout first, and does not hide the run of another node behind it.
    const other = await child('other');
    expect(await takeSlot(other)).toEqual({ kind: 'run', id: first.id, holds: 'checkout' });
    expect(await status(other)).toBe('pending');
    await store.cancelWorkflowRun(first.id);
    expect(await takeSlot(other)).toBeNull();
  });

  test('runs that started at the same time: the one claimed first keeps the checkout', async () => {
    const { store, backdate } = getHarness();
    const [low, high] = [crypto.randomUUID(), crypto.randomUUID()].sort();
    const started_at = new Date(Date.now() - 60_000);
    for (const id of [low, high]) {
      await create('/checkout/tie', { id });
      await backdate(id, { started_at });
    }
    expect((await store.claimPendingWorkflowRun(high))?.status).toBe('running');
    await expect(store.claimPendingWorkflowRun(low)).rejects.toMatchObject({
      name: 'CheckoutHeldError',
      holderRunId: high,
    });
    expect((await store.getWorkflowRun(low))?.status).toBe('pending');
  });

  test('a start with a resource waits for a held checkout, also while a slot is free', async () => {
    const { store } = getHarness();
    const path = '/checkout/full';
    const takeSlot = (run: WorkflowRun, mutates = true) => {
      const { launch } = start('queue', 'host', 1, { cwd: path });
      launch.run = {
        ...launch.run,
        id: run.id,
        working_path: path,
        metadata: { [ADMISSION_CHECKOUT_GUARD_METADATA_KEY]: mutates },
      };
      return store.admitPendingRun({ resource: 'full', capacity: 1, launch });
    };
    // The holder works outside the resource, so the only slot is free.
    const holder = await running(path);
    const next = await create(path);
    expect(await takeSlot(next)).toEqual({ kind: 'run', id: holder.id, holds: 'checkout' });
    expect(await status(next)).toBe('pending');
    const reader = await create(path);
    expect(await takeSlot(reader, false)).toBeNull();
    for (const run of [reader, holder]) await store.cancelWorkflowRun(run.id);
    expect(await takeSlot(next)).toBeNull();
  });

  test('a failed run is refused its held checkout before its full slot', async () => {
    const { store } = getHarness();
    const path = '/checkout/resume-order';
    const slotted = async (cwd: string) => {
      const intent = start('queue', 'host', 1, { cwd });
      intent.launch.run.working_path = cwd;
      expect(await store.admitResourceStart(intent)).toMatchObject({ status: 'admitted' });
      await store.claimPendingWorkflowRun(intent.launch.run.id);
      return intent.launch.run.id;
    };
    const failed = await slotted(path);
    await store.failWorkflowRun(failed, 'failed');
    const slotHolder = await slotted('/checkout/resume-order-elsewhere');
    const checkoutHolder = await running(path);
    await expect(store.resumeWorkflowRun(failed)).rejects.toMatchObject({
      name: 'ResumeCheckoutHeldError',
      holderRunId: checkoutHolder.id,
    });
    await store.cancelWorkflowRun(checkoutHolder.id);
    await expect(store.resumeWorkflowRun(failed)).rejects.toMatchObject({
      name: 'WorkflowResourceBusyError',
      blocker: { kind: 'run', id: slotHolder },
    });
  });
}
