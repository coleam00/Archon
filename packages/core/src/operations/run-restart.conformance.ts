/**
 * The restart operation's conformance fixtures: every surface (core called directly, the CLI,
 * HTTP) runs them through its own transport, from `runOperatorConformance`, and must return
 * the same result, or the same refusal, for the same input. Each surface's `started` hook is the
 * conformance one: it prepares and admits the restart on the conformance host, and nothing
 * executes the admitted run.
 *
 * The runs are in a folder project of their own, read in place, so preparation needs no git.
 * The lanes a restart is handed (a base branch, a hand-off's copy or continuation) are proved
 * against real git by the CLI's `workflow-restart.integration.spec.ts`.
 */
import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { OPERATOR_START_BINDING_ID } from '@archon/workflows/schemas/resource-start';
import {
  CONTINUATION_MODES,
  readItemStopped,
  runInputsMetadata,
} from '@archon/workflows/schemas/run-metadata';
import { operatorStart } from '../workflows/operator-start';
import { RunActionForbiddenError } from './run-authorization';
import type { ConformanceHost, SurfaceOutcome } from './operation.conformance';
import type { RunAbandoned } from './run-operations';
import type { RunRestarted, RunRestartRefusal } from './run-restart-operation';

const PROBE = (name: string) => `name: ${name}
description: restart probe
inputs:
  note: { required: true }
  count: { required: true }
nodes:
  - id: hold
    wait: { attention: hold, form: approval }
`;

/** The restart operation's fixtures, over the install `host` opens. */
export function runRestartConformance(host: ConformanceHost): void {
  describe('run restart', () => {
    const { call } = host;

    let opened: Promise<{ codebaseId: string; source: string; userId: string }> | undefined;
    let workflows = 0;
    /**
     * A fresh workflow in the restart project's definitions source. Each restart is admitted
     * and left pending on its workflow's slot, so each case starts a workflow of its own.
     */
    async function newWorkflow(): Promise<{
      codebaseId: string;
      source: string;
      userId: string;
      workflow: string;
    }> {
      opened ??= (async () => {
        const project = join(host.home, 'restart-project');
        const source = join(host.home, 'restart-source');
        await mkdir(project, { recursive: true });
        await mkdir(join(source, '.archon', 'workflows'), { recursive: true });
        const { createCodebase } = await import('../db/codebases');
        const codebase = await createCodebase({
          name: 'restart-conformance',
          default_cwd: project,
          kind: 'folder',
        });
        const user = await host.users.findOrCreateUserByPlatformIdentity(
          'cli',
          'restart-conformance'
        );
        if (user === null) throw new Error('The restart user was not created.');
        return { codebaseId: codebase.id, source, userId: user.id };
      })();
      const project = await opened;
      workflows += 1;
      const workflow = `restart-${String(workflows)}`;
      await writeFile(
        join(project.source, '.archon', 'workflows', `${workflow}.yaml`),
        PROBE(workflow)
      );
      return { ...project, workflow };
    }

    /** A source record naming `root` as the directory the run read its definitions from. */
    const sourceRecord = (root: string) => ({
      workflow_source: {
        version: 1,
        root,
        origin: root,
        captured_at: '2026-01-01T00:00:00.000Z',
        digest: 'conformance',
        file_count: 1,
        byte_count: 1,
        definitions: { from: 'source', root },
      },
    });

    let items = 0;
    const newItem = (): string => {
      items += 1;
      return `restart-${String(items)}`;
    };

    /** A failed run of a fresh workflow, started by the restart user with `metadata`. */
    async function failedRun(
      fields: {
        item?: string;
        metadata?: Record<string, unknown>;
        status?: 'failed' | 'running';
      } = {}
    ) {
      const { codebaseId, source, userId, workflow } = await newWorkflow();
      const { id } = await host.store.createWorkflowRun({
        workflow_name: workflow,
        user_message: 'the message',
        codebase_id: codebaseId,
        origin: { userId },
        metadata: {
          ...sourceRecord(source),
          ...runInputsMetadata({ note: 'x', count: 7 }),
          ...fields.metadata,
        },
        ...(fields.item === undefined ? {} : { item_key: fields.item }),
      });
      await host.store.claimPendingWorkflowRun(id);
      if (fields.status !== 'running') await host.store.failWorkflowRun(id, 'failed');
      return { runId: id, workflow, source, codebaseId };
    }

    const statusOf = async (runId: string) => (await host.store.getWorkflowRun(runId))?.status;

    // The message is prose for whoever reads it, so only its presence is compared.
    const refused = (code: RunRestartRefusal['code'], fields: object = {}): SurfaceOutcome => ({
      ok: false,
      refusal: { code, message: expect.any(String), ...fields } as RunRestartRefusal,
    });

    /** The `refused` refusal `outcome` holds, or a failure. */
    const refusedRestart = (outcome: SurfaceOutcome) => {
      const refusal = outcome.ok ? undefined : (outcome.refusal as RunRestartRefusal);
      if (refusal?.code !== 'refused') throw new Error('The restart was not refused refused.');
      return refusal;
    };

    const restarted = (
      runId: string,
      workflowName: string,
      status: 'admitted' | 'queued' = 'admitted',
      alreadyRequested = false
    ): SurfaceOutcome => ({
      ok: true,
      result: {
        runs: [
          {
            runId,
            workflowName,
            startId: expect.any(String),
            receiptId: expect.any(String),
            status,
            newRunId: expect.any(String),
            start: expect.objectContaining({ outcome: 'matched' }),
            alreadyRequested,
          },
        ],
      },
    });

    /**
     * The new run a restart admitted, as its row and its start request read; then cancelled,
     * since nothing executes it and a pending run left behind holds the run slot the next
     * case's restart would queue behind.
     */
    async function admitted(outcome: SurfaceOutcome) {
      const result = outcome.ok ? (outcome.result as { runs: { newRunId: string }[] }) : undefined;
      const newRunId = result?.runs[0]?.newRunId ?? '';
      const run = await host.store.getWorkflowRun(newRunId);
      const request = await host.store.getResourceStartRequest(newRunId);
      if (run !== null) await host.store.cancelWorkflowRun(newRunId);
      return { run, launch: request?.launch, status: request?.status };
    }

    test('a failed run is started again from its record, recorded as replacing it', async () => {
      const item = newItem();
      const failed = await failedRun({ item });
      const before = await host.store.getWorkflowRun(failed.runId);
      const outcome = await call('runRestart', { run: failed.runId });
      expect(outcome).toEqual(restarted(failed.runId, failed.workflow));
      const { run, launch, status } = await admitted(outcome);
      expect(status).toBe('admitted');
      expect(run).toMatchObject({
        workflow_name: failed.workflow,
        user_message: 'the message',
        status: 'pending',
        adopted_from_run_id: failed.runId,
        item_id: before?.item_id,
        codebase_id: failed.codebaseId,
      });
      expect(run?.metadata).toMatchObject({
        continuation: { mode: 'supersede' },
        inputs: { note: 'x', count: '7' },
        inputs_values: { note: 'x', count: 7 },
        workflow_source: { definitions: { from: 'source', root: failed.source } },
      });
      expect(launch?.run.adopted_from_run_id).toBe(failed.runId);
      // The restart starts a new run; the stopped one keeps its status.
      expect(await statusOf(failed.runId)).toBe('failed');
    });

    /** Admit a run of another host's to the slot a restart of `failed` takes, `capacity` wide. */
    async function holdSlot(
      failed: { workflow: string; codebaseId: string },
      capacity: number
    ): Promise<string> {
      const holder = crypto.randomUUID();
      await host.store.admitResourceStart({
        // The workflow declares no resource, so its restart holds the one named after it.
        resource: failed.workflow,
        capacity,
        hostId: 'another-host',
        overlap: 'queue',
        launch: {
          version: 2,
          run: {
            id: holder,
            workflow_name: failed.workflow,
            codebase_id: failed.codebaseId,
            user_message: '',
            metadata: {},
            working_path: join(host.home, 'restart-holder'),
          },
          execution: {
            cwd: join(host.home, 'restart-holder'),
            conversationId: 'restart-holder',
            isolation: { kind: 'in-place' },
          },
        },
      });
      return holder;
    }

    test("a restart beside a running holder keeps the limit its resource's slot recorded", async () => {
      const failed = await failedRun();
      const holder = await holdSlot(failed, 3);
      const outcome = await call('runRestart', { run: failed.runId });
      const [slot] = await host.store.listResourceSlots({ resources: [failed.workflow] });
      expect((await admitted(outcome)).status).toBe('admitted');
      expect(slot?.limit).toBe(3);
      expect(slot?.holders.map(({ runId }) => runId)).toContain(holder);
      await host.store.cancelWorkflowRun(holder);
    });

    test('a restart behind a run that fills its slot is queued, with an id no run has yet', async () => {
      const failed = await failedRun();
      const holder = await holdSlot(failed, 1);
      const outcome = await call('runRestart', { run: failed.runId });
      expect(outcome).toEqual(restarted(failed.runId, failed.workflow, 'queued'));
      const queued = await admitted(outcome);
      expect(queued.run).toBeNull();
      expect(queued.status).toBe('queued');
      // Free the slot and admit the start, so neither is left for the next case.
      await host.store.cancelWorkflowRun(holder);
      await host.deps.drainQueuedStarts();
      expect((await admitted(outcome)).status).toBe('admitted');
    });

    /** The one run `outcome` says was restarted, or a failure. */
    const restartOf = (outcome: SurfaceOutcome) => {
      const [run] = outcome.ok ? (outcome.result as { runs: RunRestarted[] }).runs : [];
      if (run === undefined) throw new Error(`The restart was refused: ${JSON.stringify(outcome)}`);
      return run;
    };

    const queuedOn = async (resource: string) =>
      (await host.store.listResourceSlots({ resources: [resource] }))[0]?.queued.map(
        ({ requestId }) => requestId
      );

    test('a second restart answers with the first while it is queued and while its run is live, and one after a withdrawal starts anew', async () => {
      const failed = await failedRun();
      const holder = await holdSlot(failed, 1);
      const first = restartOf(await call('runRestart', { run: failed.runId }));
      const again = await call('runRestart', { run: failed.runId });
      expect(again).toEqual(restarted(failed.runId, failed.workflow, 'queued', true));
      expect(restartOf(again)).toMatchObject({
        newRunId: first.newRunId,
        receiptId: first.receiptId,
      });
      expect(await queuedOn(failed.workflow)).toEqual([first.newRunId ?? '']);

      expect(await call('startWithdraw', { start: first.newRunId ?? '' })).toMatchObject({
        ok: true,
      });
      const outcome = await call('runRestart', { run: failed.runId });
      expect(outcome).toEqual(restarted(failed.runId, failed.workflow, 'queued'));
      const second = restartOf(outcome);
      expect(second.newRunId).not.toBe(first.newRunId);
      expect(await queuedOn(failed.workflow)).toEqual([second.newRunId ?? '']);

      await host.store.cancelWorkflowRun(holder);
      await host.deps.drainQueuedStarts();
      const live = await call('runRestart', { run: failed.runId });
      expect(live).toEqual(restarted(failed.runId, failed.workflow, 'admitted', true));
      expect(restartOf(live)).toMatchObject({
        newRunId: second.newRunId,
        receiptId: second.receiptId,
      });
      expect(await queuedOn(failed.workflow)).toEqual([]);

      // Its run ended, so the run can be restarted again.
      expect((await admitted(live)).status).toBe('admitted');
      const last = await call('runRestart', { run: failed.runId });
      expect(last).toEqual(restarted(failed.runId, failed.workflow));
      await admitted(last);
    });

    /** Abandon failed run `runId`, and the one entry its result holds. */
    const abandonedOf = async (runId: string) => {
      const outcome = await call('runAbandon', { run: runId });
      const [run] = outcome.ok ? (outcome.result as { runs: RunAbandoned[] }).runs : [];
      if (run === undefined) throw new Error(`The abandon was refused: ${JSON.stringify(outcome)}`);
      return run;
    };

    test('abandoning a failed run whose restart is queued names it and the command that withdraws it', async () => {
      const failed = await failedRun();
      const holder = await holdSlot(failed, 1);
      const { newRunId, receiptId } = restartOf(await call('runRestart', { run: failed.runId }));
      const run = await abandonedOf(failed.runId);
      expect(run.openRestart).toEqual({
        startId: newRunId,
        receiptId,
        status: 'queued',
        runId: newRunId,
        withdrawCommand: `archon start withdraw --start ${String(newRunId)}`,
      });
      // A restart would only answer with the open one, so it is not offered.
      expect(run).not.toHaveProperty('restartCommand');
      expect(await statusOf(failed.runId)).toBe('cancelled');
      expect(await queuedOn(failed.workflow)).toEqual([newRunId ?? '']);

      const start = run.openRestart?.withdrawCommand?.split(' ').at(-1) ?? '';
      expect(await call('startWithdraw', { start })).toMatchObject({ ok: true });
      expect(await queuedOn(failed.workflow)).toEqual([]);
      await host.store.cancelWorkflowRun(holder);
      // The withdrawn start was the only one to use its captured source. End with a run that
      // links it, or the cleanup cases on this shared install list it as an orphan.
      await admitted(await call('runRestart', { run: failed.runId }));
    });

    test('abandoning a failed run whose restart is running names that run and leaves it running', async () => {
      const failed = await failedRun();
      const outcome = await call('runRestart', { run: failed.runId });
      const { newRunId, receiptId } = restartOf(outcome);
      await host.store.claimPendingWorkflowRun(newRunId ?? '');
      const run = await abandonedOf(failed.runId);
      expect(run.openRestart).toEqual({
        startId: newRunId,
        receiptId,
        status: 'admitted',
        runId: newRunId,
      });
      expect(run).not.toHaveProperty('restartCommand');
      expect((await admitted(outcome)).run?.status).toBe('running');
    });

    test('retrying a refused restart that a later one replaced is refused, names it, and starts nothing', async () => {
      const failed = await failedRun();
      const definition = join(failed.source, '.archon', 'workflows', `${failed.workflow}.yaml`);
      await rm(definition);
      const { receiptId } = refusedRestart(await call('runRestart', { run: failed.runId }));
      await writeFile(definition, PROBE(failed.workflow));
      const outcome = await call('runRestart', { run: failed.runId });
      const { newRunId } = restartOf(outcome);
      expect(await call('startRetry', { start: receiptId })).toMatchObject({
        ok: false,
        refusal: {
          code: 'not_refused',
          message: expect.stringContaining(`later work replaced it: ${newRunId ?? ''}`),
        },
      });
      // The later restart is admitted at once, so a start the retry made would wait here.
      expect(await queuedOn(failed.workflow)).toEqual([]);
      await admitted(outcome);
    });

    test("a run's recorded config is replayed on its restart", async () => {
      const { sealWorkflowRunConfig } = await import('../config/run-config');
      const failed = await failedRun({
        metadata: {
          run_config: sealWorkflowRunConfig(
            { docsPath: 'restart-docs' },
            { kind: 'cli', label: 'restart.yaml' }
          ),
        },
      });
      const outcome = await call('runRestart', { run: failed.runId });
      expect(outcome).toEqual(restarted(failed.runId, failed.workflow));
      const { run } = await admitted(outcome);
      expect(run?.metadata.run_config).toMatchObject({
        source: { label: `run ${failed.runId} (restart.yaml)` },
        keys: ['docs.path'],
      });
    });

    test("an item's stopped run is restarted by its item, and again answers with that restart until its run ends", async () => {
      const item = newItem();
      const failed = await failedRun({ item });
      const holder = await holdSlot(failed, 1);
      const byItem = () => call('runRestart', { project: 'restart-conformance', item });
      const first = await byItem();
      expect(first).toEqual(restarted(failed.runId, failed.workflow, 'queued'));
      const { newRunId, receiptId } = restartOf(first);
      // Attention holds the stop back while the restart waits, and the new run then replaces it.
      const queued = await byItem();
      expect(queued).toEqual(restarted(failed.runId, failed.workflow, 'queued', true));
      expect(restartOf(queued)).toMatchObject({ newRunId, receiptId });
      await host.store.cancelWorkflowRun(holder);
      await host.deps.drainQueuedStarts();
      const live = await byItem();
      expect(live).toEqual(restarted(failed.runId, failed.workflow, 'admitted', true));
      expect(restartOf(live)).toMatchObject({ newRunId, receiptId });
      // The restart ended without an item's stop: nothing is left to restart by item.
      await host.store.claimPendingWorkflowRun(newRunId ?? '');
      await host.store.completeWorkflowRun(newRunId ?? '', { duration_ms: 1 });
      const none = await byItem();
      expect(none).toEqual(refused('no_run', { runs: expect.any(Array) }));
      expect(none.ok ? '' : none.refusal.message).toStartWith(
        `No run on item '${item}' is listed in attention as stopped, so there is nothing on it to act on.`
      );
    });

    /** Restart `item`, and expect that `repair` already does the work of failed run `runId` again. */
    const expectUnderRepair = async (item: string, runId: string, repair: object) => {
      const outcome = await call('runRestart', { project: 'restart-conformance', item });
      expect(outcome).toEqual(refused('under_repair', { repairs: [{ runId, repair }] }));
      // Restarting the failed run by its id would do the work twice.
      expect(JSON.stringify(outcome)).not.toContain('workflow restart');
    };

    test('restart by item names the superseding start that waits to be prepared, and restarts once it is withdrawn', async () => {
      const item = newItem();
      const failed = await failedRun({ item });
      const accepted = operatorStart({
        // No drain of this install prepares another host's start.
        hostId: 'another-host',
        runAsUserId: 'operator',
        cwd: join(host.home, 'restart-project'),
        discoveryCwd: undefined,
        workflowName: failed.workflow,
        inputs: {},
        isolation: { kind: 'in-place' },
        itemKey: item,
        checkoutFrom: undefined,
        checkoutPr: undefined,
        startOverrides: {
          continuation: { runId: failed.runId, mode: CONTINUATION_MODES.supersede },
        },
      });
      await host.store.acceptStartReceipt(accepted);
      const receiptId = accepted.receipt.id;
      const startId = (await host.store.getStartReceipt(receiptId))?.bindings[0]?.startId ?? '';
      await expectUnderRepair(item, failed.runId, {
        by: 'start',
        start: {
          startId,
          receiptId,
          status: 'pending',
          runId: null,
          withdrawCommand: `archon start withdraw --start ${startId}`,
        },
      });

      expect(await call('startWithdraw', { start: startId })).toMatchObject({ ok: true });
      const outcome = await call('runRestart', { project: 'restart-conformance', item });
      expect(outcome).toEqual(restarted(failed.runId, failed.workflow));
      await admitted(outcome);
    });

    test('restart by item names the superseding start that is queued, then its run once that is live', async () => {
      const item = newItem();
      const failed = await failedRun({ item });
      // A start by hand waits only on a slot its workflow names, and reads the project's own file.
      const workflows = join(host.home, 'restart-project', '.archon', 'workflows');
      await mkdir(workflows, { recursive: true });
      await writeFile(
        join(workflows, `${failed.workflow}.yaml`),
        `${PROBE(failed.workflow)}resource: ${failed.workflow}\n`
      );
      const holder = await holdSlot(failed, 1);
      const started = await call('runStart', {
        workflow: failed.workflow,
        project: 'restart-conformance',
        supersedes: failed.runId,
      });
      expect(started).toMatchObject({ ok: true, result: { status: 'queued' } });
      const { startId } = (started as { result: { startId: string } }).result;
      await expectUnderRepair(
        item,
        failed.runId,
        expect.objectContaining({
          by: 'start',
          start: expect.objectContaining({ startId, status: 'queued', runId: startId }),
        })
      );
      expect(await queuedOn(failed.workflow)).toEqual([startId]);

      await host.store.cancelWorkflowRun(holder);
      await host.deps.drainQueuedStarts();
      await expectUnderRepair(item, failed.runId, { by: 'run', runId: startId });
      await host.store.cancelWorkflowRun(startId);
    });

    test('an item with two stops listed is refused several_runs, without offering all', async () => {
      const item = newItem();
      // A step failed, and a run that only observes the item failed after it: attention lists
      // both, the step as the item's stop and the observer as a failed run.
      await failedRun({ item });
      await failedRun({ item, metadata: { observes_item: true } });
      const outcome = await call('runRestart', { project: 'restart-conformance', item });
      expect(outcome).toEqual(refused('several_runs', { runs: expect.any(Array) }));
      // Restart takes no `all`, so its refusal does not offer it.
      expect(outcome.ok ? '' : outcome.refusal.message).toBe(
        `2 runs on item '${item}' are listed in attention as stopped; name one by run id.`
      );
    });

    test.each([
      ['a step', undefined],
      ['a step that failed at launch', 'launch_failed'],
    ] as const)(
      'restart by item takes %s behind a later step, until that step completes',
      async (_kind, exitReason) => {
        const byItem = (item: string) =>
          call('runRestart', { project: 'restart-conformance', item });
        /** The failed run on a new item, and a later step on it that only started. */
        const behind = async () => {
          const item = newItem();
          const failed = await failedRun({ item, status: 'running' });
          await host.store.failWorkflowRun(failed.runId, 'failed', { exitReason });
          const { codebaseId, workflow } = await newWorkflow();
          const later = await host.store.createWorkflowRun({
            workflow_name: workflow,
            user_message: '',
            codebase_id: codebaseId,
            item_key: item,
          });
          await host.store.claimPendingWorkflowRun(later.id);
          return { item, failed, later };
        };
        const open = await behind();
        const outcome = await byItem(open.item);
        expect(outcome).toEqual(restarted(open.failed.runId, open.failed.workflow));
        await admitted(outcome);
        await host.store.cancelWorkflowRun(open.later.id);

        const ended = await behind();
        await host.store.completeWorkflowRun(ended.later.id, { duration_ms: 1 });
        expect(await byItem(ended.item)).toEqual(refused('no_run', { runs: expect.any(Array) }));
        expect(await statusOf(ended.failed.runId)).toBe('failed');
      }
    );

    test('a run that has not ended is refused not_terminal, and is unchanged', async () => {
      const { runId } = await failedRun({ status: 'running' });
      expect(await call('runRestart', { run: runId })).toEqual(refused('not_terminal'));
      expect(await statusOf(runId)).toBe('running');
    });

    test.each([
      ['a plain run, whose restart it names', {}, true],
      [
        "a run on a pull request's head, and names no restart",
        { pr_head: { pr: { number: 7 } } },
        false,
      ],
    ])('a sub-run is refused sub_run under %s', async (_, metadata, named) => {
      const parent = await failedRun({ metadata });
      const { codebaseId, workflow } = await newWorkflow();
      const { id } = await host.store.createWorkflowRun({
        workflow_name: workflow,
        user_message: '',
        codebase_id: codebaseId,
        parent_run_id: parent.runId,
      });
      await host.store.claimPendingWorkflowRun(id);
      await host.store.failWorkflowRun(id, 'failed');
      const answer = await call('runRestart', { run: id });
      expect(answer).toEqual(refused('sub_run'));
      expect(JSON.stringify(answer).includes('workflow restart')).toBe(named);
    });

    test("a record that cannot describe the run's start is refused with why", async () => {
      const prHead = await failedRun({ metadata: { pr_head: { pr: { number: 7 } } } });
      expect(await call('runRestart', { run: prHead.runId })).toEqual(refused('pr_head'));
      // A run no binding started is never restarted on the base branch either, and is told what works.
      const commented = await failedRun({
        metadata: {
          pr_head: { pr: { number: 7 } },
          resource_start: { receiptId: randomUUID(), bindingId: OPERATOR_START_BINDING_ID },
        },
      });
      const answer = await call('runRestart', { run: commented.runId });
      expect(answer).toEqual(refused('pr_head'));
      expect(JSON.stringify(answer)).toContain('with a new request on that pull request');
      expect(JSON.stringify(answer)).not.toContain('binding');
      const unreadable = await failedRun({ metadata: { workflow_source: 'not a record' } });
      expect(await call('runRestart', { run: unreadable.runId })).toEqual(
        refused('source_unreadable')
      );
      const missing = await failedRun({ metadata: sourceRecord(join(host.home, 'gone')) });
      expect(await call('runRestart', { run: missing.runId })).toEqual(refused('source_missing'));
    });

    test('a restart its preparation refuses is refused refused, naming its receipt and what failed', async () => {
      // The run's definitions source no longer holds its workflow.
      const item = newItem();
      const failed = await failedRun({
        item,
        metadata: sourceRecord(join(host.home, 'restart-project')),
      });
      const missing = expect.stringContaining(`'${failed.workflow}'`);
      const outcome = await call('runRestart', { run: failed.runId });
      expect(outcome).toEqual(
        refused('refused', {
          startId: expect.any(String),
          receiptId: expect.any(String),
          reason: missing,
          refusal: { reason: 'workflow_unknown', problem: missing },
        })
      );
      const first = refusedRestart(outcome);
      // The cause ends the message, so nothing appended can double its punctuation, and a
      // restart's cause names no binding: it has none.
      expect(first.message.endsWith(`The cause: ${first.reason}`)).toBe(true);
      expect(first.refusal?.problem).not.toContain('binding');
      // Attention shows it on the run's own stop, and not again as a refused start.
      expect(await refusalsOnStop(failed.runId)).toEqual([first.receiptId]);
      expect(await refusedRestartsOf(failed.runId)).toEqual([]);
      expect(await statusOf(failed.runId)).toBe('failed');

      // Refused again: the stop names the latest refusal only, and nothing is listed beside it.
      const again = refusedRestart(await call('runRestart', { run: failed.runId }));
      expect(again.receiptId).not.toBe(first.receiptId);
      expect(await refusalsOnStop(failed.runId)).toEqual([again.receiptId]);
      expect(await refusedRestartsOf(failed.runId)).toEqual([]);
    });

    /** The receipts of the refused starts the stop of `runId` shows in attention. */
    const refusalsOnStop = async (runId: string) =>
      (await host.store.listStoppedItemRuns()).flatMap(run =>
        'type' in run || run.id !== runId
          ? []
          : (readItemStopped(run.metadata)?.refused ?? []).map(entry => entry.receiptId)
      );

    /** The refused restarts of `runId` attention lists on their own. */
    const refusedRestartsOf = async (runId: string) =>
      (await host.store.listRefusedStarts()).filter(start => start.restartOf === runId);

    test('a caller the run refuses is refused not_permitted', async () => {
      const failed = await failedRun();
      const operations = host.deps.operations;
      const allowed = operations.assertRunActionAllowed;
      operations.assertRunActionAllowed = async () => {
        throw new RunActionForbiddenError('restart', 'someone-else');
      };
      try {
        expect(await call('runRestart', { run: failed.runId })).toEqual(refused('not_permitted'));
      } finally {
        operations.assertRunActionAllowed = allowed;
      }
      expect(await statusOf(failed.runId)).toBe('failed');
    });

    test('a target that names nothing, or an input that is no target, is refused', async () => {
      expect(await call('runRestart', { run: 'no-such-run' })).toEqual(refused('unknown_run'));
      expect(
        await call('runRestart', { project: 'restart-conformance', item: 'no-such-item' })
      ).toEqual(refused('unknown_item'));
      expect(
        await call('runRestart', { project: 'restart-conformance', item: 'x', all: true })
      ).toEqual(refused('input_invalid'));
    });
  });
}
