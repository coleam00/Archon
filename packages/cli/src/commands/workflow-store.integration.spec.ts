// @archon-test-isolated
import { HeadlessPlatform } from '@archon/core/workflows/headless-platform';
import { afterEach, expect, spyOn, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getLogLevel, setLogLevel } from '@archon/paths';
import { trackTempRoots } from '@archon/paths/test-utils';
import { providerRegistry } from '@archon/providers';
import { registerBuiltinProviders } from '@archon/providers/in-process';
import { InProcessWorkflowEngine } from '@archon/workflows/in-process-engine';
import { isWorkflowWaitContext, runAttention } from '@archon/workflows/schemas/workflow-run';
import { createWorkflowOperations } from '@archon/core/operations/workflow-operations';
import { setPlatformPolicies } from '@archon/core/platforms/registry';
import { loadConfig } from '@archon/core/config/config-loader';
import * as connection from '@archon/core/db/connection';
import { SqliteAdapter } from '@archon/core/db/adapters/sqlite';
import { PostgresAdapter } from '@archon/core/db/adapters/postgres';
import {
  createScratchWorkflowStore,
  createInMemoryWorkflowHostStore,
} from '../test-support/workflow-store';
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import { registerLocalProject } from '@archon/core/handlers/register-local-project';
import { spyOnJsonStdout } from '../test-support/workflow-harness-output';
import { queuedStarts } from '../test-support/in-process-executor';

const tempRoots = trackTempRoots();
const priorEnv = { ...process.env };
const priorLogLevel = getLogLevel();
afterEach(async () => {
  process.env = { ...priorEnv };
  setLogLevel(priorLogLevel);
});

async function createTestHost(): Promise<WorkflowHost> {
  const records = createInMemoryWorkflowHostStore();
  const store = await createScratchWorkflowStore(tempRoots, records);
  const deps = {
    store,
    providers: providerRegistry,
    loadConfig,
    getAgentProvider: (): never => {
      throw new Error('No AI provider needed');
    },
  };
  const host: WorkflowHost = {
    deps,
    records,
    engine: new InProcessWorkflowEngine(deps),
    operations: createWorkflowOperations({
      getUserRole: async userId => (await records.users.getUserById(userId))?.role,
      store,
      hostStore: records,
      requestDetachedRunStop: async () => {
        throw new Error('No detached run');
      },
      isRunOwnedByThisProcess: () => false,
      probeRunOwner: async () => 'absent',
      reclaimRunWorktree: async () => {
        throw new Error('No worktree');
      },
      reclaimContainerEnv: async () => {
        throw new Error('No container');
      },
    }),
  };
  return host;
}

/**
 * Register `project` as a folder project on `host`, start `workflow` there through the
 * runStart operation, and execute the admitted start on the same host, as its `trigger
 * execute` process would.
 */
async function startRun(
  host: WorkflowHost,
  project: string,
  workflow: string,
  message: string
): Promise<void> {
  const registered = await registerLocalProject(host.records.codebases, {
    path: project,
    folder: true,
  });
  if (registered.status !== 'registered') throw new Error('project add refused');
  const { operatorOperationCommand } = await import('./operator-operations');
  const { startCommand } = await import('./start');
  const flags = { workflow, project: registered.result.codebaseId, message };
  expect(await operatorOperationCommand(host, 'runStart', flags, true, process.env, project)).toBe(
    0
  );
  const [start, ...more] = queuedStarts();
  if (!start || more.length > 0) throw new Error('Expected one admitted start');
  await startCommand(host, 'execute', [start.requestId], { host: start.hostId });
}

test('real CLI commands pause, answer, resume and query one run without SQL', async () => {
  const root = tempRoots(mkdtempSync(join(tmpdir(), 'archon-cli-store-')));
  const project = join(root, 'project');
  const archonHome = join(root, 'home');
  process.env.ARCHON_HOME = archonHome;
  process.env.ARCHON_TELEMETRY_DISABLED = '1';
  // A start runs as the CLI's user.
  process.env.ARCHON_USER_ID = 'store-test';
  delete process.env.DATABASE_URL;
  setPlatformPolicies([]);
  registerBuiltinProviders();
  mkdirSync(join(project, '.archon', 'workflows'), { recursive: true });
  writeFileSync(
    join(project, '.archon', 'workflows', 'portable.yaml'),
    `name: portable
description: exercise a supplied CLI host
worktree:
  enabled: false
nodes:
  - id: before
    bash: echo executed >> before-count; echo before
  - id: review
    depends_on: [before]
    wait:
      attention: Approve the result?
      form: approval
  - id: after
    depends_on: [review]
    bash: echo finished > "$ARTIFACTS_DIR/result.txt"; printf '%s' "$ARTIFACTS_DIR" > artifact-dir; echo finished
`
  );
  const host = await createTestHost();
  const {
    deps: { store },
  } = host;
  let sqlAccesses = 0;
  const failSql = (): never => {
    sqlAccesses++;
    throw new Error('CLI reached SQL');
  };
  const traps = [
    spyOn(connection, 'getDatabase').mockImplementation(failSql),
    spyOn(connection.pool, 'query').mockImplementation(failSql),
    spyOn(SqliteAdapter.prototype, 'query').mockImplementation(failSql),
    spyOn(PostgresAdapter.prototype, 'query').mockImplementation(failSql),
  ];
  const log = spyOn(console, 'log').mockImplementation(() => undefined);
  // Silent, as the CLI makes every --json command, so a log line cannot reach the payload.
  setLogLevel('silent');
  const output: string[] = [];
  const stdout = spyOn(process.stdout, 'write').mockImplementation(
    (
      chunk: string | Uint8Array,
      encodingOrCallback?: BufferEncoding | ((err?: Error | null) => void),
      callback?: (err?: Error | null) => void
    ): boolean => {
      output.push(String(chunk));
      if (typeof encodingOrCallback === 'function') encodingOrCallback();
      else callback?.();
      return true;
    }
  );
  try {
    expect(() => connection.getDatabase()).toThrow('CLI reached SQL');
    sqlAccesses = 0;
    const { getRun } = await import('../test-support/get-run');
    const { workflowStatusCommand, workflowLogsCommand } = await import('./workflow');
    const { operatorOperationCommand } = await import('./operator-operations');
    const { continueResumedRun } = await import('./workflow-control');
    await startRun(host, project, 'portable', 'Run the portable workflow');
    const paused = (await store.listWorkflowRuns()).runs[0];
    expect(paused?.status).toBe('paused');
    if (!paused) throw new Error('Run not recorded');
    expect(runAttention(paused)?.kind).toBe('attention');
    // A CLI start records its user and no conversation.
    expect(paused.origin).toEqual({ userId: expect.any(String) });
    expect(paused.conversation_id).toBeNull();
    expect(readFileSync(join(project, 'before-count'), 'utf8')).toBe('executed\n');

    output.length = 0;
    await workflowStatusCommand(host, project, { json: true });
    expect(JSON.parse(output.join('').trim()).runs[0].id).toBe(paused.id);
    output.length = 0;
    const attention = runAttention(paused);
    if (attention?.kind !== 'attention') throw new Error('Wait not awaiting an answer');
    // An answer prepared for an earlier pause is refused and names the current one.
    const answer = { choose: ['approve'], text: 'Ship it' };
    await operatorOperationCommand(
      host,
      'attentionAnswer',
      { ref: `${paused.id}:stale`, ...answer },
      true,
      process.env
    );
    expect(JSON.parse(output.join('').trim())).toMatchObject({
      ok: false,
      refusal: { code: 'item_moved', movedTo: attention.ref },
    });
    output.length = 0;
    await operatorOperationCommand(
      host,
      'attentionAnswer',
      { ref: attention.ref, ...answer },
      true,
      process.env
    );
    expect(JSON.parse(output.join('').trim())).toMatchObject({
      ok: true,
      answered: 'run',
      runId: paused.id,
      // No waker has recorded a pass in this home, so the answer says how to go on.
      continuation: {
        kind: 'not_scheduled',
        wakeWith: expect.arrayContaining(['archon workflow wake schedule install']),
        resumeCommand: `archon workflow resume --run ${paused.id}`,
      },
    });
    output.length = 0;
    expect((await store.getWorkflowRun(paused.id))?.metadata.wait).toMatchObject({
      answer: { decision: 'approve', text: 'Ship it' },
      answeredVia: 'cli',
      answeredAt: expect.any(String),
    });
    expect((await store.getWorkflowRun(paused.id))?.status).toBe('paused');
    await continueResumedRun(host, paused.id);
    const completed = await store.getWorkflowRun(paused.id);
    expect(completed?.status).toBe('completed');
    expect((await store.listWorkflowRuns()).total).toBe(1);
    expect(readFileSync(join(project, 'before-count'), 'utf8')).toBe('executed\n');
    const artifactDir = readFileSync(join(project, 'artifact-dir'), 'utf8');
    expect(readFileSync(join(artifactDir, 'result.txt'), 'utf8')).toBe('finished\n');
    expect(
      (await store.listWorkflowEvents(paused.id)).filter(
        event => event.event_type === 'workflow_completed'
      )
    ).toHaveLength(1);

    output.length = 0;
    await getRun(host, paused.id, { json: true, verbose: true, cwd: project });
    expect(JSON.parse(output.join('').trim()).id).toBe(paused.id);
    output.length = 0;
    await operatorOperationCommand(host, 'runList', {}, true, process.env, project);
    expect(JSON.parse(output.join('').trim()).runs).toMatchObject([{ id: paused.id }]);
    output.length = 0;
    await workflowLogsCommand(host, paused.id, false, project);
    expect(output.join('')).toContain(paused.id);
    expect(sqlAccesses).toBe(0);
    expect(existsSync(join(archonHome, 'archon.db'))).toBe(false);
  } finally {
    stdout.mockRestore();
    log.mockRestore();
    for (const trap of traps) trap.mockRestore();
  }
}, 30_000);

test('conversation-free event waits signal and wake through the supplied host without SQL', async () => {
  const root = tempRoots(mkdtempSync(join(tmpdir(), 'archon-continuation-store-')));
  const project = join(root, 'project');
  // A start runs as the CLI's user.
  process.env.ARCHON_USER_ID = 'store-test';
  process.env.ARCHON_HOME = join(root, 'home');
  process.env.ARCHON_TELEMETRY_DISABLED = '1';
  delete process.env.DATABASE_URL;
  setPlatformPolicies([]);
  registerBuiltinProviders();
  mkdirSync(join(project, '.archon', 'workflows'), { recursive: true });
  writeFileSync(
    join(project, '.archon', 'workflows', 'portable-wait.yaml'),
    `name: portable-wait
description: exercise portable event continuation
worktree:
  enabled: false
nodes:
  - id: before
    bash: echo executed >> before-count
  - id: review
    depends_on: [before]
    wait:
      attention: Approve the wait?
      form: approval
  - id: hold
    depends_on: [review]
    wait:
      event: ready
      deadline_ms: 3600000
  - id: after
    depends_on: [hold]
    bash: echo finished > result.txt
`
  );
  const host = await createTestHost();
  const store = host.deps.store;
  let sqlAccesses = 0;
  const failSql = (): never => {
    sqlAccesses++;
    throw new Error('Continuation reached SQL');
  };
  const traps = [
    spyOn(connection, 'getDatabase').mockImplementation(failSql),
    spyOn(connection.pool, 'query').mockImplementation(failSql),
    spyOn(connection, 'getDbNotificationListener').mockImplementation(failSql),
  ];
  const log = spyOn(console, 'log').mockImplementation(() => undefined);
  const stdout = spyOn(process.stdout, 'write').mockImplementation(
    (
      _chunk: string | Uint8Array,
      encodingOrCallback?: BufferEncoding | ((err?: Error | null) => void),
      callback?: (err?: Error | null) => void
    ): boolean => {
      if (typeof encodingOrCallback === 'function') encodingOrCallback();
      else callback?.();
      return true;
    }
  );
  try {
    const { workflowWaitCommand } = await import('./workflow');
    const { operatorOperationCommand } = await import('./operator-operations');
    const { workflowContinuationCommand } = await import('./workflow-continuations');
    await startRun(host, project, 'portable-wait', 'Wait for ready');
    const paused = (await store.listWorkflowRuns()).runs[0];
    if (!paused) throw new Error('Run not recorded');
    // A CLI start records its user and no conversation.
    expect(paused.origin).toEqual({ userId: expect.any(String) });
    expect(await workflowWaitCommand(host, paused.id, true, project)).toBe(0);
    const question = runAttention(paused);
    if (question?.kind !== 'attention') throw new Error('Wait not awaiting an answer');
    await operatorOperationCommand(
      host,
      'attentionAnswer',
      { ref: question.ref, choose: ['approve'], text: 'Proceed' },
      true,
      process.env
    );
    const { resumeWorkflowContinuation } = await import('@archon/core/workflows/continuation-host');
    const admission = await resumeWorkflowContinuation(host, paused.id, async () => ({
      kind: 'ready',
      platform: new HeadlessPlatform(),
      conversationId: paused.id,
    }));
    if (admission.kind !== 'accepted') throw new Error('Resume refused');
    expect(await admission.settled).toMatchObject({ paused: true });
    const waiting = await store.getWorkflowRun(paused.id);
    const wait = waiting?.metadata.wait;
    if (!isWorkflowWaitContext(wait) || wait.kind !== 'event')
      throw new Error('Event wait not recorded');
    expect(await workflowWaitCommand(host, paused.id, true, project, 0)).toBe(3);
    expect(await store.signalWorkflowWait(paused.id, wait, { ready: true })).toEqual({
      signaled: true,
    });
    expect(await workflowContinuationCommand(host, [], { json: true })).toBe(0);
    expect((await store.getWorkflowRun(paused.id))?.status).toBe('completed');
    expect(readFileSync(join(project, 'before-count'), 'utf8')).toBe('executed\n');
    expect(readFileSync(join(project, 'result.txt'), 'utf8')).toBe('finished\n');
    expect(await store.listWorkflowEvents(paused.id)).toEqual(
      expect.arrayContaining([expect.objectContaining({ event_type: 'workflow_completed' })])
    );
    expect(sqlAccesses).toBe(0);
  } finally {
    stdout.mockRestore();
    log.mockRestore();
    for (const trap of traps) trap.mockRestore();
  }
});

const ENDED = "Ended by the workflow at node 'stop': ended by the test";
const STOP = '  - id: stop\n    depends_on: [go]\n    cancel: ended by the test\n';

/** What a command settled to: its value, or what it threw. */
const outcomeOf = (command: Promise<unknown>): Promise<unknown> =>
  command.then(
    value => value,
    (rejection: unknown) => rejection
  );

/** What the operator reads: every logged line and, when the command threw, its message. */
function seen(log: ReturnType<typeof spyOn>, outcome: unknown): string {
  const message = outcome instanceof Error ? outcome.message : '';
  return [...log.mock.calls.flat().map(String), message].join('\n');
}

/** Start and execute `halted`, made of `nodes`, on a fresh host; a failed run is a result. */
async function runHalted(nodes: string): Promise<{
  host: WorkflowHost;
  project: string;
  runId: string;
  log: ReturnType<typeof spyOn>;
}> {
  const root = tempRoots(mkdtempSync(join(tmpdir(), 'archon-cli-store-')));
  const project = join(root, 'project');
  process.env.ARCHON_HOME = join(root, 'home');
  process.env.ARCHON_TELEMETRY_DISABLED = '1';
  delete process.env.DATABASE_URL;
  setPlatformPolicies([]);
  registerBuiltinProviders();
  mkdirSync(join(project, '.archon', 'workflows'), { recursive: true });
  writeFileSync(
    join(project, '.archon', 'workflows', 'halted.yaml'),
    `name: halted\ndescription: a run its own cancel node ends\nworktree:\n  enabled: false\nnodes:\n${nodes}`
  );
  const host = await createTestHost();
  const log = spyOn(console, 'log').mockImplementation(() => undefined);
  await outcomeOf(startRun(host, project, 'halted', 'go'));
  const run = (await host.deps.store.listWorkflowRuns()).runs[0];
  if (!run) throw new Error('Run not recorded');
  return { host, project, runId: run.id, log };
}

/** A wait gate whose reject goes to the workflow's own cancel node and whose approve does not. */
function pauseHaltedRun(): ReturnType<typeof runHalted> {
  return runHalted(`  - id: go
    wait:
      form: approval
      attention: approve or reject
  - id: stop
    depends_on: [go]
    when: "$go.output.decision == 'reject'"
    cancel: rejected by the test
  - id: done
    depends_on: [go]
    when: "$go.output.decision == 'approve'"
    bash: echo done
`);
}

test('a resumed run names the cancel node it reached and settles without an error', async () => {
  // The first attempt fails and leaves `once` behind, so the resumed attempt passes `go`.
  const { host, runId, log } = await runHalted(
    '  - id: go\n    bash: "test -f once || { touch once; exit 1; }"\n' + STOP
  );
  try {
    expect((await host.deps.store.getWorkflowRun(runId))?.status).toBe('failed');
    log.mockClear();
    const { continueResumedRun } = await import('./workflow-control');
    const resumed = await outcomeOf(continueResumedRun(host, runId));
    expect(resumed).toBeUndefined();
    expect((await host.deps.store.getWorkflowRun(runId))?.status).toBe('cancelled');
    expect(seen(log, resumed)).toContain(ENDED);
  } finally {
    log.mockRestore();
  }
}, 30_000);

test('wake continues a recorded reject to the cancel node and reports cancelled_by_node', async () => {
  const { host, runId, log } = await pauseHaltedRun();
  const stdout = spyOnJsonStdout();
  try {
    const paused = await host.deps.store.getWorkflowRun(runId);
    const attention = paused ? runAttention(paused) : null;
    if (attention?.kind !== 'attention') throw new Error('Run not awaiting an answer');
    const { operatorOperationCommand } = await import('./operator-operations');
    // An answer records the reject and returns; only the wake continues the run.
    expect(
      await operatorOperationCommand(
        host,
        'attentionAnswer',
        { ref: attention.ref, choose: ['reject'], text: 'no' },
        true,
        process.env
      )
    ).toBe(0);
    expect((await host.deps.store.getWorkflowRun(runId))?.status).toBe('paused');
    stdout.mockClear();
    const { workflowContinuationCommand } = await import('./workflow-continuations');
    expect(await workflowContinuationCommand(host, [], { json: true })).toBe(0);
    // The logger writes to stdout too, so the report is the line with `"action":"wake"`.
    const written: string[] = stdout.mock.calls.map((call: unknown[]) => String(call[0]));
    const wakeReport = written.find(line => line.includes('"action":"wake"'));
    expect(JSON.parse(wakeReport ?? '{}')).toMatchObject({
      ok: true,
      outcomes: [
        {
          runId,
          status: 'cancelled_by_node',
          cancelledByNode: { nodeId: 'stop', reason: 'rejected by the test' },
        },
      ],
    });
    expect((await host.deps.store.getWorkflowRun(runId))?.status).toBe('cancelled');
  } finally {
    stdout.mockRestore();
    log.mockRestore();
  }
}, 30_000);
