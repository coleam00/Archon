// @archon-test-isolated
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { removeTempTree } from '@archon/paths/test-utils';
import type { MessageChunk } from '@archon/provider-contract';
import { getProviderCapabilities, providerRegistry } from '@archon/providers';
import { registerBuiltinProviders } from '@archon/providers/in-process';
import type { IWorkflowPlatform, WorkflowDeps } from '@archon/workflows/deps';
import { attentionQueueItemsForRun } from '@archon/workflows/attention-queue';
import { InProcessWorkflowEngine } from '@archon/workflows/in-process-engine';
import { RUN_STOP_REASON_METADATA_KEY } from '@archon/workflows/schemas/workflow-run';
import { makeTestResolvedWorkflow } from '@archon/workflows/test-utils';
import { closeDatabase, getDatabase, resetDatabase } from '../db/connection';
import { wakeDueWorkflowContinuations } from './continuation-resume';
import { createWorkflowStore } from './store-adapter';
import { saveCredential, setDefault } from '../db/named-credentials';
import { listWorkflowEvents } from '../db/workflow-events';
import { deliverRunCredentials, selectRunCredential } from '../credentials/run-credentials';

const originalHome = process.env.ARCHON_HOME;
const originalDatabaseUrl = process.env.DATABASE_URL;
let root: string;
let conversationId: string;

beforeEach(async () => {
  registerBuiltinProviders();
  root = await mkdtemp(join(tmpdir(), 'archon-usage-limit-wait-'));
  process.env.ARCHON_HOME = root;
  delete process.env.DATABASE_URL;
  resetDatabase();
  conversationId = crypto.randomUUID();
  await getDatabase().query(
    `INSERT INTO remote_agent_conversations (id, platform_type, platform_conversation_id)
     VALUES ($1, 'test', $1)`,
    [conversationId]
  );
});

afterEach(async () => {
  await closeDatabase();
  if (originalHome === undefined) delete process.env.ARCHON_HOME;
  else process.env.ARCHON_HOME = originalHome;
  if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = originalDatabaseUrl;
  await removeTempTree(root);
});

const platform: IWorkflowPlatform = {
  sendMessage: async () => {},
  getPlatformType: () => 'test',
  getStreamingMode: () => 'batch',
};
const workflow = makeTestResolvedWorkflow({
  name: 'usage-limit',
  nodes: [{ id: 'implement', prompt: 'Implement it' }],
});

/**
 * A provider whose turns play `turns` in order: a usage limit with a reset, a rate limit
 * (with a reset when one is given), or success.
 */
function harness(
  turns: ({ resetAt?: string; rateLimited?: true } | 'ok')[],
  ports: Pick<WorkflowDeps, 'selectRunCredential' | 'deliverRunCredentials'> = {}
): {
  engine: InProcessWorkflowEngine;
  store: WorkflowDeps['store'];
  calls: () => number;
  /** What each provider call carried, as text: the credential it was delivered. */
  requests: string[];
} {
  let calls = 0;
  const requests: string[] = [];
  const store = createWorkflowStore();
  const deps: WorkflowDeps = {
    ...ports,
    store,
    providers: providerRegistry,
    getAgentProvider: () => ({
      getType: () => 'claude',
      getCapabilities: () => getProviderCapabilities('claude'),
      checkCredential: async () => ({ state: 'not_checked', source: 'native' }),
      listModels: async () => ({ state: 'unsupported' as const }),
      sendQuery: async function* (...request: unknown[]): AsyncGenerator<MessageChunk> {
        requests.push(JSON.stringify(request));
        const turn = turns[calls++];
        if (turn === 'ok') {
          yield { type: 'agent_message_chunk', text: 'done' };
          yield { type: 'result', sessionId: `session-${String(calls)}` };
        } else {
          yield {
            type: 'result',
            isError: true,
            sessionId: `session-${String(calls)}`,
            failure: {
              ...(turn?.rateLimited
                ? { class: 'rate_limited' as const, evidence: 'HTTP 429' }
                : { class: 'quota_exhausted' as const, evidence: "You've hit your session limit" }),
              ...(turn?.resetAt !== undefined ? { resetAt: turn.resetAt } : {}),
            },
          };
        }
        yield { type: 'settled' };
      },
    }),
    loadConfig: async () => ({
      assistant: 'claude',
      baseBranch: 'main',
      assistants: { claude: {}, codex: {} },
      commands: {},
      defaults: { loadDefaultCommands: false, loadDefaultWorkflows: false },
      workflows: { autoResumeOnQuotaReset: true },
    }),
  };
  return { engine: new InProcessWorkflowEngine(deps), store, calls: () => calls, requests };
}

async function submit(
  engine: InProcessWorkflowEngine,
  submitted: typeof workflow = workflow,
  cwd = root
): Promise<string> {
  const result = await engine.submit({
    platform,
    conversationId,
    origin: { conversationId },
    cwd,
    userMessage: 'goal',
    workflow: submitted,
  });
  if (!result.workflowRunId) throw new Error('submit created no run');
  return result.workflowRunId;
}

/** The limit each of the run's waits recorded when it began. */
const recordedLimits = async (runId: string): Promise<unknown[]> =>
  (await listWorkflowEvents(runId))
    .filter(event => event.event_type === 'wait_started')
    .map(({ data }) => ({ provider: data.provider, limit_class: data.limit_class }));

/** One continuation host pass at `now`, continuing every due run through the engine. */
async function wake(
  engine: InProcessWorkflowEngine,
  store: WorkflowDeps['store'],
  now: Date,
  continued: typeof workflow = workflow
): Promise<string[]> {
  const settled: Promise<unknown>[] = [];
  const outcomes = await wakeDueWorkflowContinuations(store, now, async (run, cursor) => {
    const admission = await engine.resume({
      run,
      platform,
      conversationId,
      cwd: run.working_path ?? root,
      userMessage: run.user_message,
      legacyWorkflow: continued,
      cursor,
    });
    settled.push(admission.settled);
    return { kind: 'accepted', run, workflow: continued, settled: admission.settled };
  });
  await Promise.all(settled);
  return outcomes.filter(outcome => outcome.kind === 'accepted').map(outcome => outcome.runId);
}

test('a typed usage limit with a reset waits on the provider it hit, then the continuation host continues the run after the reset', async () => {
  const resetAt = new Date(Date.now() + 3_600_000).toISOString();
  const { engine, store, calls } = harness([{ resetAt }, 'ok']);

  // The node runs on another provider than the configured default, and its queue item names it.
  const onCodex = makeTestResolvedWorkflow({
    name: 'usage-limit',
    nodes: [{ id: 'implement', prompt: 'Implement it', provider: 'codex' }],
  });

  const runId = await submit(engine, onCodex);
  const waiting = await store.getWorkflowRun(runId);
  expect(waiting?.status).toBe('paused');
  expect(waiting?.metadata.wait).toMatchObject({
    kind: 'quota',
    nodeId: 'implement',
    resumeAt: resetAt,
  });
  expect(await recordedLimits(runId)).toEqual([
    { provider: 'codex', limit_class: 'quota_exhausted' },
  ]);
  if (waiting === null) return;
  expect(
    await attentionQueueItemsForRun({ store, branchOf: async () => null }, waiting)
  ).toMatchObject([{ kind: 'usage_limit', run: { node: 'implement' }, provider: 'codex' }]);

  // Nothing is due before the reset: one continuation, at the reset time.
  expect(await wake(engine, store, new Date(Date.parse(resetAt) - 1000), onCodex)).toEqual([]);
  expect(calls()).toBe(1);

  expect(await wake(engine, store, new Date(Date.parse(resetAt) + 1000), onCodex)).toEqual([runId]);
  const finished = await store.getWorkflowRun(runId);
  expect(finished?.status).toBe('completed');
  expect(finished?.metadata.wait).toBeUndefined();
  expect(calls()).toBe(2);
});

test('a repeat usage limit after the continuation waits again, on the new reset', async () => {
  const firstReset = new Date(Date.now() + 3_600_000).toISOString();
  const secondReset = new Date(Date.now() + 7_200_000).toISOString();
  const { engine, store } = harness([{ resetAt: firstReset }, { resetAt: secondReset }, 'ok']);

  const runId = await submit(engine);
  expect(await wake(engine, store, new Date(Date.parse(firstReset) + 1000))).toEqual([runId]);
  const again = await store.getWorkflowRun(runId);
  expect(again?.status).toBe('paused');
  expect(again?.metadata.wait).toMatchObject({ kind: 'quota', resumeAt: secondReset });
  expect(await wake(engine, store, new Date(Date.parse(firstReset) + 2000))).toEqual([]);

  expect(await wake(engine, store, new Date(Date.parse(secondReset) + 1000))).toEqual([runId]);
  expect(await store.getWorkflowRunStatus(runId)).toBe('completed');
});

test('a typed usage limit without a reset still fails the run', async () => {
  const { engine, store } = harness([{}]);

  const runId = await submit(engine);
  const failed = await store.getWorkflowRun(runId);
  expect(failed?.status).toBe('failed');
  expect(failed?.metadata.wait).toBeUndefined();
  expect(await wake(engine, store, new Date(Date.now() + 86_400_000))).toEqual([]);
});

test('a rejected quota pause write fails the run without leaving a durable wait', async () => {
  const resetAt = new Date(Date.now() + 3_600_000).toISOString();
  const { engine, store, calls } = harness([{ resetAt }]);
  const pause = spyOn(store, 'pauseWorkflowRunForWait').mockRejectedValue(
    new Error('quota pause write failed')
  );
  try {
    const runId = await submit(engine);
    expect(pause).toHaveBeenCalledWith(
      runId,
      expect.objectContaining({ kind: 'quota', resumeAt: resetAt }),
      {
        kind: 'started',
        stepName: 'implement',
        limit: { provider: 'claude', limit_class: 'quota_exhausted' },
      }
    );
    const failed = await store.getWorkflowRun(runId);
    expect(failed?.status).toBe('failed');
    expect(failed?.metadata.error).toBe('quota pause write failed');
    expect(failed?.metadata.wait).toBeUndefined();
    expect(await wake(engine, store, new Date(Date.parse(resetAt) + 1000))).toEqual([]);
    expect(calls()).toBe(1);
  } finally {
    pause.mockRestore();
  }
});

const setupThenImplementNodes = [
  { id: 'setup', prompt: 'Set it up' },
  { id: 'implement', prompt: 'Implement it', depends_on: ['setup'] },
];
const setupThenImplement = makeTestResolvedWorkflow({
  name: 'rate-limit',
  nodes: setupThenImplementNodes,
});

/** Submit with the rate-limit retry delays shortened, so the retries run at once. */
async function submitThroughRetries(
  engine: InProcessWorkflowEngine,
  submitted: typeof workflow = setupThenImplement
): Promise<string> {
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = ((fn: () => void) => realSetTimeout(fn, 1)) as typeof setTimeout;
  try {
    return await submit(engine, submitted);
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
}

/** `setup` succeeds, then `implement` is rate limited on its first attempt and every retry. */
function rateLimitedTurns(resetAt: string): ({ resetAt: string; rateLimited: true } | 'ok')[] {
  return ['ok', ...Array.from({ length: 6 }, () => ({ resetAt, rateLimited: true as const }))];
}

test('a rate limit that outlasts its retries pauses, then the continuation host continues from the limited node', async () => {
  const resetAt = new Date(Date.now() + 3_600_000).toISOString();
  const { engine, store, calls } = harness([...rateLimitedTurns(resetAt), 'ok']);

  const runId = await submitThroughRetries(engine);
  const waiting = await store.getWorkflowRun(runId);
  expect(waiting?.status).toBe('paused');
  expect(waiting?.metadata.wait).toMatchObject({
    kind: 'quota',
    nodeId: 'implement',
    resumeAt: resetAt,
  });
  expect(await recordedLimits(runId)).toEqual([
    { provider: 'claude', limit_class: 'rate_limited' },
  ]);
  expect(calls()).toBe(7);

  expect(
    await wake(engine, store, new Date(Date.parse(resetAt) - 1000), setupThenImplement)
  ).toEqual([]);
  expect(
    await wake(engine, store, new Date(Date.parse(resetAt) + 1000), setupThenImplement)
  ).toEqual([runId]);
  const finished = await store.getWorkflowRun(runId);
  expect(finished?.status).toBe('completed');
  expect(finished?.metadata.wait).toBeUndefined();
  // `setup` ran once: the continuation started at `implement`.
  expect(calls()).toBe(8);
});

test('a rate-limit pause resumed by hand continues before its deadline', async () => {
  const resetAt = new Date(Date.now() + 3_600_000).toISOString();
  const { engine, store, calls } = harness([...rateLimitedTurns(resetAt), 'ok']);

  const runId = await submitThroughRetries(engine);
  const run = await store.getWorkflowRun(runId);
  if (run === null) throw new Error('run missing');
  expect(run.status).toBe('paused');

  // No cursor: the path `archon workflow resume` and the resume API take.
  const admission = await engine.resume({
    run,
    platform,
    conversationId,
    cwd: root,
    userMessage: run.user_message,
    legacyWorkflow: setupThenImplement,
  });
  await admission.settled;

  const finished = await store.getWorkflowRun(runId);
  expect(finished?.status).toBe('completed');
  expect(finished?.metadata.wait).toBeUndefined();
  expect(calls()).toBe(8);
});

test('a rate-limit pause keeps the run budget: the continuation is refused once the paid retries used it up', async () => {
  const budgeted = makeTestResolvedWorkflow({
    name: 'rate-limit-budgeted',
    nodes: setupThenImplementNodes,
    budget: { max_work_units: 7 },
  });
  const resetAt = new Date(Date.now() + 3_600_000).toISOString();
  const { engine, store, calls } = harness([...rateLimitedTurns(resetAt), 'ok']);

  // `setup` and the six rate-limited `implement` attempts spend all seven work units.
  const runId = await submitThroughRetries(engine, budgeted);
  expect(await store.getWorkflowRunStatus(runId)).toBe('paused');
  expect(calls()).toBe(7);

  expect(await wake(engine, store, new Date(Date.parse(resetAt) + 1000), budgeted)).toEqual([
    runId,
  ]);
  const refused = await store.getWorkflowRun(runId);
  expect(refused?.status).toBe('failed');
  expect(refused?.metadata[RUN_STOP_REASON_METADATA_KEY]).toMatchObject({
    reason: 'budget_refused',
  });
  expect(calls()).toBe(7);
});

test('switching the default makes runs paused on the old credential go again before the reset, on the new one', async () => {
  process.env.TOKEN_ENCRYPTION_KEY ??= 'f'.repeat(64);
  for (const name of ['work', 'personal'])
    await saveCredential({ vendor: 'anthropic', name, kind: 'api_key', apiKey: `${name}-key` });
  await setDefault({ vendor: 'anthropic', projectKey: null, name: 'work', setBy: 'test' });
  const resetAt = new Date(Date.now() + 3_600_000).toISOString();
  const { engine, store, requests } = harness([{ resetAt }, { resetAt }, 'ok', 'ok'], {
    selectRunCredential,
    deliverRunCredentials,
  });
  // Two checkouts, so neither run waits for the other's.
  const other = join(root, 'other');
  await mkdir(other);
  const runs = [await submit(engine), await submit(engine, workflow, other)];
  for (const runId of runs) {
    const waiting = await store.getWorkflowRun(runId);
    expect(waiting?.status).toBe('paused');
    if (waiting === null) return;
    // Attention names the credential that ran out and the operation that switches it.
    const [item] = await attentionQueueItemsForRun({ store, branchOf: async () => null }, waiting);
    expect(item).toMatchObject({
      kind: 'usage_limit',
      provider: 'claude',
      credential: { vendor: 'anthropic', source: 'archon', name: 'work' },
      switchWith: { operation: 'credentialUse', vendor: 'anthropic' },
    });
    expect(JSON.stringify(item)).not.toContain('work-key');
  }
  // The default is still `work`: nothing goes before the reset.
  expect(await wake(engine, store, new Date())).toEqual([]);

  await setDefault({ vendor: 'anthropic', projectKey: null, name: 'personal', setBy: 'test' });
  // The next pass, before the reset, continues both, with no command per run.
  expect((await wake(engine, store, new Date())).sort()).toEqual([...runs].sort());
  for (const runId of runs) {
    expect((await store.getWorkflowRun(runId))?.status).toBe('completed');
    const sources = (await listWorkflowEvents(runId)).filter(
      event => event.event_type === 'run_credential_sources'
    );
    expect(sources.at(-1)?.data).toEqual({
      credentials: [
        {
          provider: 'claude',
          vendor: 'anthropic',
          source: 'archon',
          name: 'personal',
          scope: 'install',
        },
      ],
    });
  }
  // The limited calls spent `work`; the resumed ones `personal`.
  expect(requests.map(request => request.includes('personal-key'))).toEqual([
    false,
    false,
    true,
    true,
  ]);
  expect(requests.slice(0, 2).every(request => request.includes('work-key'))).toBe(true);
});
