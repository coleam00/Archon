/**
 * The run read's conformance fixtures: every surface (core called directly, the CLI, HTTP, the
 * chat tools, MCP) runs them through its own transport, from `runOperatorConformance`, and must
 * return the same document, or the same refusal, for the same input.
 */
import { beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { finishNodeExecution, startNodeExecution } from '@archon/workflows/node-execution';
import { serializeNodeStateRecord } from '@archon/workflows/node-record-serialization';
import type { RunDocument } from '@archon/workflows/run-document';
import type { RunSummary } from '@archon/workflows/run-summary';
import { ARCHON_BUILDS_METADATA_KEY } from '@archon/workflows/schemas/archon-builds';
import { CONTINUATION_GIVEN_UP_METADATA_KEY } from '@archon/workflows/schemas/continuation-give-up';
import { START_PROVIDERS_METADATA_KEY } from '@archon/workflows/schemas/prepared-launch';
import {
  CONTINUATION_METADATA_KEY,
  CONTINUATION_MODES,
  EXECUTION_OWNER_METADATA_KEY,
  WORKFLOW_SOURCE_METADATA_KEY,
} from '@archon/workflows/schemas/run-metadata';
import { RUN_GRAPH_METADATA_KEY } from '@archon/workflows/schemas/terminal-record';
import type { WorkflowWaitContext } from '@archon/workflows/schemas/workflow-run';
import type { IWorkflowStore } from '@archon/workflows/store';
import type { WaitingStartDocument } from '../workflows/waiting-start-read';
import { invokeOperation, type Refusal } from './operation';
import type { ConformanceHost, SurfaceOutcome } from './operation.conformance';
import { operatorOperations } from './operator-operations';
import { signedIn } from './operator-permissions.conformance';
import type { RunList } from '../workflows/run-list-read';

type NewRun = Parameters<IWorkflowStore['createWorkflowRun']>[0];

const PROJECT = 'got-runs';
const SLOTTED = 'get-slotted';
const HOUR = 3_600_000;
const ago = (hours: number): string => new Date(Date.now() - hours * HOUR).toISOString();

export function runGetConformance(host: ConformanceHost): void {
  describe('run get operation', () => {
    let projectId = '';
    let otherProjectId = '';

    beforeAll(async () => {
      const { createCodebase } = await import('../db/codebases');
      const dir = join(host.home, PROJECT);
      const workflows = join(dir, '.archon', 'workflows');
      await mkdir(workflows, { recursive: true });
      await writeFile(
        join(workflows, `${SLOTTED}.yaml`),
        `name: ${SLOTTED}\ndescription: start probe\nresource: get-slot\nnodes:\n  - id: hold\n    wait: { attention: hold, form: approval }\n`
      );
      const git = (...args: string[]) =>
        execFileSync('git', ['-C', dir, '-c', 'user.email=t@e.com', '-c', 'user.name=T', ...args]);
      git('init', '-q', '-b', 'main');
      git('add', '.');
      git('commit', '-q', '-m', 'probe');
      projectId = (await createCodebase({ name: PROJECT, default_cwd: dir })).id;
      const other = join(host.home, 'got-runs-elsewhere');
      await mkdir(other);
      otherProjectId = (await createCodebase({ name: 'got-runs-elsewhere', default_cwd: other }))
        .id;
    });

    async function running(input: Partial<NewRun> = {}, path?: string): Promise<string> {
      const run = await host.store.createWorkflowRun({
        workflow_name: 'build',
        user_message: 'Fix the login form\nIt fails.',
        codebase_id: projectId,
        ...input,
      });
      await host.store.claimPendingWorkflowRun(run.id, path);
      return run.id;
    }
    /** A run whose node `checks` failed, after `plan`, with `publish` never reached. */
    async function failed(input: Partial<NewRun> = {}, path?: string): Promise<string> {
      const id = await running(
        {
          ...input,
          metadata: {
            [RUN_GRAPH_METADATA_KEY]: { node_ids: ['plan', 'checks', 'publish'] },
            ...input.metadata,
          },
        },
        path
      );
      const end = (path: string, lifecycle: Parameters<typeof finishNodeExecution>[1]) =>
        host.store.persistWorkflowEvent(
          serializeNodeStateRecord(
            finishNodeExecution(
              startNodeExecution({
                runId: id,
                path,
                node: { id: path, kind: 'exec', runtime: 'sh', script: 'true' },
                invocation: { id: crypto.randomUUID(), startedAt: ago(0), loopPath: [] },
              }),
              lifecycle,
              { output: { text: `${path} output` } }
            )
          )
        );
      await end('plan', { status: 'completed' });
      await end('checks', { status: 'failed', error: 'The suite does not pass' });
      await host.store.failWorkflowRun(id, 'DAG failed at checks');
      return id;
    }
    async function pausedAt(wait: WorkflowWaitContext, input?: Partial<NewRun>): Promise<string> {
      const id = await running(input);
      await host.store.pauseWorkflowRunForWait(id, wait, {
        kind: 'started',
        stepName: wait.nodeId,
      });
      return id;
    }

    const runOf = (outcome: SurfaceOutcome): RunDocument => {
      if (!outcome.ok) throw new Error(outcome.refusal.message);
      return outcome.result as RunDocument;
    };
    const get = async (run: string, input: Record<string, unknown> = {}): Promise<RunDocument> =>
      runOf(await host.call('runGet', { run, ...input }));
    /** The one item the run needs, as `attentionGet` returns it for that run. */
    async function sameItemAsAttention(read: RunDocument): Promise<unknown> {
      expect(read.attentionItems).toHaveLength(1);
      const [item] = read.attentionItems ?? [];
      const got = await host.call('attentionGet', { ref: item?.ref });
      expect(got).toEqual({ ok: true, result: { item } });
      return item;
    }

    test('a run shows which steps an operator asked to do again, why, and who asked', async () => {
      const id = await failed();
      const request = {
        steps: ['checks'],
        reason: 'CI was flaky',
        requested: {
          at: ago(1),
          via: 'cli',
          by: { declared: 'ops' },
          byProof: 'declared' as const,
          fromRun: null,
        },
      };
      await host.store.resumeWorkflowRun(id, undefined, undefined, { request, steps: [] });
      expect((await get(id)).reruns).toEqual([request]);
    });

    test('a failed run names the step it failed at, why, and the steps it never reached', async () => {
      const read = await get(await failed({ metadata: { inputs: { issue: '12' } } }));
      expect(read).toMatchObject({
        kind: 'run',
        status: 'failed',
        message: 'Fix the login form\nIt fails.',
        inputs: { issue: '12' },
        firstFailedNode: 'checks',
        reason: [expect.stringContaining('The suite does not pass')],
        error: 'DAG failed at checks',
        result: { kind: 'none', reason: expect.any(String) },
        attentionItems: [],
        unread: [],
      });
      expect(read.nodes).toEqual([
        { nodeId: 'plan', state: 'completed' },
        expect.objectContaining({
          nodeId: 'checks',
          state: 'failed',
          error: 'The suite does not pass',
        }),
        { nodeId: 'publish', state: 'pending' },
      ]);
    });

    test('a failed run that cannot be resumed says why and how to go on, and no other run does', async () => {
      const refused = await failed();
      expect((await get(refused)).refusedResume).toEqual({
        lines: [
          'it cannot be resumed: it failed before its checkout was prepared',
          expect.stringContaining(`archon workflow restart --run ${refused}`),
          expect.stringContaining(`archon workflow abandon --run ${refused}`),
        ],
        restartable: true,
      });
      const completed = await running();
      await host.store.completeWorkflowRun(completed, { duration_ms: 1 });
      const checkout = join(host.home, 'failed-checkout');
      await mkdir(checkout);
      for (const id of [await failed({}, checkout), completed])
        expect(await get(id)).toMatchObject({ refusedResume: null, unread: [] });
    });

    test('verbose adds what each node gave, and throughput what the agents did', async () => {
      const id = await failed();
      const read = await get(id, { verbose: true, throughput: true });
      expect(read.nodes[0]).toMatchObject({
        nodeId: 'plan',
        output: 'plan output',
        execution: { path: 'plan' },
      });
      expect(read.nodes[0]).not.toHaveProperty('outputPreview');
      expect(read.throughput).toMatchObject({ runId: id, nodes: [] });
      expect(await get(id)).not.toHaveProperty('throughput');
    });

    test('every surface answers with the document core returns', async () => {
      const id = await failed();
      for (const input of [{ run: id }, { run: id, verbose: true, throughput: true }]) {
        const direct = await invokeOperation(
          operatorOperations.runGet,
          host.deps,
          input,
          { kind: 'operator' },
          'conformance'
        );
        expect(await host.call('runGet', input)).toEqual(JSON.parse(JSON.stringify(direct)));
      }
    });

    test('has the fields and values the run list gives the run', async () => {
      const shared = async (id: string): Promise<[RunSummary, Record<string, unknown>]> => {
        const list = await host.call('runList', { project: projectId, limit: 500 });
        if (!list.ok) throw new Error(list.refusal.message);
        const listed = (list.result as RunList).runs.find(run => run.id === id);
        if (listed === undefined) throw new Error(`the list has no run ${id}`);
        const read = (await get(id)) as unknown as Record<string, unknown>;
        return [listed, Object.fromEntries(Object.keys(listed).map(key => [key, read[key]]))];
      };
      const ended = await running({ item_key: 'got-item', metadata: { total_cost_usd: 1.5 } });
      await host.store.completeWorkflowRun(ended, { duration_ms: 1 });
      const [listed, read] = await shared(ended);
      const { coverage, ...spend } = read.spend as RunDocument['spend'];
      expect(coverage).toBeDefined();
      expect({ ...read, spend }).toEqual(listed);
      expect(listed.spend.usd).toBe(1.5);

      // Until it ends, the read adds up what was recorded; the list gives the stored total.
      const live = await running({ metadata: { total_cost_usd: 7 } });
      const [liveListed, { spend: recorded, ...liveRead }] = await shared(live);
      const { spend: stored, ...rest } = liveListed;
      expect(liveRead).toEqual(rest);
      expect(stored.usd).toBe(7);
      expect((recorded as RunDocument['spend']).usd).toBeNull();
    });

    test('says what a paused run waits for, with the ref that answers or signals it', async () => {
      const at = { owner: 'node', waitingSince: ago(1), pauseId: 'pause-1' } as const;
      const question = await get(
        await pausedAt({
          ...at,
          nodeId: 'review',
          kind: 'attention',
          form: 'approval',
          message: 'Ship it?',
        })
      );
      expect(question.waits).toEqual({
        on: {
          kind: 'question',
          node: 'review',
          since: at.waitingSince,
          deadline: null,
          answeredAt: null,
        },
        ref: null,
        capacity: null,
        resume: null,
      });
      const ask = await sameItemAsAttention(question);
      expect(ask).toMatchObject({ kind: 'ask' });
      const claimed = await host.call('attentionClaim', { ref: (ask as { ref: string }).ref });
      expect(claimed.ok).toBe(true);
      expect(await sameItemAsAttention(await get(question.id))).not.toEqual(ask);

      const until = new Date(Date.now() + HOUR).toISOString();
      const event = await get(
        await pausedAt({
          ...at,
          nodeId: 'checks',
          kind: 'event',
          event: 'checks.complete',
          resumeAt: until,
        })
      );
      expect(event.waits).toMatchObject({
        on: { kind: 'event', node: 'checks', event: 'checks.complete', until, signaledAt: null },
        ref: `${event.id}:pause-1`,
      });
      expect(event.attentionItems).toEqual([]);

      const limit = await get(
        await pausedAt({ ...at, nodeId: 'build', kind: 'quota', resumeAt: until })
      );
      expect(limit.waits).toMatchObject({
        on: { kind: 'usage_limit', node: 'build', until },
        ref: null,
      });

      const parent = await running();
      const child = await running({ parent_run_id: parent });
      await host.store.pauseWorkflowRunForWait(
        parent,
        {
          owner: 'node',
          nodeId: 'parts',
          kind: 'children',
          pauseId: 'pause-1',
          waitingSince: ago(1),
          childRunIds: [child],
        },
        { kind: 'started', stepName: 'parts' }
      );
      const onChild = await get(parent);
      expect(onChild.waits.on).toMatchObject({ kind: 'sub_runs', node: 'parts', runIds: [child] });
    });

    test('attentionItems is what attention says, where the row alone does not', async () => {
      const wait = {
        owner: 'node',
        nodeId: 'build',
        kind: 'quota',
        pauseId: 'pause-1',
        waitingSince: ago(2),
        resumeAt: ago(1),
      } as const;
      const givenUp = await pausedAt(wait);
      const { nodeId, resumeAt, pauseId } = wait;
      await host.store.updateWorkflowRun(givenUp, {
        metadata: {
          [CONTINUATION_GIVEN_UP_METADATA_KEY]: {
            reason: 'checkout_gone',
            at: ago(0.5),
            attempts: 1,
            path: '/tmp/removed',
            cursor: { kind: 'wait', nodeId, resumeAt, pauseId },
          },
        },
      });
      expect(await sameItemAsAttention(await get(givenUp))).toMatchObject({ kind: 'unreadable' });

      const lost = await running();
      const uid = process.getuid?.();
      await host.store.updateWorkflowRun(lost, {
        metadata: {
          [EXECUTION_OWNER_METADATA_KEY]: {
            host: hostname(),
            pid: 424242,
            ...(uid === undefined ? {} : { uid }),
          },
        },
      });
      const read = await get(lost);
      expect(read.owner).toBe('unreachable');
      expect(await sameItemAsAttention(read)).toMatchObject({ kind: 'owner_lost' });
    });

    test('links name every run that took this one over, in any project, newest first', async () => {
      const first = await failed();
      const elsewhere = await running({ codebase_id: otherProjectId, adopted_from_run_id: first });
      const replaced = await running({
        adopted_from_run_id: first,
        metadata: { [CONTINUATION_METADATA_KEY]: { mode: CONTINUATION_MODES.supersede } },
      });
      const { pool } = await import('../db/connection');
      await pool.query(
        "UPDATE remote_agent_workflow_runs SET started_at = '2026-01-02 03:04:05' WHERE id = $1",
        [elsewhere]
      );
      expect((await get(first)).links).toEqual({
        continues: null,
        continuedBy: [replaced, elsewhere],
        subRuns: [],
      });
      expect((await get(elsewhere)).links.continues).toBe(first);
    });

    test('a run names every run it started directly, whatever became of it, and not theirs', async () => {
      const parent = await running();
      const startedBy = (parentId: string, metadata: Record<string, unknown>) =>
        running({ parent_run_id: parentId, workflow_name: 'part', metadata });
      const item = (index: number) =>
        startedBy(parent, { parent_node_id: 'parts', child_index: index });
      const stillRuns = await item(1);
      const completed = await item(0);
      await host.store.completeWorkflowRun(completed, { duration_ms: 1 });
      const didFail = await startedBy(parent, { parent_node_id: 'check' });
      await host.store.failWorkflowRun(didFail, 'boom');
      const waiting = await startedBy(parent, { parent_node_id: 'review' });
      await host.store.pauseWorkflowRunForWait(
        waiting,
        {
          owner: 'node',
          nodeId: 'sleep',
          kind: 'time',
          pauseId: 'pause-1',
          waitingSince: ago(1),
          resumeAt: new Date(Date.now() + HOUR).toISOString(),
        },
        { kind: 'started', stepName: 'sleep' }
      );
      const below = await startedBy(completed, { parent_node_id: 'deeper' });
      const { pool } = await import('../db/connection');
      await pool.query(
        "UPDATE remote_agent_workflow_runs SET started_at = '2026-01-02 03:04:05' WHERE id IN ($1, $2)",
        [stillRuns, completed]
      );

      const { subRuns } = (await get(parent)).links;
      expect(subRuns?.slice(0, 2)).toEqual([
        { id: completed, workflow: 'part', status: 'completed', nodeId: 'parts', index: 0 },
        { id: stillRuns, workflow: 'part', status: 'running', nodeId: 'parts', index: 1 },
      ]);
      expect(subRuns).toHaveLength(4);
      expect(subRuns).toContainEqual({
        id: didFail,
        workflow: 'part',
        status: 'failed',
        nodeId: 'check',
        index: null,
      });
      expect(subRuns).toContainEqual({
        id: waiting,
        workflow: 'part',
        status: 'paused',
        nodeId: 'review',
        index: null,
      });
      expect((await get(completed)).links.subRuns).toEqual([
        { id: below, workflow: 'part', status: 'running', nodeId: 'deeper', index: null },
      ]);
    });

    test('the id of a queued start gives what it waits for, and the run once it began', async () => {
      const start = async (item: string): Promise<string> => {
        const started = await host.call('runStart', { workflow: SLOTTED, project: PROJECT, item });
        if (!started.ok) throw new Error(started.refusal.message);
        return (started.result as { runId: string }).runId;
      };
      const holder = await start('slot-a');
      const waiting = await start('slot-b');
      const read = await host.call('runGet', { run: waiting });
      if (!read.ok) throw new Error(read.refusal.message);
      expect(read.result as WaitingStartDocument).toMatchObject({
        kind: 'start',
        id: waiting,
        status: 'queued',
        workflow: SLOTTED,
        project: { id: projectId, name: PROJECT },
        resource: 'get-slot',
        slot: { limit: 1, holders: [{ runId: holder }] },
        blocker: { kind: 'run', id: holder, runStatus: 'pending' },
        holds: [],
        usageLimit: null,
        itemsLimit: null,
      });
      await host.store.cancelWorkflowRun(holder);
      await host.deps.drainQueuedStarts();
      expect(await get(waiting)).toMatchObject({ kind: 'run', id: waiting, status: 'pending' });
      await host.store.cancelWorkflowRun(waiting);
    });

    test('a start a usage limit holds names the provider, the reset and the run that waits', async () => {
      const resetAt = new Date(Date.now() + HOUR).toISOString();
      const limited = await running();
      await host.store.persistWorkflowEvent({
        workflow_run_id: limited,
        event_type: 'node_failed',
        step_name: 'build',
        data: { provider: 'claude' },
      });
      await host.store.pauseWorkflowRunForWait(
        limited,
        {
          owner: 'node',
          nodeId: 'build',
          kind: 'quota',
          pauseId: 'pause-1',
          waitingSince: ago(0),
          resumeAt: resetAt,
        },
        { kind: 'started', stepName: 'build' }
      );
      const runId = crypto.randomUUID();
      await host.store.admitResourceStart({
        resource: 'get-limited',
        capacity: 1,
        hostId: host.hostId,
        overlap: 'queue',
        launch: {
          version: 2,
          run: {
            id: runId,
            workflow_name: 'build',
            codebase_id: projectId,
            user_message: '',
            metadata: { [START_PROVIDERS_METADATA_KEY]: ['claude'] },
          },
          execution: {
            cwd: join(host.home, runId),
            conversationId: 'conformance',
            isolation: { kind: 'in-place' },
          },
        },
      });
      const read = await host.call('runGet', { run: runId });
      if (!read.ok) throw new Error(read.refusal.message);
      expect(read.result as WaitingStartDocument).toMatchObject({
        kind: 'start',
        id: runId,
        status: 'queued',
        usageLimit: { provider: 'claude', resetAt, runId: limited },
      });
      expect((await host.call('startWithdraw', { start: runId })).ok).toBe(true);
      await host.store.cancelWorkflowRun(limited);
    });

    test('an id that names no run is refused with the read that lists them, or how its start ended', async () => {
      expect(await host.call('runGet', { run: crypto.randomUUID() })).toEqual({
        ok: false,
        refusal: { code: 'unknown_run', message: expect.stringContaining('runList') },
      });
      const holder = await host.call('runStart', {
        workflow: SLOTTED,
        project: PROJECT,
        item: 'slot-c',
      });
      const queued = await host.call('runStart', {
        workflow: SLOTTED,
        project: PROJECT,
        item: 'slot-d',
      });
      const idOf = (outcome: SurfaceOutcome): string =>
        outcome.ok ? (outcome.result as { runId: string }).runId : '';
      const withdrawn = await host.call('startWithdraw', { start: idOf(queued) });
      expect(withdrawn.ok).toBe(true);
      expect(await host.call('runGet', { run: idOf(queued) })).toEqual({
        ok: false,
        refusal: {
          code: 'unknown_run',
          message: expect.stringContaining('withdrawn before it ran'),
          start: { status: 'withdrawn', receiptId: expect.any(String) },
        } as Refusal,
      });
      await host.store.cancelWorkflowRun(idOf(holder));
    });

    test('tells of each message sent to its steps: who sent it, its text and what became of it', async () => {
      const id = await running();
      const message = (messageId: string, text: string) => ({
        messageId,
        text,
        via: 'cli',
        by: { declared: 'alice' },
        byProof: 'declared' as const,
        fromRun: null,
      });
      const first = message('m1', 'Skip the slow suite.');
      const second = message('m2', 'Then stop.');
      const provider = 'codex';
      for (const data of [
        { ...first, state: 'requested' },
        { ...second, state: 'requested' },
        { ...first, state: 'delivered', provider },
        {
          ...second,
          state: 'not_delivered',
          provider,
          reason: 'provider_refused',
          error: 'no active turn',
        },
        { ...message('m3', 'Are you there?'), state: 'requested' },
      ])
        await host.store.persistWorkflowEvent({
          workflow_run_id: id,
          event_type: 'operator_message',
          step_name: 'group.review',
          data: { ...data, attemptId: 'attempt-1' },
        });
      const shown = {
        node: 'group.review',
        sentAt: expect.any(String),
        settledAt: expect.any(String),
        reason: null,
        error: null,
      };
      expect((await get(id)).operatorMessages).toEqual([
        { ...first, ...shown, state: 'delivered' },
        {
          ...second,
          ...shown,
          state: 'not_delivered',
          reason: 'provider_refused',
          error: 'no active turn',
        },
        { ...message('m3', 'Are you there?'), ...shown, state: 'requested', settledAt: null },
      ]);
    });

    test('a message the run ended without handing over was not delivered; one handed over stays delivered', async () => {
      const id = await running();
      const message = (messageId: string) => ({
        messageId,
        attemptId: 'attempt-1',
        text: 'Skip the slow suite.',
        via: 'cli',
        by: null,
        byProof: null,
        fromRun: null,
      });
      for (const data of [
        { ...message('m1'), state: 'requested' },
        { ...message('m1'), state: 'delivered', provider: 'codex' },
        { ...message('m2'), state: 'requested' },
      ])
        await host.store.persistWorkflowEvent({
          workflow_run_id: id,
          event_type: 'operator_message',
          step_name: 'review',
          data,
        });
      await host.store.cancelWorkflowRun(id);
      expect((await get(id)).operatorMessages).toMatchObject([
        { messageId: 'm1', state: 'delivered', reason: null },
        {
          messageId: 'm2',
          state: 'not_delivered',
          reason: 'run_ended',
          settledAt: expect.any(String),
        },
      ]);
    });

    test('names the Archons that ran it and its installed pack from the row alone', async () => {
      const id = await running();
      const start = { version: '0.1.0', at: ago(2), on: 'start' };
      const resume = { version: '0.2.0', commit: 'abc1234', at: ago(1), on: 'resume' };
      const gone = join(host.home, 'reclaimed-source');
      await host.store.updateWorkflowRun(id, {
        metadata: {
          [ARCHON_BUILDS_METADATA_KEY]: [start, resume],
          [WORKFLOW_SOURCE_METADATA_KEY]: {
            version: 1,
            root: gone,
            origin: gone,
            captured_at: ago(2),
            digest: 'd',
            file_count: 1,
            byte_count: 1,
            installed_pack: { key: 'acme.kit', id: 'acme/kit', commit: 'c'.repeat(40) },
          },
        },
      });
      expect(await get(id)).toMatchObject({
        archonBuilds: [{ ...start, commit: null }, resume],
        installedPack: { id: 'acme/kit', commit: 'c'.repeat(40), tag: null },
      });

      await host.store.updateWorkflowRun(id, {
        metadata: { [ARCHON_BUILDS_METADATA_KEY]: null, [WORKFLOW_SOURCE_METADATA_KEY]: null },
      });
      expect(await get(id)).toMatchObject({ archonBuilds: [], installedPack: null });
    });

    test('carries nothing of the stored row that the shape does not name', async () => {
      const { pool } = await import('../db/connection');
      const conversation = 'got-private-conversation';
      await pool.query(
        "INSERT INTO remote_agent_conversations (id, platform_type, platform_conversation_id) VALUES ($1, 'web', 'got-private-chat')",
        [conversation]
      );
      const user = await host.users.findOrCreateUserByPlatformIdentity('web', 'got-starter');
      const id = await running({
        origin: { conversationId: conversation, userId: user?.id },
        metadata: { run_config: { secret: 'got-metadata-marker' } },
      });
      const text = JSON.stringify(await get(id, { verbose: true }));
      for (const held of [conversation, 'got-private-chat', user?.id, 'got-metadata-marker'])
        expect(text).not.toContain(String(held));
    });

    if (host.signsIn)
      test("a member reads what an admin reads, and may not cancel another user's run", async () => {
        const other = await host.users.findOrCreateUserByPlatformIdentity('web', 'got-other');
        const theirs = await running({ origin: { userId: other?.id } });
        const member = await signedIn(host, 'member');
        const admin = await signedIn(host, 'admin');
        const asMember = await host.callAs(member, 'runGet', { run: theirs });
        expect(runOf(asMember).id).toBe(theirs);
        expect(asMember).toEqual(await host.callAs(admin, 'runGet', { run: theirs }));
        expect(await host.callAs(member, 'runCancel', { run: theirs })).toMatchObject({
          refusal: { code: 'not_permitted' },
        });
      });
  });
}
