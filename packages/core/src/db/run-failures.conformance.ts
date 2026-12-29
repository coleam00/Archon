/**
 * Conformance for failed runs that stopped no item, on the SQL stores: a run that observes its
 * item, or a top-level run on no item. Attention lists each as `run_failed` until something
 * closes it, and an item stands where its steps put it throughout. Runs follow each other at
 * once, so on SQLite they share one second.
 */
import { expect, test } from 'bun:test';
import {
  listAttentionQueue,
  readAttentionQueueItemByRef,
  type AttentionQueueItem,
} from '@archon/workflows/attention-queue';
import { watchAttentionQueue, type AttentionStreamLine } from '@archon/workflows/attention-watch';
import { readItemOfRun } from '@archon/workflows/item-read';
import { attentionItemWithoutRunLines } from '@archon/workflows/attention-text';
import { LAUNCH_FAILED_REASON } from '@archon/workflows/schemas/run-terminal-reason';
import {
  prHeadRunMetadataSchema,
  RESTART_BINDING_ID,
  RESTART_SOURCE_ACTOR,
} from '@archon/workflows/schemas/resource-start';
import { answerAttentionItem } from '../operations/attention-items';
import { watchSource } from '../operations/attention-queue';
import { deleteByAge, itemDeps, operator, type Harness } from './item-asks.conformance';
import { completeOnItem, createOnItem, failOnItem } from './item-stops.conformance';
import {
  CONFORMANCE_CODEBASE_ID,
  CONFORMANCE_CONVERSATION_ID,
  resourceStartFixtures,
} from '@archon/workflows/store-conformance';

/** Claim and fail the pending run `runId`. */
async function failObserving(
  { store }: Harness,
  runId: string,
  options?: Parameters<Harness['store']['failWorkflowRun']>[2]
): Promise<string> {
  await store.claimPendingWorkflowRun(runId);
  await store.failWorkflowRun(runId, 'the provider refused the request', options);
  return runId;
}

/** Fail a new run of `workflow` that observes item `key`. */
async function observe(harness: Harness, workflow = 'inspect', key = 'pr-7'): Promise<string> {
  return failObserving(harness, await createOnItem(harness, workflow, key, true));
}

/** A new top-level run of `workflow` on no item, in the conformance project or in none. */
async function createOffItem(
  { store }: Harness,
  workflow: string,
  project: 'conformance' | 'none' = 'conformance',
  parentRunId?: string
): Promise<string> {
  const run = await store.createWorkflowRun({
    workflow_name: workflow,
    user_message: '',
    ...(project === 'conformance' ? { codebase_id: CONFORMANCE_CODEBASE_ID } : {}),
    ...(parentRunId === undefined ? {} : { parent_run_id: parentRunId }),
  });
  return run.id;
}

async function listed(harness: Harness): Promise<AttentionQueueItem[]> {
  return (await listAttentionQueue(itemDeps(harness).queue)).flatMap(item =>
    'kind' in item ? [item] : []
  );
}

async function failures(harness: Harness): Promise<string[]> {
  return (await listed(harness)).flatMap(item =>
    item.kind === 'run_failed' ? [item.failedIn.runId] : []
  );
}

export function describeSqlRunFailureConformance(makeHarness: () => Promise<Harness>): void {
  const withHarness = (name: string, body: (harness: Harness) => Promise<void>): void => {
    test(name, async () => {
      const harness = await makeHarness();
      try {
        await body(harness);
      } finally {
        await harness.close();
      }
    });
  };

  withHarness('a failed observing run is listed and takes no answer', async harness => {
    const deps = itemDeps(harness);
    const failed = await observe(harness);
    const ref = `run-failed:${failed}`;
    const [item, ...others] = await listed(harness);
    expect(others).toEqual([]);
    expect(item).toMatchObject({
      kind: 'run_failed',
      ref,
      item: { key: 'pr-7' },
      pausedAt: expect.any(String),
      failedIn: { runId: failed, workflow: 'inspect' },
      failed: { error: 'the provider refused the request' },
    });
    expect(await readAttentionQueueItemByRef(deps.queue, ref)).toEqual({ kind: 'found', item });
    expect(
      await answerAttentionItem(deps, ref, { choose: ['again'] }, operator, 'cli')
    ).toMatchObject({ kind: 'takes_no_answer', item: { ref } });
  });

  withHarness('it neither moves its item nor hides a stop on it', async harness => {
    // At rest after a completed step, and stopped by a failed one.
    const rested = await completeOnItem(harness, 'deliver', 'landed', undefined, 'pr-1');
    const stopped = await failOnItem(harness, 'build', 'pr-2');
    const standing = async (runId: string) =>
      (await readItemOfRun(itemDeps(harness).queue, runId))?.standing;
    const before = [await standing(rested), await standing(stopped)];
    expect(before).toMatchObject([
      { state: 'resting', runId: rested },
      { state: 'failed', runId: stopped },
    ]);
    const onRested = await observe(harness, 'inspect', 'pr-1');
    const onStopped = await observe(harness, 'inspect', 'pr-2');
    expect(await failures(harness)).toEqual([onRested, onStopped]);
    expect([await standing(rested), await standing(stopped)]).toEqual(before);
    expect((await listed(harness)).map(item => item.ref)).toContain(`stopped:${stopped}`);
  });

  withHarness('only a later run of its own workflow on its item closes it', async harness => {
    const failed = await observe(harness);
    await observe(harness, 'inspect', 'pr-8');
    await createOnItem(harness, 'audit', 'pr-7', true);
    await createOnItem(harness, 'deliver');
    expect(await failures(harness)).toContain(failed);

    // The next run closes it from its creation on, and by completing lists nothing itself.
    const next = await createOnItem(harness, 'inspect', 'pr-7', true);
    expect(await failures(harness)).not.toContain(failed);
    await harness.store.claimPendingWorkflowRun(next);
    await harness.store.completeWorkflowRun(next, { duration_ms: 1 });
    expect(await failures(harness)).toHaveLength(1);

    // Deleting the run that closed it does not open it again, also beside a failed run whose
    // stored metadata does not parse (text on SQLite; PostgreSQL stores no such value).
    const { getDatabaseType } = await import('./connection');
    const broken = await failOnItem(harness, 'build', 'pr-9');
    const setMetadata = (metadata: string) =>
      harness.db.query('UPDATE remote_agent_workflow_runs SET metadata = $1 WHERE id = $2', [
        metadata,
        broken,
      ]);
    if (getDatabaseType() === 'sqlite') await setMetadata('{');
    await deleteByAge(harness, next);
    await setMetadata('{}');
    expect(await failures(harness)).not.toContain(failed);
    expect(await failures(harness)).toHaveLength(1);
  });

  withHarness(
    'a resume or an abandon closes it, and failing again lists it again',
    async harness => {
      const { store } = harness;
      const failed = await observe(harness);
      await store.resumeWorkflowRun(failed);
      expect(await failures(harness)).toEqual([]);
      await store.failWorkflowRun(failed, 'again');
      expect(await failures(harness)).toEqual([failed]);
      await store.cancelWorkflowRun(failed);
      expect(await failures(harness)).toEqual([]);
    }
  );

  withHarness('an item that is done lists none', async harness => {
    const failed = await observe(harness);
    const itemId = (await harness.store.getWorkflowRun(failed))?.item_id ?? '';
    expect(await failures(harness)).toEqual([failed]);
    await harness.store.recordItemEnd({
      itemId,
      key: 'pr-7',
      reason: 'Not needed.',
      via: 'cli',
      by: { declared: 'maintainer' },
      byProof: 'declared',
      fromRun: null,
    });
    expect(await failures(harness)).toEqual([]);
  });

  withHarness(
    'a launch failure is listed once whatever its item, until its own restart or abandon',
    async harness => {
      const { store } = harness;
      // As a bound start's launch fails: the pending run, with its error and stop reason.
      const launchFailed = async (workflow: string, key: string, observes: boolean) => {
        const id = await createOnItem(harness, workflow, key, observes);
        await store.failWorkflowRun(id, 'remote could not be read: /private/path', {
          pendingOnly: true,
          exitReason: 'launch_failed',
        });
        return id;
      };
      const observer = await launchFailed('landed', 'pr-7', true);
      const step = await launchFailed('discoveries', 'pr-7', false);
      // A launch failure is read from its stop reason: a step's carries no `run_failed` key, the
      // shape every launch failure written before this rule has.
      expect((await store.getWorkflowRun(step))?.metadata).not.toHaveProperty('run_failed');
      const onEnded = await launchFailed('landed', 'pr-8', true);
      const onOpen = await launchFailed('discoveries', 'pr-9', false);
      await failOnItem(harness, 'build', 'pr-10');
      const projectKey =
        (await readItemOfRun(itemDeps(harness).queue, observer))?.item.projectKey ?? '';
      for (const key of ['pr-7', 'pr-10'])
        await store.recordItemMerge({
          projectKey,
          key,
          change: `https://example.test/pull/${key}`,
          commit: null,
          at: new Date().toISOString(),
          via: 'cli',
          fromRun: null,
        });
      await store.recordItemEnd({
        itemId: (await store.getWorkflowRun(onEnded))?.item_id ?? '',
        key: 'pr-8',
        reason: 'Not needed.',
        via: 'cli',
        by: { declared: 'maintainer' },
        byProof: 'declared',
        fromRun: null,
      });
      const failedByRef = async () =>
        Object.fromEntries(
          (await listed(harness)).map(item => [
            item.ref,
            item.kind === 'run_failed' || item.kind === 'stopped' ? item.failed : item.kind,
          ])
        );
      // Each once, as run_failed, by its fixed reason; the ordinary failure on a merged item
      // stays hidden.
      const masked = { error: LAUNCH_FAILED_REASON, resumeRefusal: 'no_checkout' as const };
      expect(await failedByRef()).toEqual({
        [`run-failed:${observer}`]: masked,
        [`run-failed:${step}`]: masked,
        [`run-failed:${onEnded}`]: masked,
        [`run-failed:${onOpen}`]: masked,
      });
      // A run started on a pull request's head is started again from its binding: a restart from
      // its record is refused.
      await store.updateWorkflowRun(onOpen, {
        metadata: {
          // As a `checkout: pr-head` launch records it: it must read as a head.
          pr_head: prHeadRunMetadataSchema.parse({
            pr: { repo: { host: 'github.com', path: 'acme/web' }, number: 9 },
            commit: 'a'.repeat(40),
            ref: 'refs/pull/9/head',
          }),
        },
      });
      const restarts = Object.fromEntries(
        (await listed(harness)).flatMap(item =>
          item.kind === 'run_failed'
            ? [[item.failedIn.runId, [item.restart, item.failed.resumeRefusal]]]
            : []
        )
      );
      // Neither has a checkout to resume in: each failed before it was prepared.
      expect([restarts[step], restarts[onOpen]]).toEqual([
        ['record', 'no_checkout'],
        ['binding', 'no_checkout'],
      ]);
      // A step's launch failure names its restart and its dismissal.
      const [stepEntry] = (await listed(harness)).filter(item => item.ref === `run-failed:${step}`);
      if (stepEntry?.kind !== 'run_failed') throw new Error('Expected the step as run_failed');
      const lines = attentionItemWithoutRunLines(stepEntry).join('\n');
      expect(lines).toContain(`restart --run ${step}`);
      expect(lines).toContain(`abandon --run ${step}`);
      expect(lines).not.toContain('workflow resume');
      // A step of another workflow on the item closes neither.
      await createOnItem(harness, 'audit', 'pr-7');
      await createOnItem(harness, 'audit', 'pr-9');
      expect(Object.keys(await failedByRef()).sort()).toEqual(
        [observer, step, onEnded, onOpen].map(id => `run-failed:${id}`).sort()
      );
      // `workflow restart` starts a later run of the same workflow on the item; abandon cancels.
      await createOnItem(harness, 'landed', 'pr-7', true);
      const restart = await createOnItem(harness, 'discoveries', 'pr-7');
      await store.cancelWorkflowRun(onOpen);
      expect(await failedByRef()).toEqual({ [`run-failed:${onEnded}`]: masked });
      // Deleting the restart that closed it does not open it again.
      await store.cancelWorkflowRun(restart);
      await deleteByAge(harness, restart);
      expect(await failedByRef()).toEqual({ [`run-failed:${onEnded}`]: masked });
    }
  );

  withHarness(
    'a checkout_handoff launch failure whose source run ended before the merge leaves attention even when restarted after the merge, while a post-merge hand-off stays listed',
    async harness => {
      const { store } = harness;
      const mergeAt = new Date(Date.now() + 60_000);
      const preMergeSource = await createOnItem(harness, 'build', 'pr-11', false);
      const postMergeSource = await createOnItem(harness, 'post-build', 'pr-11', false);
      // Place preMergeSource strictly before mergeAt and postMergeSource strictly after mergeAt
      // so the test is independent of SQLite's 1-second timestamp granularity.
      await harness.db.query(
        "UPDATE remote_agent_workflow_runs SET status = 'completed', started_at = $1, completed_at = $2 WHERE id = $3",
        [
          new Date(mergeAt.getTime() - 180_000).toISOString(),
          new Date(mergeAt.getTime() - 120_000).toISOString(),
          preMergeSource,
        ]
      );
      await harness.db.query(
        "UPDATE remote_agent_workflow_runs SET status = 'completed', started_at = $1, completed_at = $2 WHERE id = $3",
        [
          new Date(mergeAt.getTime() + 60_000).toISOString(),
          new Date(mergeAt.getTime() + 120_000).toISOString(),
          postMergeSource,
        ]
      );

      // Restart started AFTER mergeAt carrying preMergeSource's hand-off: leaves attention.
      const restartAfterMerge = await createOnItem(harness, 'merge-watch', 'pr-11', false);
      await store.updateWorkflowRun(restartAfterMerge, {
        metadata: {
          checkout_handoff: {
            runId: preMergeSource,
            branch: 'feat/merged-outside',
            commit: 'a'.repeat(40),
            lane: 'continue',
          },
        },
      });
      await store.failWorkflowRun(
        restartAfterMerge,
        'neither its worktree nor its branch still exists',
        { pendingOnly: true, exitReason: 'launch_failed' }
      );
      await harness.db.query(
        'UPDATE remote_agent_workflow_runs SET started_at = $1 WHERE id = $2',
        [new Date(mergeAt.getTime() + 180_000).toISOString(), restartAfterMerge]
      );

      const postMergeNoHandoff = await createOnItem(harness, 'landed', 'pr-11', true);
      await store.failWorkflowRun(postMergeNoHandoff, 'remote could not be read', {
        pendingOnly: true,
        exitReason: 'launch_failed',
      });

      const postMergeHandoff = await createOnItem(harness, 'follow-up', 'pr-11', true);
      await store.updateWorkflowRun(postMergeHandoff, {
        metadata: {
          checkout_handoff: {
            runId: postMergeSource,
            branch: 'feat/post-merge',
            commit: 'a'.repeat(40),
            lane: 'continue',
          },
        },
      });
      await store.failWorkflowRun(postMergeHandoff, 'remote could not be read', {
        pendingOnly: true,
        exitReason: 'launch_failed',
      });

      const unreadableSource = await createOnItem(harness, 'orphan', 'pr-11', true);
      await store.updateWorkflowRun(unreadableSource, {
        metadata: {
          checkout_handoff: {
            runId: crypto.randomUUID(),
            branch: 'feat/merged-outside',
            commit: 'a'.repeat(40),
            lane: 'continue',
          },
        },
      });
      await store.failWorkflowRun(unreadableSource, 'remote could not be read', {
        pendingOnly: true,
        exitReason: 'launch_failed',
      });

      // Before the merge is recorded, all four launch failures are listed.
      expect((await failures(harness)).sort()).toEqual(
        [restartAfterMerge, postMergeNoHandoff, postMergeHandoff, unreadableSource].sort()
      );
      const projectKey =
        (await readItemOfRun(itemDeps(harness).queue, restartAfterMerge))?.item.projectKey ?? '';
      await store.recordItemMerge({
        projectKey,
        key: 'pr-11',
        change: 'https://example.test/pull/11',
        commit: 'b'.repeat(40),
        at: mergeAt.toISOString(),
        via: 'engine',
        fromRun: null,
      });
      // Once the merge is recorded, only the restart carrying a pre-merge hand-off leaves
      // attention; post-merge stages and unreadable hand-off sources stay listed.
      expect((await failures(harness)).sort()).toEqual(
        [postMergeNoHandoff, postMergeHandoff, unreadableSource].sort()
      );
    }
  );

  withHarness(
    'a checkout_handoff whose source run row cannot be read stays listed without failing the rest of attention',
    async harness => {
      const { store } = harness;
      const mergeAt = new Date(Date.now() + 60_000);
      const sourceRun = await createOnItem(harness, 'build', 'pr-12', false);
      await harness.db.query(
        "UPDATE remote_agent_workflow_runs SET status = 'completed', started_at = $1, completed_at = $2 WHERE id = $3",
        [
          new Date(mergeAt.getTime() - 180_000).toISOString(),
          new Date(mergeAt.getTime() - 120_000).toISOString(),
          sourceRun,
        ]
      );
      const handoffLaunchFailed = await createOnItem(harness, 'merge-watch', 'pr-12', false);
      await store.updateWorkflowRun(handoffLaunchFailed, {
        metadata: {
          checkout_handoff: {
            runId: sourceRun,
            branch: 'feat/merged-outside',
            commit: 'a'.repeat(40),
            lane: 'continue',
          },
        },
      });
      await store.failWorkflowRun(handoffLaunchFailed, 'branch no longer exists', {
        pendingOnly: true,
        exitReason: 'launch_failed',
      });
      const unrelated = await observe(harness, 'inspect', 'pr-13');

      const projectKey =
        (await readItemOfRun(itemDeps(harness).queue, handoffLaunchFailed))?.item.projectKey ?? '';
      await store.recordItemMerge({
        projectKey,
        key: 'pr-12',
        change: 'https://example.test/pull/12',
        commit: 'b'.repeat(40),
        at: mergeAt.toISOString(),
        via: 'engine',
        fromRun: null,
      });

      // Make the source run unreadable to this binary (unknown status) after the merge is recorded:
      // attention must keep both this launch failure and unrelated failures on other items listed.
      await harness.db.query(
        "UPDATE remote_agent_workflow_runs SET status = 'from_newer_binary' WHERE id = $1",
        [sourceRun]
      );
      expect((await failures(harness)).sort()).toEqual([handoffLaunchFailed, unrelated].sort());
    }
  );

  withHarness(
    'an entry names the restart its run is waiting for until that is withdrawn',
    async harness => {
      const { store } = harness;
      const failed = await failObserving(harness, await createOffItem(harness, 'inspect'));
      const entry = async () => {
        const [item] = await listed(harness);
        if (item?.kind !== 'run_failed') throw new Error('Expected the failed run as run_failed');
        return {
          openRestart: item.openRestart,
          text: attentionItemWithoutRunLines(item).join('\n'),
        };
      };
      const restart = `archon workflow restart --run ${failed}`;
      expect((await entry()).openRestart).toBeUndefined();
      expect((await entry()).text).toContain(restart);

      const receiptId = crypto.randomUUID();
      await store.acceptStartReceipt({
        receipt: {
          id: receiptId,
          sourceInstanceId: RESTART_SOURCE_ACTOR,
          deliveryId: null,
          contentDigest: receiptId,
          receivedAt: new Date().toISOString(),
          occurredAt: null,
          sourceActor: { source: RESTART_SOURCE_ACTOR, id: failed },
        },
        outcome: 'matched',
        bindings: [
          {
            bindingId: RESTART_BINDING_ID,
            bindingRevision: null,
            hostId: 'host',
            runAsUserId: 'operator',
            resource: 'resource',
            capacity: 1,
            overlap: 'queue',
            launch: {
              cwd: '/c',
              workflowName: 'inspect',
              inputs: {},
              isolation: { kind: 'in-place' },
            },
          },
        ],
      });
      const pending = await entry();
      expect(pending.openRestart).toEqual({
        receiptId,
        status: 'pending',
        runId: null,
        withdrawCommand: `archon trigger withdraw --request ${receiptId}`,
      });
      expect(pending.text).toContain(`archon trigger withdraw --request ${receiptId}`);

      const { launch, start } = resourceStartFixtures(
        CONFORMANCE_CODEBASE_ID,
        CONFORMANCE_CONVERSATION_ID
      );
      await store.admitResourceStart(start());
      const owner = { receiptId, bindingId: RESTART_BINDING_ID, ownerId: 'o' };
      await store.claimStartBindingPreparation(owner);
      const prepared = launch();
      await store.completeStartBindingPreparation({ ...owner, launch: prepared });
      const queued = await entry();
      expect(queued.openRestart).toEqual({
        receiptId,
        status: 'queued',
        runId: prepared.run.id,
        withdrawCommand: `archon trigger withdraw --request ${prepared.run.id}`,
      });
      expect(queued.text).toContain(`a restart of it is queued as ${prepared.run.id}`);
      expect(queued.text).toContain(`archon trigger withdraw --request ${prepared.run.id}`);
      expect(queued.text).toContain(`abandon --run ${failed}`);
      expect(queued.text).not.toContain(restart);
      expect(queued.text).not.toContain('workflow resume');

      await store.withdrawQueuedResourceStart(prepared.run.id);
      expect((await entry()).openRestart).toBeUndefined();
      expect((await entry()).text).toContain(restart);
    }
  );

  withHarness('a start refused in preflight is listed with its own message', async harness => {
    const id = await createOffItem(harness, 'inspect');
    const refusal = "Credential preflight failed for provider 'codex': not logged in";
    await harness.store.failWorkflowRun(id, refusal, {
      pendingOnly: true,
      exitReason: 'launch_failed',
      preflightRefusal: true,
    });
    const [item] = await listed(harness);
    if (item?.kind !== 'run_failed') throw new Error('Expected the refused run as run_failed');
    expect(item.failed).toEqual({ error: refusal, resumeRefusal: 'no_checkout' });
    // The lines the console's card and `workflow attention` print.
    expect(attentionItemWithoutRunLines(item).join('\n')).toContain(refusal);
  });

  withHarness('an abandoned launch failure on an item is its cancelled stop', async harness => {
    const { store } = harness;
    const id = await createOnItem(harness, 'discoveries', 'pr-9');
    await store.failWorkflowRun(id, 'remote could not be read', {
      pendingOnly: true,
      exitReason: 'launch_failed',
    });
    // While failed it is listed once, as a run failure and not also as a stop.
    expect((await listed(harness)).map(item => item.ref)).toEqual([`run-failed:${id}`]);
    await store.cancelWorkflowRun(id);
    expect(
      (await listed(harness)).map(item =>
        item.kind === 'stopped'
          ? { kind: item.kind, ref: item.ref, cancelled: item.cancelled }
          : item
      )
    ).toEqual([{ kind: 'stopped', ref: `stopped:${id}`, cancelled: true }]);
    expect((await readItemOfRun(itemDeps(harness).queue, id))?.standing).toMatchObject({
      state: 'stopped',
      runId: id,
    });
  });

  withHarness(
    'a run with no recorded fact, a scheduled resume or an unknown outcome is not listed',
    async harness => {
      const { store } = harness;
      const old = await observe(harness, 'inspect', 'pr-1');
      await store.updateWorkflowRun(old, { metadata: { run_failed: null } });
      const scheduled = await observe(harness, 'inspect', 'pr-2');
      const resumeAt = new Date(Date.now() + 60_000).toISOString();
      await store.updateWorkflowRun(scheduled, {
        metadata: {
          scheduled_resume: {
            reason: 'quota',
            attempt: 1,
            maxAttempts: 3,
            resumeAt,
            deadlineAt: resumeAt,
          },
        },
      });
      // It stays the stop it already was.
      const unknown = await failObserving(
        harness,
        await createOnItem(harness, 'inspect', 'pr-3', true),
        { exitReason: 'outcome_unknown' }
      );
      // Only `true` is the fact.
      const other = await observe(harness, 'inspect', 'pr-4');
      await store.updateWorkflowRun(other, { metadata: { run_failed: 'yes' } });
      expect((await listed(harness)).map(item => item.ref)).toEqual([`stopped:${unknown}`]);
    }
  );

  withHarness(
    'a watch shows the failure, keeps it open between sweeps and closes it once',
    async harness => {
      const lines: AttentionStreamLine[] = [];
      const reads: unknown[] = [];
      const source = watchSource(itemDeps(harness).queue);
      const watch = await watchAttentionQueue(
        harness.store,
        {
          ...source,
          itemsWithoutRun: async scope => {
            const read = (await source.itemsWithoutRun?.(scope)) ?? [];
            reads.push(scope);
            return read;
          },
        },
        line => {
          lines.push(line);
        },
        { scope: { kind: 'all' }, pollIntervalMs: 5 }
      );
      const until = async (done: () => boolean): Promise<void> => {
        for (let waited = 0; waited < 2000 && !done(); waited += 5) await Bun.sleep(5);
        expect(done()).toBe(true);
      };
      const about = (ref: string): string[] =>
        lines.flatMap(line =>
          (line.type === 'attention' && line.item.ref === ref) ||
          (line.type === 'resolved' && line.ref === ref)
            ? [line.type]
            : []
        );
      try {
        const failed = await observe(harness);
        const ref = `run-failed:${failed}`;
        await until(() => about(ref).length > 0);
        // A read after an unrelated write names the shown run, so it does not read the entry
        // as closed.
        const seen = reads.length;
        await harness.db.query(
          "INSERT INTO remote_agent_attention_claims (ref, by_declared, lease_ends_at) VALUES ('ask:unrelated', 'a', '2099-01-01T00:00:00.000Z')"
        );
        await until(() => reads.length >= seen + 1);
        expect(reads.at(-1)).toEqual({ shown: [failed], changed: [] });
        expect(about(ref)).toEqual(['attention']);
        await createOnItem(harness, 'inspect', 'pr-7', true);
        await until(() => about(ref).length > 1);
        expect(about(ref)).toEqual(['attention', 'resolved']);
      } finally {
        await watch.close();
      }
    }
  );

  withHarness('a failed top-level run on no item is listed with no item', async harness => {
    const failed = await failObserving(harness, await createOffItem(harness, 'nightly'));
    const [item, ...others] = await listed(harness);
    expect(others).toEqual([]);
    expect(item).toMatchObject({
      kind: 'run_failed',
      ref: `run-failed:${failed}`,
      failedIn: { runId: failed, workflow: 'nightly' },
      failed: { error: 'the provider refused the request' },
    });
    expect(item).not.toHaveProperty('item');
    // A child's failure is its parent's to tell.
    const parent = await createOffItem(harness, 'parent');
    await failObserving(harness, await createOffItem(harness, 'child', 'conformance', parent));
    expect(await failures(harness)).toEqual([failed]);
  });

  withHarness(
    'only a later top-level run of its workflow on no item in its project closes it',
    async harness => {
      const failed = await failObserving(harness, await createOffItem(harness, 'nightly'));
      // None of these is the same work: another workflow, a run on an item, another project,
      // a child run.
      await createOffItem(harness, 'weekly');
      await createOnItem(harness, 'nightly', 'pr-7');
      await createOffItem(harness, 'nightly', 'none');
      await createOffItem(harness, 'nightly', 'conformance', await createOffItem(harness, 'p'));
      expect(await failures(harness)).toContain(failed);

      const next = await createOffItem(harness, 'nightly');
      expect(await failures(harness)).not.toContain(failed);
      // Deleting the run that closed it does not open it again.
      await harness.store.cancelWorkflowRun(next);
      await deleteByAge(harness, next);
      expect(await failures(harness)).not.toContain(failed);
    }
  );

  withHarness('a run on no item closes by its resume or its abandon too', async harness => {
    const { store } = harness;
    const failed = await failObserving(harness, await createOffItem(harness, 'nightly', 'none'));
    expect(await failures(harness)).toEqual([failed]);
    await store.resumeWorkflowRun(failed);
    expect(await failures(harness)).toEqual([]);
    await store.failWorkflowRun(failed, 'again');
    expect(await failures(harness)).toEqual([failed]);
    await store.cancelWorkflowRun(failed);
    expect(await failures(harness)).toEqual([]);
  });
}
