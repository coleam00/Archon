// @archon-test-isolated
import { WorkflowNotResumableError, WorkflowResourceBusyError } from '@archon/workflows/store';
import { HeadlessPlatform } from '@archon/core/workflows/headless-platform';
import { afterEach, expect, spyOn, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import {
  clearRegistry,
  codexDescriptor,
  getRegisteredProviders,
  registerProvider,
  providerRegistry,
} from '@archon/providers';
import { registerBuiltinProviders } from '@archon/providers/in-process';
import { InProcessWorkflowEngine } from '@archon/workflows/in-process-engine';
import {
  answeredPauseContinuation,
  isWorkflowWaitContext,
  runAttention,
} from '@archon/workflows/schemas/workflow-run';
import { createWorkflowOperations } from '@archon/core/operations/workflow-operations';
import { setPlatformPolicies } from '@archon/core/platforms/registry';
import { processProviderRegistration } from '@archon/core/providers/process-registration';
import { getSourceProviderEntry, setLogSink } from '@archon/paths';
import { readdirSync } from 'node:fs';
import { loadConfig, clearConfigCache } from '@archon/core/config/config-loader';
import * as connection from '@archon/core/db/connection';
import { SqliteAdapter } from '@archon/core/db/adapters/sqlite';
import { PostgresAdapter } from '@archon/core/db/adapters/postgres';
import {
  createScratchWorkflowStore,
  createInMemoryWorkflowHostStore,
} from '../test-support/workflow-store';
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import { spyOnJsonStdout } from '../test-support/workflow-harness-output';

const tempRoots = trackTempRoots();
const priorEnv = { ...process.env };
afterEach(async () => {
  process.env = { ...priorEnv };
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
      store: {
        ...store,
        deleteWorkflowRun: async () => {
          throw new Error('No run deletion');
        },
      },
      hostStore: records,
      requestDetachedRunStop: async () => {
        throw new Error('No detached run');
      },
      isRunOwnedByThisProcess: () => false,
      isRunOwnerAnswering: async () => false,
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

test('real CLI commands pause, approve, resume and query one run without SQL', async () => {
  const root = tempRoots(mkdtempSync(join(tmpdir(), 'archon-cli-store-')));
  const project = join(root, 'project');
  const archonHome = join(root, 'home');
  process.env.ARCHON_HOME = archonHome;
  process.env.ARCHON_TELEMETRY_DISABLED = '1';
  delete process.env.ARCHON_USER_ID;
  delete process.env.USER;
  delete process.env.USERNAME;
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
    approval:
      message: Approve the result?
      decisions:
        - id: approve
        - id: reject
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
    const {
      workflowRunCommand,
      workflowApproveCommand,
      workflowResumeCommand,
      workflowGetCommand,
      workflowRunsCommand,
      workflowStatusCommand,
      workflowLogsCommand,
    } = await import('./workflow');
    await workflowRunCommand(host, project, 'portable', 'Run the portable workflow', {
      folder: true,
      noWorktree: true,
      quiet: true,
      conversationId: 'transport-only',
    });
    const paused = (await store.listWorkflowRuns()).runs[0];
    expect(paused?.status).toBe('paused');
    if (!paused) throw new Error('Run not recorded');
    expect(runAttention(paused)?.kind).toBe('awaiting_response');
    expect(paused.origin).toBeNull();
    expect(paused.conversation_id).toBeNull();
    expect(readFileSync(join(project, 'before-count'), 'utf8')).toBe('executed\n');

    output.length = 0;
    await workflowStatusCommand(host, project, { json: true });
    expect(JSON.parse(output.join('').trim()).runs[0].id).toBe(paused.id);
    output.length = 0;
    const attention = runAttention(paused);
    if (attention?.kind !== 'awaiting_response') throw new Error('Gate not awaiting a response');
    // An answer prepared for an earlier pause is refused and names the current one.
    await workflowApproveCommand(host, paused.id, 'Ship it', true, project, false, 'stale');
    expect(JSON.parse(output.join('').trim())).toMatchObject({
      ok: false,
      error: expect.stringContaining(`awaiting occurrence '${attention.occurrence}'`),
    });
    output.length = 0;
    await workflowApproveCommand(
      host,
      paused.id,
      'Ship it',
      true,
      project,
      false,
      attention.occurrence
    );
    expect(JSON.parse(output.join('').trim())).toMatchObject({
      ok: true,
      action: 'approve',
      runId: paused.id,
      resumable: true,
    });
    output.length = 0;
    expect((await store.getWorkflowRun(paused.id))?.metadata.approval).toMatchObject({
      resolved: 'approved',
      answeredVia: 'cli',
      answeredAt: expect.any(String),
    });
    expect((await store.getWorkflowRun(paused.id))?.status).toBe('paused');
    const snapshot = await store.getDagResumeSnapshot(paused.id);
    expect(snapshot.completedNodeOutputs.get('review')?.structuredOutput).toEqual({
      decision: 'approve',
      text: 'Ship it',
    });
    await workflowResumeCommand(host, paused.id, false, project);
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
    await workflowGetCommand(host, paused.id, true, true, project);
    expect(JSON.parse(output.join('').trim()).id).toBe(paused.id);
    output.length = 0;
    await workflowRunsCommand(host, project, { json: true });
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

test('origin-free event waits signal and wake through the supplied host without SQL', async () => {
  const root = tempRoots(mkdtempSync(join(tmpdir(), 'archon-continuation-store-')));
  const project = join(root, 'project');
  delete process.env.ARCHON_USER_ID;
  delete process.env.USER;
  delete process.env.USERNAME;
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
    approval:
      message: Approve the wait?
      decisions:
        - id: approve
        - id: reject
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
    const { workflowRunCommand, workflowWaitCommand, workflowApproveCommand } = await import(
      './workflow'
    );
    const { workflowContinuationCommand } = await import('./workflow-continuations');
    await workflowRunCommand(host, project, 'portable-wait', 'Wait for ready', {
      folder: true,
      noWorktree: true,
      quiet: true,
    });
    const paused = (await store.listWorkflowRuns()).runs[0];
    if (!paused) throw new Error('Run not recorded');
    expect(paused.origin).toBeNull();
    expect(await workflowWaitCommand(host, paused.id, true, project)).toBe(0);
    await workflowApproveCommand(host, paused.id, 'Proceed', true, project);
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
    expect(
      await workflowContinuationCommand(host, 'signal', [paused.id], {
        json: true,
        event: 'ready',
        'resume-at': new Date(Date.parse(wait.resumeAt) + 1000).toISOString(),
      })
    ).toBe(1);
    expect((await store.getWorkflowRun(paused.id))?.metadata.wait).toEqual(wait);
    expect(await store.signalWorkflowWait(paused.id, wait, { ready: true })).toEqual({
      signaled: true,
    });
    expect(await workflowContinuationCommand(host, 'wake', [], { json: true })).toBe(0);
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

test('a source host with only Codex refuses a Claude workflow before any worktree event or directory', async () => {
  const root = tempRoots(mkdtempSync(join(tmpdir(), 'archon-provider-missing-')));
  const project = join(root, 'project');
  const worktrees = join(root, 'worktrees');
  mkdirSync(worktrees);
  mkdirSync(join(project, '.archon', 'workflows'), { recursive: true });
  process.env.ARCHON_HOME = join(root, 'home');
  process.env.WORKTREE_BASE = worktrees;
  process.env.DEFAULT_AI_ASSISTANT = '';
  const registrations = getRegisteredProviders();
  clearRegistry();
  clearConfigCache();
  registerProvider(
    processProviderRegistration(codexDescriptor, [
      process.execPath,
      '--no-env-file',
      getSourceProviderEntry('codex'),
    ])
  );
  writeFileSync(
    join(project, '.archon', 'workflows', 'missing.yaml'),
    'name: missing\ndescription: Missing provider proof\nprovider: claude\nisolation: worktree\nnodes:\n  - id: ai\n    prompt: never spend\n'
  );
  const host = await createTestHost();
  const logs: string[] = [];
  setLogSink(line => logs.push(line));
  try {
    const { workflowRunCommand } = await import('./workflow');
    const failure: unknown = await workflowRunCommand(host, project, 'missing', 'run').catch(
      (error: unknown) => error
    );
    expect(failure).toBeInstanceOf(Error);
    expect(failure).toHaveProperty(
      'message',
      expect.stringContaining('archon provider add claude')
    );
    expect(logs.length).toBeGreaterThan(0);
    expect(logs.some(line => line.includes('worktree_creating'))).toBe(false);
    expect((await host.deps.store.listWorkflowRuns()).runs).toEqual([]);
    expect(readdirSync(worktrees)).toEqual([]);
  } finally {
    setLogSink(undefined);
    clearRegistry();
    for (const registration of registrations) registerProvider(registration);
    clearConfigCache();
  }
});

/**
 * Pause a run at a gate, then make `interleave` happen between approve recording the
 * answer and its inline resume, as `archon serve` or a cancel can on a shared database.
 */
async function approveAfter(
  interleave: (store: WorkflowHost['deps']['store'], runId: string) => Promise<void>,
  review = '    approval:\n      message: Approve?\n'
): Promise<{ host: WorkflowHost; runId: string; log: ReturnType<typeof spyOn> }> {
  const root = tempRoots(mkdtempSync(join(tmpdir(), 'archon-cli-store-')));
  const project = join(root, 'project');
  process.env.ARCHON_HOME = join(root, 'home');
  process.env.ARCHON_TELEMETRY_DISABLED = '1';
  delete process.env.DATABASE_URL;
  setPlatformPolicies([]);
  registerBuiltinProviders();
  mkdirSync(join(project, '.archon', 'workflows'), { recursive: true });
  writeFileSync(
    join(project, '.archon', 'workflows', 'raced.yaml'),
    `name: raced
description: a gate answered while another process acts on the run
worktree:
  enabled: false
nodes:
  - id: before
    bash: echo before
  - id: review
    depends_on: [before]
${review}  - id: after
    depends_on: [review]
    bash: echo after
`
  );
  const host = await createTestHost();
  const { store } = host.deps;
  const log = spyOn(console, 'log').mockImplementation(() => undefined);
  const { workflowRunCommand } = await import('./workflow');
  await workflowRunCommand(host, project, 'raced', 'go', {
    folder: true,
    noWorktree: true,
    quiet: true,
  });
  const paused = (await store.listWorkflowRuns()).runs[0];
  if (!paused) throw new Error('Run not recorded');
  const approve = host.operations.approveWorkflow;
  host.operations.approveWorkflow = async (...args) => {
    const result = await approve(...args);
    await interleave(store, paused.id);
    return result;
  };
  const respond = host.operations.respondToWorkflow;
  host.operations.respondToWorkflow = async (...args) => {
    const result = await respond(...args);
    await interleave(store, paused.id);
    return result;
  };
  log.mockClear();
  return { host, runId: paused.id, log };
}

test('approve reports a run the continuation host claimed first as continuing elsewhere', async () => {
  const { host, runId, log } = await approveAfter(async (store, id) => {
    const answered = await store.getWorkflowRun(id);
    const gate = answered ? answeredPauseContinuation(answered) : undefined;
    if (!gate) throw new Error('Approval did not leave an answered gate');
    await store.resumeWorkflowRun(id, { kind: 'answered', ...gate });
  });
  try {
    const { workflowApproveCommand } = await import('./workflow');
    await workflowApproveCommand(host, runId);

    expect((await host.deps.store.getWorkflowRun(runId))?.status).toBe('running');
    expect(log.mock.calls.flat()).toContain(
      `Run ${runId} is already continuing in another process.`
    );
  } finally {
    log.mockRestore();
  }
}, 30_000);

test('approve reports a run the continuation host already completed without executing it again', async () => {
  let refusal: unknown;
  let attempts = 0;
  const { host, runId, log } = await approveAfter(async (store, id) => {
    const answered = await store.getWorkflowRun(id);
    const gate = answered ? answeredPauseContinuation(answered) : undefined;
    if (!gate) throw new Error('Approval did not leave an answered gate');
    await store.resumeWorkflowRun(id, { kind: 'answered', ...gate });
    await store.completeWorkflowRun(id, { duration_ms: 0 });
    const resume = store.resumeWorkflowRun;
    store.resumeWorkflowRun = async (...args) => {
      attempts++;
      try {
        return await resume(...args);
      } catch (error) {
        refusal = error;
        throw error;
      }
    };
  });
  try {
    const { workflowApproveCommand } = await import('./workflow');
    expect(await workflowApproveCommand(host, runId)).toBe(0);
    expect(attempts).toBe(1);
    expect(refusal).toBeInstanceOf(WorkflowNotResumableError);
    expect(refusal).toMatchObject({ runId, currentStatus: 'completed' });
    expect((await host.deps.store.getWorkflowRun(runId))?.status).toBe('completed');
    expect(
      (await host.deps.store.getDagResumeSnapshot(runId)).completedNodeOutputs.has('after')
    ).toBe(false);
    const output = log.mock.calls.flat().join('\n');
    expect(output).toContain(
      `Run ${runId} has already continued in another process and is completed.`
    );
    expect(output).not.toContain('failed to resume');
    expect(output).not.toContain('to retry');
  } finally {
    log.mockRestore();
  }
}, 30_000);

test.each<[string, string | undefined, (host: WorkflowHost, runId: string) => Promise<number>]>([
  [
    'approve',
    undefined,
    async (host, runId) => (await import('./workflow')).workflowApproveCommand(host, runId),
  ],
  [
    'respond',
    '    wait:\n      attention: Go again?\n      form: select\n      options:\n        - { id: again }\n        - { id: skip }\n',
    async (host, runId) =>
      (await import('./workflow')).workflowRespondCommand(host, runId, 'again'),
  ],
])(
  '%s names the cancel node of a run the continuation host already ended there',
  async (_command, review, answer) => {
    let refusal: unknown;
    let attempts = 0;
    const { host, runId, log } = await approveAfter(async (store, id) => {
      const answered = await store.getWorkflowRun(id);
      const gate = answered ? answeredPauseContinuation(answered) : undefined;
      if (!gate) throw new Error('The answer did not leave an answered pause');
      await store.resumeWorkflowRun(id, { kind: 'answered', ...gate });
      // Stands in for the host reaching a `cancel:` node named `stop`, which `raced` does not have.
      await store.cancelWorkflowRun(id, {
        step_name: 'stop',
        reason: 'ended by the test',
        cancel_reason: 'halt_node',
      });
      const resume = store.resumeWorkflowRun;
      store.resumeWorkflowRun = async (...args) => {
        attempts++;
        try {
          return await resume(...args);
        } catch (error) {
          refusal = error;
          throw error;
        }
      };
    }, review);
    try {
      expect(await answer(host, runId)).toBe(0);
      expect(attempts).toBe(1);
      expect(refusal).toBeInstanceOf(WorkflowNotResumableError);
      expect(refusal).toMatchObject({ runId, currentStatus: 'cancelled' });
      expect((await host.deps.store.getWorkflowRun(runId))?.status).toBe('cancelled');
      expect(
        (await host.deps.store.getDagResumeSnapshot(runId)).completedNodeOutputs.has('after')
      ).toBe(false);
      const output = log.mock.calls.flat().join('\n');
      expect(output).toContain("Ended by the workflow at node 'stop': ended by the test");
      expect(output).not.toContain('to retry');
    } finally {
      log.mockRestore();
    }
  },
  30_000
);

test('approve logs the store error when it cannot read the run another process ended', async () => {
  const { host, runId, log } = await approveAfter(async (store, id) => {
    const answered = await store.getWorkflowRun(id);
    const gate = answered ? answeredPauseContinuation(answered) : undefined;
    if (!gate) throw new Error('Approval did not leave an answered gate');
    await store.resumeWorkflowRun(id, { kind: 'answered', ...gate });
    await store.cancelWorkflowRun(id, {
      step_name: 'stop',
      reason: 'ended by the test',
      cancel_reason: 'halt_node',
    });
    const resume = store.resumeWorkflowRun;
    store.resumeWorkflowRun = async (...args) => {
      try {
        return await resume(...args);
      } catch (error) {
        // Lookups fail only after the refusal, as they would if the store went away.
        store.getWorkflowRun = async () => {
          throw new Error('store offline');
        };
        throw error;
      }
    };
  });
  const stdout = spyOnJsonStdout();
  try {
    const { workflowApproveCommand } = await import('./workflow');
    await expect(workflowApproveCommand(host, runId)).rejects.toThrow(
      "Approved but failed to resume workflow 'raced'"
    );
    const written = stdout.mock.calls.map((call: unknown[]) => String(call[0])).join('');
    expect(written).toContain('cli.workflow_cancelled_by_node_lookup_failed');
    expect(written).toContain('store offline');
  } finally {
    stdout.mockRestore();
    log.mockRestore();
  }
}, 30_000);

test.each(['other-run', 'failed', 'ordinary'] as const)(
  'approve still fails on a %s resume error even when the run is completed',
  async kind => {
    const { host, runId, log } = await approveAfter(async (store, id) => {
      const answered = await store.getWorkflowRun(id);
      const gate = answered ? answeredPauseContinuation(answered) : undefined;
      if (!gate) throw new Error('Approval did not leave an answered gate');
      await store.resumeWorkflowRun(id, { kind: 'answered', ...gate });
      await store.completeWorkflowRun(id, { duration_ms: 0 });
      store.resumeWorkflowRun = async () => {
        if (kind === 'ordinary') throw new Error('Run is completed in another process');
        throw new Error('Resume refused', {
          cause: new WorkflowNotResumableError(
            kind === 'other-run' ? 'another-run' : id,
            kind === 'failed' ? 'failed' : 'completed'
          ),
        });
      };
    });
    try {
      const { workflowApproveCommand } = await import('./workflow');
      await expect(workflowApproveCommand(host, runId)).rejects.toThrow(
        "Approved but failed to resume workflow 'raced'"
      );
      expect(log.mock.calls.flat().join('\n')).not.toContain('has already continued');
    } finally {
      log.mockRestore();
    }
  }
);

test('approve still fails when the run was cancelled before its inline resume', async () => {
  const { host, runId, log } = await approveAfter(async (store, id) => {
    await store.cancelWorkflowRun(id);
  });
  try {
    const { workflowApproveCommand } = await import('./workflow');
    await expect(workflowApproveCommand(host, runId)).rejects.toThrow(
      "Approved but failed to resume workflow 'raced'"
    );

    expect(log.mock.calls.flat()).not.toContain(
      `Run ${runId} is already continuing in another process.`
    );
  } finally {
    log.mockRestore();
  }
}, 30_000);

test.each(['paused', 'failed'] as const)(
  'approve still fails on a %s resource refusal',
  async refusal => {
    const { host, runId, log } = await approveAfter(async (store, id) => {
      store.resumeWorkflowRun = async () => {
        throw new WorkflowResourceBusyError(id, { kind: 'run', id: 'holder' }, refusal);
      };
    });
    try {
      const { workflowApproveCommand } = await import('./workflow');
      await expect(workflowApproveCommand(host, runId)).rejects.toThrow(
        "Approved but failed to resume workflow 'raced'"
      );
      expect(log.mock.calls.flat().join('\n')).not.toContain('The answer was recorded.');
    } finally {
      log.mockRestore();
    }
  }
);

const ENDED = "Ended by the workflow at node 'stop': ended by the test";
const REJECTED = "Ended by the workflow at node 'stop': rejected by the test";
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

/**
 * Run `halted`, made of `nodes`, with `workflow run` on a fresh host; `ran` is what it threw,
 * if anything.
 */
async function runHalted(nodes: string): Promise<{
  host: WorkflowHost;
  project: string;
  runId: string;
  ran: unknown;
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
  const { workflowRunCommand } = await import('./workflow');
  const ran = await outcomeOf(
    workflowRunCommand(host, project, 'halted', 'go', {
      folder: true,
      noWorktree: true,
      quiet: true,
    })
  );
  const run = (await host.deps.store.listWorkflowRuns()).runs[0];
  if (!run) throw new Error('Run not recorded');
  return { host, project, runId: run.id, ran, log };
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

test('workflow run names the cancel node that ended the run and exits 0', async () => {
  const { host, runId, ran, log } = await runHalted(
    '  - id: stop\n    cancel: ended by the test\n'
  );
  try {
    expect(ran).toBeUndefined();
    expect((await host.deps.store.getWorkflowRun(runId))?.status).toBe('cancelled');
    expect(seen(log, ran)).toContain(ENDED);
  } finally {
    log.mockRestore();
  }
}, 30_000);

test('workflow resume names the cancel node the resumed run reached and exits 0', async () => {
  // The first attempt fails and leaves `once` behind, so the resumed attempt passes `go`.
  const { host, project, runId, log } = await runHalted(
    '  - id: go\n    bash: "test -f once || { touch once; exit 1; }"\n' + STOP
  );
  try {
    expect((await host.deps.store.getWorkflowRun(runId))?.status).toBe('failed');
    log.mockClear();
    const { workflowResumeCommand } = await import('./workflow');
    const resumed = await outcomeOf(workflowResumeCommand(host, runId, false, project));
    expect(resumed).toBe(0);
    expect((await host.deps.store.getWorkflowRun(runId))?.status).toBe('cancelled');
    expect(seen(log, resumed)).toContain(ENDED);
  } finally {
    log.mockRestore();
  }
}, 30_000);

test('reject names the cancel node that ended the run, with no retry advice, and exits 0', async () => {
  const { host, runId, log } = await pauseHaltedRun();
  try {
    log.mockClear();
    const { workflowRejectCommand } = await import('./workflow');
    const rejected = await outcomeOf(workflowRejectCommand(host, runId, 'no'));
    const said = seen(log, rejected);
    expect(rejected).toBe(0);
    expect((await host.deps.store.getWorkflowRun(runId))?.status).toBe('cancelled');
    expect(said).toContain(REJECTED);
    expect(said).not.toContain('failed to resume');
    expect(said).not.toContain('to retry');
  } finally {
    log.mockRestore();
  }
}, 30_000);

test.each<[string, string, (host: WorkflowHost, runId: string) => Promise<number>]>([
  [
    'approve',
    '    wait:\n      form: approval\n      attention: approve or reject\n',
    async (host, runId) => (await import('./workflow')).workflowApproveCommand(host, runId),
  ],
  [
    'answer',
    '    wait:\n      attention: Ship it?\n',
    async (host, runId) => {
      const paused = await host.deps.store.getWorkflowRun(runId);
      const attention = paused ? runAttention(paused) : null;
      if (attention?.kind !== 'attention') throw new Error('Run not awaiting an answer');
      const { workflowAnswerCommand } = await import('./workflow');
      return workflowAnswerCommand(host, runId, attention.occurrence, { choose: [] }, 'yes');
    },
  ],
  [
    'respond',
    '    wait:\n      attention: Go again?\n      form: select\n      options:\n        - { id: again }\n        - { id: skip }\n',
    async (host, runId) =>
      (await import('./workflow')).workflowRespondCommand(host, runId, 'again'),
  ],
])(
  '%s names the cancel node its response led to, with no retry advice, and exits 0',
  async (_command, wait, respond) => {
    const { host, runId, log } = await runHalted(`  - id: go\n${wait}${STOP}`);
    try {
      expect((await host.deps.store.getWorkflowRun(runId))?.status).toBe('paused');
      log.mockClear();
      const answered = await outcomeOf(respond(host, runId));
      const said = seen(log, answered);
      expect(answered).toBe(0);
      expect((await host.deps.store.getWorkflowRun(runId))?.status).toBe('cancelled');
      expect(said).toContain(ENDED);
      expect(said).not.toContain('failed to resume');
      expect(said).not.toContain('to retry');
    } finally {
      log.mockRestore();
    }
  },
  30_000
);

test('wake continues a recorded reject to the cancel node and reports cancelled_by_node', async () => {
  const { host, runId, log } = await pauseHaltedRun();
  const stdout = spyOnJsonStdout();
  try {
    const { workflowRejectCommand } = await import('./workflow');
    // `--json` records the reject and returns; only the wake continues the run.
    expect(await workflowRejectCommand(host, runId, 'no', true)).toBe(0);
    expect((await host.deps.store.getWorkflowRun(runId))?.status).toBe('paused');
    stdout.mockClear();
    const { workflowContinuationCommand } = await import('./workflow-continuations');
    expect(await workflowContinuationCommand(host, 'wake', [], { json: true })).toBe(0);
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
