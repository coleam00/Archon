// @archon-test-isolated
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { removeTempTree } from '@archon/paths/test-utils';
import type { CredentialStatus, MessageChunk } from '@archon/provider-contract';
import { getProviderCapabilities, providerRegistry } from '@archon/providers';
import { registerBuiltinProviders } from '@archon/providers/in-process';
import type { WorkflowDeps } from '@archon/workflows/deps';
import { attentionQueueItemsForRun } from '@archon/workflows/attention-queue';
import { InProcessWorkflowEngine } from '@archon/workflows/in-process-engine';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { executionClaim } from '@archon/workflows/store';
import { makeTestResolvedWorkflow } from '@archon/workflows/test-utils';
import { captureWorkflowSource } from '@archon/workflows/workflow-source';
import { closeDatabase, resetDatabase } from '../db/connection';
import { listWorkflowEvents } from '../db/workflow-events';
import type { OwnedRunHooks } from '../services/owned-run-hooks';
import { resumeWorkflowContinuation } from './continuation-host';
import { wakeDueWorkflowContinuations } from './continuation-resume';
import { HeadlessPlatform } from './headless-platform';
import type { WorkflowHost } from './host-store';
import { createWorkflowStore } from './store-adapter';

const originalHome = process.env.ARCHON_HOME;
const originalDatabaseUrl = process.env.DATABASE_URL;
let root: string;
let cwd: string;

const nodes = [
  { id: 'pause', wait: { duration_ms: 1 } },
  { id: 'implement', prompt: 'Implement it', depends_on: ['pause'] },
];
const workflow = makeTestResolvedWorkflow({ name: 'paused-work', nodes });

// The run records no project and no captured source, so its workflow is found only in its checkout.
beforeEach(async () => {
  registerBuiltinProviders();
  root = await mkdtemp(join(tmpdir(), 'archon-resume-ai-'));
  cwd = join(root, 'checkout');
  const workflows = join(cwd, '.archon', 'workflows');
  await mkdir(workflows, { recursive: true });
  await writeFile(
    join(workflows, 'paused-work.yaml'),
    JSON.stringify({ name: 'paused-work', description: 'paused work', nodes })
  );
  process.env.ARCHON_HOME = join(root, 'home');
  await mkdir(process.env.ARCHON_HOME);
  delete process.env.DATABASE_URL;
  resetDatabase();
});

afterEach(async () => {
  await closeDatabase();
  if (originalHome === undefined) delete process.env.ARCHON_HOME;
  else process.env.ARCHON_HOME = originalHome;
  if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = originalDatabaseUrl;
  await removeTempTree(root);
});

const CONNECTED: CredentialStatus = { state: 'not_checked', source: 'native' };
const MISSING: CredentialStatus = { state: 'not_connected', source: 'native' };

function harness() {
  // A run with no project reads no host record.
  const records = {} as WorkflowHost['records'];
  const world: {
    login: CredentialStatus;
    recordError?: string;
    turnFails: boolean;
    duringTurn?: () => Promise<void>;
  } = {
    login: CONNECTED,
    turnFails: false,
  };
  const store = createWorkflowStore();
  const deps: WorkflowDeps = {
    store,
    providers: providerRegistry,
    getAgentProvider: () => ({
      getType: () => 'claude',
      getCapabilities: () => getProviderCapabilities('claude'),
      checkCredential: async () => world.login,
      listModels: async () => ({ state: 'unsupported' as const }),
      sendQuery: async function* (): AsyncGenerator<MessageChunk> {
        await world.duringTurn?.();
        if (!world.turnFails) yield { type: 'agent_message_chunk', text: 'done' };
        yield {
          type: 'result',
          sessionId: 'session',
          ...(world.turnFails
            ? { isError: true, failure: { class: 'auth' as const, evidence: 'logged out' } }
            : {}),
        };
        yield { type: 'settled' };
      },
    }),
    readRecordedProviderDefaults: (_provider, defaults) => {
      if (world.recordError !== undefined) throw new Error(world.recordError);
      return defaults;
    },
    loadConfig: async () => ({
      assistant: 'claude',
      baseBranch: 'main',
      assistants: { claude: {}, codex: {} },
      commands: {},
      defaults: { loadDefaultCommands: false, loadDefaultWorkflows: false },
    }),
  };
  const engine = new InProcessWorkflowEngine(deps);
  const host = { deps: deps as WorkflowHost['deps'], engine, records };
  const resume = (run: WorkflowRun, cursor?: Parameters<typeof resumeWorkflowContinuation>[3]) =>
    resumeWorkflowContinuation(
      host,
      run.id,
      async () => ({ kind: 'ready', platform: new HeadlessPlatform(), conversationId: run.id }),
      cursor
    );
  const read = async (id: string): Promise<WorkflowRun> => {
    const run = await store.getWorkflowRun(id);
    if (run === null) throw new Error('run is gone');
    return run;
  };
  return {
    world,
    store,
    host,
    read,
    resume,
    /** A run paused at its wait, before its AI node. */
    paused: async (): Promise<WorkflowRun> => {
      const { workflowRunId } = await engine.submit({
        platform: new HeadlessPlatform(),
        conversationId: 'none',
        cwd,
        userMessage: 'goal',
        workflow,
      });
      if (!workflowRunId) throw new Error('submit created no run');
      return read(workflowRunId);
    },
    wake: (now: Date) => wakeDueWorkflowContinuations(store, now, resume),
    attention: (run: WorkflowRun) =>
      attentionQueueItemsForRun({ store, branchOf: async () => null }, run),
  };
}

const due = (minutes: number): Date => new Date(Date.now() + minutes * 60_000);

test.each([
  ['a missing login', { login: MISSING }, 'claude'],
  [
    'an unreadable AI configuration',
    { recordError: 'unknown effort' },
    'invalid provider defaults',
  ],
] as const)(
  'a wake pass leaves a paused run as it is for %s, shows why, and a later pass continues it',
  async (_case, broken, cause) => {
    const h = harness();
    const run = await h.paused();
    Object.assign(h.world, broken);
    const events = (await listWorkflowEvents(run.id)).length;

    expect(await h.wake(due(1))).toMatchObject([
      { kind: 'ai_not_ready', message: expect.stringContaining(cause) },
    ]);
    const refused = await h.read(run.id);
    expect(refused.status).toBe('paused');
    expect(executionClaim(refused.metadata)).toBe(executionClaim(run.metadata));
    expect(refused.metadata.wait).toMatchObject({ nodeId: 'pause' });
    expect(await listWorkflowEvents(run.id)).toHaveLength(events);
    expect(await h.attention(refused)).toMatchObject([
      { kind: 'unreadable', reason: 'ai_not_ready', cause: expect.stringContaining(cause) },
    ]);

    Object.assign(h.world, { login: CONNECTED, recordError: undefined });
    const [outcome] = await h.wake(due(3));
    if (outcome?.kind !== 'accepted') throw new Error(`not accepted: ${String(outcome?.kind)}`);
    await outcome.settled;
    const finished = await h.read(run.id);
    expect(finished.status).toBe('completed');
    expect(await h.attention(finished)).toEqual([]);
  }
);

test('a resume by hand of a failed run with no login changes nothing, and works once it is back', async () => {
  const h = harness();
  h.world.turnFails = true;
  const first = await h.paused();
  const [outcome] = await h.wake(due(1));
  if (outcome?.kind !== 'accepted') throw new Error('not accepted');
  await outcome.settled;
  const failed = await h.read(first.id);
  expect(failed.status).toBe('failed');

  h.world.login = MISSING;
  expect(await h.resume(failed)).toMatchObject({
    kind: 'refused',
    refusal: { kind: 'ai_not_ready', message: expect.stringContaining('It stays failed.') },
  });
  expect(await h.read(failed.id)).toEqual(failed);

  // A check that could not decide does not refuse.
  h.world.login = { state: 'check_failed', source: 'native', evidence: 'timed out' };
  h.world.turnFails = false;
  const admission = await h.resume(failed);
  if (admission.kind !== 'accepted') throw new Error(`not accepted: ${admission.kind}`);
  expect((await admission.settled).success).toBe(true);
});

test('a process that executes one run guards it from before the claim until the execution ends', async () => {
  const h = harness();
  const run = await h.paused();
  const order: string[] = [];
  let claimed: (() => string | null | undefined) | undefined;
  const release = mock(() => void order.push('released'));
  const guardOwnedRun: NonNullable<OwnedRunHooks['guardOwnedRun']> = owned => {
    expect(owned.runId).toBe(run.id);
    expect(owned.getExecutionClaim()).toBeUndefined();
    expect(owned.liveOwner.isStopRequested()).toBe(false);
    claimed = owned.getExecutionClaim;
    order.push('guarded');
    return release;
  };
  const resume = (onAccepted?: () => Promise<void>) =>
    resumeWorkflowContinuation(
      h.host,
      run.id,
      async () => ({
        kind: 'ready',
        platform: new HeadlessPlatform(),
        conversationId: run.id,
        ...(onAccepted ? { onAccepted } : {}),
      }),
      onAccepted ? undefined : { kind: 'wait', nodeId: 'pause', resumeAt: 'another wait' },
      undefined,
      { guardOwnedRun }
    );

  // Refused by the store's claim: that wait is not the run's.
  expect((await resume()).kind).toBe('refused');
  expect(order).toEqual(['guarded', 'released']);

  order.length = 0;
  const turn = { started: Promise.withResolvers<void>(), finish: Promise.withResolvers<void>() };
  h.world.duringTurn = () => {
    turn.started.resolve();
    return turn.finish.promise;
  };
  // With a hook that runs on acceptance, the claim still reaches the guard.
  const admission = await resume(async () => void order.push('accepted'));
  if (admission.kind !== 'accepted') throw new Error(`not accepted: ${admission.kind}`);
  await turn.started.promise;
  expect(order).toEqual(['guarded', 'accepted']);
  turn.finish.resolve();
  await admission.settled;
  expect(order).toEqual(['guarded', 'accepted', 'released']);
  expect(claimed?.()).toBe(executionClaim((await h.read(run.id)).metadata));
  expect(release).toHaveBeenCalledTimes(2);
});

test('a run whose captured workflow this version no longer loads is refused for good, with the load error', async () => {
  const h = harness();
  const run = await h.paused();
  // What an upgrade past `loop_group:` leaves: an intact capture of a file that no longer loads.
  const source = join(root, 'older-source');
  await mkdir(join(source, '.archon', 'workflows'), { recursive: true });
  const loop_group = { max_iterations: 1, until_bash: 'true', nodes: [{ id: 'b', bash: 'true' }] };
  await writeFile(
    join(source, '.archon', 'workflows', 'paused-work.yaml'),
    JSON.stringify({
      name: 'paused-work',
      description: 'paused work',
      nodes: [...nodes, { id: 'rounds', loop_group }],
    })
  );
  const captureRoot = join(root, 'capture');
  const { manifest } = await captureWorkflowSource({ sourceRoot: source, captureRoot });
  await h.store.updateWorkflowRun(run.id, {
    metadata: { workflow_source: { ...manifest, root: captureRoot } },
  });

  const cause = expect.stringContaining("'loop_group' is now 'loop'");
  const needsAbandon = async (read: WorkflowRun): Promise<void> => {
    const [item] = await h.attention(read);
    expect(item).toMatchObject({ kind: 'unreadable', reason: 'workflow_not_loadable', cause });
    expect(item?.kind === 'unreadable' && item.moves?.map(({ action }) => action)).toEqual([
      'abandon',
    ]);
  };
  // Before anything tried to continue it.
  await needsAbandon(await h.read(run.id));
  for (const minutes of [1, 3, 5, 7])
    expect(await h.wake(due(minutes))).toMatchObject([
      { kind: 'workflow_not_loadable', message: cause },
    ]);
  const refused = await h.read(run.id);
  expect(refused.status).toBe('paused');
  // The recorded refusal is the load error, never that the intact source cannot be used.
  await needsAbandon(refused);
  expect(await h.resume(refused)).toMatchObject({
    kind: 'refused',
    refusal: { kind: 'workflow_not_loadable', message: cause },
  });
});
