// @archon-test-isolated
import { resolveBashPath } from '@archon/git';
import { type WorktreeDisposition } from '../schemas/terminal-record';
import { describe, it, expect, beforeEach, afterEach, mock } from 'bun:test';
import { mkdir, readFile } from 'fs/promises';
import { removeTempTree } from '@archon/paths/test-utils';
import { join } from 'path';
import { tmpdir } from 'os';
import {
  mockLogFn,
  type MockWorkflowStore,
  createMockStore,
  mockClaudeCapabilities,
  mockSendQueryDag,
  mockGetAgentProviderDag,
  type MockWorkflowDeps,
  createMockDeps,
  type MockWorkflowPlatform,
  createMockPlatform,
  deliveredMessages,
  persistedEvents,
  dagOptions,
  makeWorkflowRun,
  readTranscript,
} from './test-utils';
import { executeDagWorkflow } from '../dag-executor';
import { ParentStatusReadError } from '../parent-status-read';
import { getWorkflowEventEmitter, type WorkflowEmitterEvent } from '../event-emitter';
import type { DagNode, ExecNode, WorkflowRun } from '../schemas';
import type { OffBranch } from '../schemas/start-checkout';

describe('executeDagWorkflow -- final status derivation', () => {
  // Invariant: if ANY non-skipped node has failed status, the run must be
  // marked 'failed' — never 'completed' — regardless of how many other nodes
  // succeeded. This covers the anyFailed branch in executeDagWorkflow
  // (dag-executor.ts ~line 2956), which had no direct test coverage.
  let testDir: string;

  beforeEach(async () => {
    testDir = join(
      tmpdir(),
      `dag-status-test-${Date.now()}-${Math.random().toString(36).slice(2)}`
    );
    await mkdir(testDir, { recursive: true });

    mockSendQueryDag.mockClear();
    mockGetAgentProviderDag.mockClear();
    mockSendQueryDag.mockImplementation(async function* () {
      yield { type: 'agent_message_chunk', text: 'DAG AI response' };
      yield { type: 'result', sessionId: 'dag-session-id' };
    });
    mockGetAgentProviderDag.mockImplementation(() => ({
      sendQuery: mockSendQueryDag,
      checkCredential: async () => ({ state: 'not_checked' as const, source: 'native' as const }),
      listModels: async () => ({ state: 'unsupported' as const }),
      getType: () => 'claude',
      getCapabilities: mockClaudeCapabilities,
    }));
  });

  afterEach(async () => {
    await removeTempTree(testDir);
  });

  it('one success + one independent failure -> failWorkflowRun, not completeWorkflowRun', async () => {
    const mockStore = createMockStore();
    const mockDeps = createMockDeps(mockStore);
    const platform = createMockPlatform();
    const workflowRun = makeWorkflowRun('dag-status-run-1');

    const nodes: DagNode[] = [
      { id: 'pass', kind: 'exec', runtime: 'sh', script: 'echo ok' } as ExecNode,
      { id: 'fail', kind: 'exec', runtime: 'sh', script: 'exit 1' } as ExecNode,
    ];

    await executeDagWorkflow(
      dagOptions({
        deps: mockDeps,
        platform,
        conversationId: 'conv-status',
        cwd: testDir,
        workflow: { name: 'status-test', nodes },
        workflowRun,
      })
    );

    expect((mockStore.failWorkflowRun as ReturnType<typeof mock>).mock.calls.length).toBe(1);
    expect((mockStore.completeWorkflowRun as ReturnType<typeof mock>).mock.calls.length).toBe(0);
    expect(mockStore.failWorkflowRun).toHaveBeenCalledWith(
      expect.anything(),
      expect.stringContaining('fail'),
      { scheduledResume: undefined, exitReason: 'node_error' }
    );
    expect(mockStore.createWorkflowEvent).not.toHaveBeenCalledWith(
      expect.objectContaining({ event_type: 'workflow_failed' })
    );

    // The run tail tells the operator the run failed and which node did it. The
    // node's own error text is the subprocess's, so the assertion pins the
    // sentence the executor owns and the node it names.
    expect(deliveredMessages(platform)).toEqual([
      "❌ DAG workflow 'status-test' completed with failures: 'fail' (exec_failed): Bash node 'fail' failed " +
        `[exit 1] running '${resolveBashPath()}': no diagnostic output`,
    ]);
  });

  it('trigger_rule: none_failed_min_one_success skips dependent node + anyFailed still marks run failed', async () => {
    const mockStore = createMockStore();
    const mockDeps = createMockDeps(mockStore);
    const platform = createMockPlatform();
    const workflowRun = makeWorkflowRun('dag-status-run-3');

    // Layer 1: A and B run in parallel. B fails.
    // Layer 2: C depends on B with trigger_rule: none_failed_min_one_success — so C is skipped.
    // Expected: anyFailed=true (from B), so run must be marked failed even though C is only skipped.
    const nodes: DagNode[] = [
      { id: 'a', kind: 'exec', runtime: 'sh', script: 'echo a' } as ExecNode,
      { id: 'b', kind: 'exec', runtime: 'sh', script: 'exit 1' } as ExecNode,
      {
        id: 'c',
        kind: 'exec',
        runtime: 'sh',
        script: 'echo c',
        depends_on: ['b'],
        trigger_rule: 'none_failed_min_one_success',
      } as ExecNode,
    ];

    await executeDagWorkflow(
      dagOptions({
        deps: mockDeps,
        platform,
        conversationId: 'conv-status',
        cwd: testDir,
        workflow: { name: 'status-test-skip', nodes },
        workflowRun,
      })
    );

    expect((mockStore.failWorkflowRun as ReturnType<typeof mock>).mock.calls.length).toBe(1);
    expect((mockStore.completeWorkflowRun as ReturnType<typeof mock>).mock.calls.length).toBe(0);
    expect(mockStore.failWorkflowRun).toHaveBeenCalledWith(
      expect.anything(),
      expect.stringContaining('b'),
      { scheduledResume: undefined, exitReason: 'node_error' }
    );
  });
});

// ───────────────────────────────────────────────────────────────────────────
// Terminal reasons and node failure kinds
//
// Terminal run telemetry is projected by the run store from the durable log, so the
// engine's job is to record WHY: the exit reason on the terminal write and the failure
// kind on each node_failed row. Each test varies the failing node and reads what the
// engine actually handed the store.
// ───────────────────────────────────────────────────────────────────────────
describe('executeDagWorkflow -- terminal reasons and failure kinds', () => {
  let testDir: string;

  beforeEach(async () => {
    testDir = join(
      tmpdir(),
      `dag-reason-test-${Date.now()}-${Math.random().toString(36).slice(2)}`
    );
    await mkdir(testDir, { recursive: true });
    mockSendQueryDag.mockClear();
    mockGetAgentProviderDag.mockClear();
    mockGetAgentProviderDag.mockImplementation(() => ({
      sendQuery: mockSendQueryDag,
      checkCredential: async () => ({ state: 'not_checked' as const, source: 'native' as const }),
      listModels: async () => ({ state: 'unsupported' as const }),
      getType: () => 'claude',
      getCapabilities: mockClaudeCapabilities,
    }));
  });

  afterEach(async () => {
    // The bash-timeout case can leave its killed shell's `sleep` holding the directory on
    // Windows; a raw rm fails that passing test with EBUSY.
    await removeTempTree(testDir);
  });

  async function runDag(
    nodes: DagNode[],
    prepareStore?: (store: MockWorkflowStore) => void
  ): Promise<{
    store: MockWorkflowStore;
    failureKinds: Record<string, unknown>;
    messages: string[];
  }> {
    const store = createMockStore();
    prepareStore?.(store);
    const platform = createMockPlatform();
    await executeDagWorkflow(
      dagOptions({
        deps: createMockDeps(store),
        platform,
        cwd: testDir,
        workflow: { name: 'dag-reasons', nodes },
        workflowRun: makeWorkflowRun(),
      })
    );
    const failureKinds: Record<string, unknown> = {};
    for (const [event] of store.createWorkflowEvent.mock.calls) {
      if (event.event_type !== 'node_failed' || !event.step_name) continue;
      failureKinds[event.step_name] = (event.data as Record<string, unknown>).failure_kind;
    }
    return { store, failureKinds, messages: deliveredMessages(platform) };
  }

  function failOptions(store: MockWorkflowStore): unknown {
    expect(store.failWorkflowRun).toHaveBeenCalledTimes(1);
    return store.failWorkflowRun.mock.calls[0][2];
  }

  it('a first-node failure is a node_error, and a non-zero bash exit is exec_failed', async () => {
    const { store, failureKinds } = await runDag([
      { id: 'lint', kind: 'exec', runtime: 'sh', script: 'echo "3 problems" >&2; exit 1' },
    ]);
    expect(failureKinds).toEqual({ lint: 'exec_failed' });
    expect(failOptions(store)).toMatchObject({ exitReason: 'node_error' });
  });

  it('a run in which nothing completed records the whole error, and sends only its summary', async () => {
    const failedEvents: WorkflowEmitterEvent[] = [];
    const unsubscribe = getWorkflowEventEmitter().subscribe(event => {
      if (event.type === 'workflow_failed') failedEvents.push(event);
    });
    const { store, messages } = await runDag([
      {
        id: 'begin',
        kind: 'exec',
        runtime: 'sh',
        script: 'printf "line one\\nline two\\nfix it: run setup first" >&2; exit 3',
      },
    ]);
    unsubscribe();
    const recorded = store.failWorkflowRun.mock.calls[0]?.[1];
    expect(recorded).toStartWith("DAG workflow 'dag-reasons' failed: 'begin' (exec_failed): ");
    expect(recorded).toContain('line one\nline two\nfix it: run setup first');
    const sent =
      "DAG workflow 'dag-reasons' failed: node begin (exec_failed) failed. " +
      '0 downstream nodes were skipped.';
    expect(messages.at(-1)).toBe(`❌ ${sent}`);
    expect(failedEvents).toMatchObject([{ error: sent }]);
  });

  it('a bash timeout is recorded as timeout, not re-read from its message', async () => {
    const { failureKinds } = await runDag([
      { id: 'slow', kind: 'exec', runtime: 'sh', script: 'sleep 5', timeout: 100 },
    ]);
    expect(failureKinds).toEqual({ slow: 'timeout' });
  });

  it('a prompt that returns prose for a declared output_format is schema_unmet', async () => {
    mockSendQueryDag.mockImplementation(async function* () {
      yield { type: 'agent_message_chunk', text: 'Sure, here is my answer in prose.' };
      yield { type: 'result', sessionId: 'sid-prose' };
    });
    const { failureKinds, messages } = await runDag([
      {
        id: 'classify',
        kind: 'agent',
        source: { kind: 'inline', prompt: 'Classify.' },
        output_format: { type: 'object', properties: { kind: { type: 'string' } } },
        retry: { max_attempts: 1, on_error: 'transient' },
      },
    ]);
    expect(failureKinds).toEqual({ classify: 'schema_unmet' });
    // The run's summary names the recorded kind, the value a retry policy targets.
    expect(messages.at(-1)).toBe(
      "❌ DAG workflow 'dag-reasons' failed: node classify (schema_unmet) failed. " +
        '0 downstream nodes were skipped.'
    );
  });

  it('an untyped provider error is unknown, whatever its message says', async () => {
    mockSendQueryDag.mockImplementation(async function* () {
      yield { type: 'agent_message_chunk', text: 'partial' };
      throw new Error('401 unauthorized: invalid api key');
    });
    const { failureKinds } = await runDag([
      {
        id: 'step',
        kind: 'agent',
        source: { kind: 'inline', prompt: 'Do thing.' },
        retry: { max_attempts: 1, delay_ms: 1 },
      },
    ]);
    expect(failureKinds).toEqual({ step: 'unknown' });
    // unknown is retried only under on_error: all.
    expect(mockSendQueryDag).toHaveBeenCalledTimes(1);
  });

  it('an AI node that idles out after output is retried as a transient timeout', async () => {
    mockSendQueryDag.mockImplementation(async function* (
      _prompt: string,
      _cwd: string,
      _resumeSessionId?: string,
      options?: { abortSignal?: AbortSignal }
    ) {
      yield { type: 'agent_message_chunk', text: 'Here is the analysis result.' };
      await new Promise<void>(resolve => {
        options?.abortSignal?.addEventListener('abort', () => resolve());
      });
    });
    const { failureKinds } = await runDag([
      {
        id: 'step',
        kind: 'agent',
        source: { kind: 'inline', prompt: 'Do thing.' },
        idle_timeout: 50,
        retry: { max_attempts: 1, delay_ms: 1 },
      },
    ]);
    expect(failureKinds).toEqual({ step: 'timeout' });
    expect(mockSendQueryDag).toHaveBeenCalledTimes(2);
  });

  it('a config failure is never retried, even under on_error: all', async () => {
    const { store, failureKinds } = await runDag([
      {
        id: 'step',
        kind: 'agent',
        source: { kind: 'command', name: 'does-not-exist' },
        retry: { max_attempts: 2, delay_ms: 1, on_error: 'all' },
      },
    ]);
    expect(failureKinds).toEqual({ step: 'config' });
    const failedRows = store.createWorkflowEvent.mock.calls.filter(
      ([event]) => event.event_type === 'node_failed' && event.step_name === 'step'
    );
    expect(failedRows).toHaveLength(1);
  });

  it('a cancelled node is never retried, even under on_error: all', async () => {
    let streamStarted = false;
    mockSendQueryDag.mockImplementation(async function* () {
      streamStarted = true;
      yield { type: 'agent_message_chunk', text: 'partial' };
      yield { type: 'agent_message_chunk', text: 'MUST NOT BE REACHED' };
    });
    const { failureKinds } = await runDag(
      [
        {
          id: 'step',
          kind: 'agent',
          source: { kind: 'inline', prompt: 'Do thing.' },
          retry: { max_attempts: 2, delay_ms: 1, on_error: 'all' },
        },
      ],
      store => {
        store.getWorkflowRunStatus.mockImplementation(() =>
          Promise.resolve(streamStarted ? 'cancelled' : 'running')
        );
      }
    );
    expect(failureKinds).toEqual({ step: 'cancelled' });
    expect(mockSendQueryDag).toHaveBeenCalledTimes(1);
  });

  it('a loop that exhausts max_iterations is max_iterations', async () => {
    mockSendQueryDag.mockImplementation(async function* () {
      yield { type: 'agent_message_chunk', text: 'Still working...' };
      yield { type: 'result', sessionId: 'loop-session' };
    });
    const { failureKinds } = await runDag([
      {
        id: 'my-loop',
        kind: 'loop',
        loop: { fresh_context: false, prompt: 'Do task.', until_bash: 'false', max_iterations: 2 },
      },
    ]);
    expect(failureKinds).toEqual({ 'my-loop': 'max_iterations' });
  });

  it('a node whose provider cannot be prepared is config', async () => {
    mockGetAgentProviderDag.mockImplementation(() => {
      throw new Error('provider not registered');
    });
    const { failureKinds } = await runDag([
      { id: 'step', kind: 'agent', source: { kind: 'inline', prompt: 'Do thing.' } },
    ]);
    expect(failureKinds).toEqual({ step: 'config' });
  });
});

// ───────────────────────────────────────────────────────────────────────────
// Terminal status write ordering (#2910 R3)
// ───────────────────────────────────────────────────────────────────────────
describe('executeDagWorkflow -- side effects survive a failed terminal write', () => {
  let testDir: string;

  beforeEach(async () => {
    testDir = join(
      tmpdir(),
      `dag-terminal-order-${Date.now()}-${Math.random().toString(36).slice(2)}`
    );
    await mkdir(testDir, { recursive: true });
  });

  afterEach(async () => {
    await removeTempTree(testDir);
  });

  /** One always-succeeding bash node, so the run reaches the completion site. */
  const okNode: ExecNode = { id: 'ok', kind: 'exec', runtime: 'sh', script: 'echo done' };
  /** One always-failing bash node, so the run reaches the node-failure site. */
  const badNode: ExecNode = { id: 'bad', kind: 'exec', runtime: 'sh', script: 'exit 3' };

  async function run(
    store: MockWorkflowStore,
    platform: MockWorkflowPlatform,
    nodes: DagNode[],
    emitted: string[]
  ): Promise<unknown> {
    const workflowRun = makeWorkflowRun('terminal-order-run');
    const unsubscribe = getWorkflowEventEmitter().subscribe((event: WorkflowEmitterEvent) => {
      if ('runId' in event && event.runId === workflowRun.id) emitted.push(event.type);
    });
    try {
      return await executeDagWorkflow(
        dagOptions({
          deps: createMockDeps(store),
          platform,
          conversationId: 'conv-terminal-order',
          cwd: testDir,
          workflow: { name: 'terminal-order', nodes },
          workflowRun,
        })
      );
    } finally {
      unsubscribe();
    }
  }

  it('mixed layer rejections preserve terminal rollback after successful siblings settle', async () => {
    const store = createMockStore();
    const cause = new Error('cancel record failed');
    const nodeFailure = new Error('node storage offline');
    let siblingSettled = false;
    store.cancelWorkflowRun = mock(async () => {
      throw cause;
    });
    store.persistWorkflowEvent = mock(async event => {
      if (event.event_type === 'node_started' && event.step_name === 'ok') throw nodeFailure;
      if (event.event_type === 'node_completed' && event.step_name === 'sibling') {
        await new Promise(resolve => setTimeout(resolve, 5));
        siblingSettled = true;
      }
      await store.createWorkflowEvent(event);
    });
    mockLogFn.mockClear();
    await expect(
      run(
        store,
        createMockPlatform(),
        [okNode, { id: 'stop', kind: 'halt', reason: 'stop' }, { ...okNode, id: 'sibling' }],
        []
      )
    ).rejects.toMatchObject({ name: 'TerminalStatusWriteError', cause });
    expect(siblingSettled).toBe(true);
    expect(store.failWorkflowRun).not.toHaveBeenCalled();
    expect(store.completeWorkflowRun).not.toHaveBeenCalled();
    expect(mockLogFn).toHaveBeenCalledWith(
      { err: expect.objectContaining({ cause: nodeFailure }), workflowRunId: 'terminal-order-run' },
      'dag.join_secondary_failure'
    );
  });

  it('an unreadable run status before the completion write leaves the run unresolved', async () => {
    const store = createMockStore();
    const cause = new Error('db down');
    // The read after the last layer passes; the one before the completion write fails.
    let readsAfterNode = 0;
    store.getWorkflowRunStatus.mockImplementation(async () => {
      if (
        persistedEvents(store).some(event => event.event_type === 'node_completed') &&
        ++readsAfterNode === 2
      ) {
        throw cause;
      }
      return 'running';
    });
    const error = await run(store, createMockPlatform(), [okNode], []).catch(
      (error: unknown) => error
    );
    expect(error).toBeInstanceOf(ParentStatusReadError);
    if (!(error instanceof ParentStatusReadError)) throw new Error('Expected interruption');
    expect(error.cause).toBe(cause);
    expect(error.workflowRunId).toBe('terminal-order-run');
    // The completion read names the run's workflow, not a node.
    expect(error.nodeId).toBe('dag-test');
    expect(store.completeWorkflowRun).not.toHaveBeenCalled();
    expect(store.failWorkflowRun).not.toHaveBeenCalled();
    expect(store.cancelWorkflowRun).not.toHaveBeenCalled();
  });

  it('propagates halt cancellation rollback without a compensating failure', async () => {
    const store = createMockStore();
    store.cancelWorkflowRun = mock(async () => {
      throw new Error('cancel record failed');
    });
    await expect(
      run(store, createMockPlatform(), [{ id: 'stop', kind: 'halt', reason: 'stop' }], [])
    ).rejects.toThrow('Failed to persist terminal workflow status: cancel record failed');
    expect(store.failWorkflowRun).not.toHaveBeenCalled();
    expect(store.completeWorkflowRun).not.toHaveBeenCalled();
  });

  it('propagates a loop_group body halt write failure after paid work', async () => {
    const store = createMockStore();
    const cause = new Error('cancel record failed');
    store.cancelWorkflowRun = mock(async () => {
      throw cause;
    });
    mockSendQueryDag.mockClear();
    mockSendQueryDag.mockImplementation(async function* () {
      yield { type: 'agent_message_chunk', text: 'Paid work.' };
      yield {
        type: 'result',
        sessionId: 'halt-body-session',
        cost: 0.05,
        tokens: { input: 100, output: 10 },
      };
    });
    mockGetAgentProviderDag.mockImplementation(() => ({
      sendQuery: mockSendQueryDag,
      checkCredential: async () => ({ state: 'not_checked' as const, source: 'native' as const }),
      listModels: async () => ({ state: 'unsupported' as const }),
      getType: () => 'claude',
      getCapabilities: mockClaudeCapabilities,
    }));
    await expect(
      run(
        store,
        createMockPlatform(),
        [
          {
            id: 'grp',
            kind: 'loop_group',
            loop_group: {
              until_bash: 'false',
              max_iterations: 2,
              fresh_context: false,
              nodes: [
                { id: 'work', kind: 'agent', source: { kind: 'inline', prompt: 'Work.' } },
                { id: 'stop', kind: 'halt', reason: 'stop', depends_on: ['work'] },
              ],
            },
          },
        ],
        []
      )
    ).rejects.toMatchObject({ name: 'TerminalStatusWriteError', cause });
    expect(mockSendQueryDag).toHaveBeenCalledTimes(1);
    expect(
      persistedEvents(store).find(
        event => event.event_type === 'node_completed' && event.step_name === 'grp.work'
      )?.data?.cost_usd
    ).toBe(0.05);
    expect(store.cancelWorkflowRun).toHaveBeenCalledTimes(1);
    expect(store.failWorkflowRun).not.toHaveBeenCalled();
    expect(store.completeWorkflowRun).not.toHaveBeenCalled();
  });

  it('awaits committed node lifecycle before the run terminal write', async () => {
    const store = createMockStore();
    const committed: string[] = [];
    store.persistWorkflowEvent = mock(async event => {
      await new Promise(resolve => setTimeout(resolve, 5));
      committed.push(event.event_type);
    });
    store.completeWorkflowRun = mock(async () => {
      expect(committed).toEqual(['node_started', 'node_completed']);
      return { startReceipts: [] };
    });
    await run(store, createMockPlatform(), [okNode], []);
    expect(store.completeWorkflowRun).toHaveBeenCalledTimes(1);
  });

  it('does not retry or report success when node completion cannot be stored', async () => {
    const store = createMockStore();
    store.persistWorkflowEvent = mock(async event => {
      if (event.event_type === 'node_completed') throw new Error('storage offline');
    });
    const emitted: string[] = [];
    await expect(
      run(
        store,
        createMockPlatform(),
        [{ ...okNode, retry: { max_attempts: 2, on_error: 'all', delay_ms: 1 } }],
        emitted
      )
    ).rejects.toThrow('Could not persist node_completed for ok: storage offline');
    expect(
      store.persistWorkflowEvent.mock.calls.filter(([event]) => event.event_type === 'node_started')
    ).toHaveLength(1);
    expect(store.completeWorkflowRun).not.toHaveBeenCalled();
    expect(emitted).not.toContain('node_completed');
  });

  it.each(['agent', 'script', 'loop'] as const)(
    'does not retry successful %s work when its completion write rejects',
    async kind => {
      const store = createMockStore();
      const cause = new Error('completion storage rejected');
      store.persistWorkflowEvent = mock(async event => {
        if (event.event_type === 'node_completed') throw cause;
        await store.createWorkflowEvent(event);
      });
      mockSendQueryDag.mockClear();
      mockSendQueryDag.mockImplementation(async function* () {
        yield { type: 'agent_message_chunk', text: 'DONE' };
        yield {
          type: 'result',
          sessionId: 'completion-test',
          cost: 0.25,
          tokens: { input: 100, output: 20 },
        };
      });
      mockGetAgentProviderDag.mockImplementation(() => ({
        sendQuery: mockSendQueryDag,
        checkCredential: async () => ({ state: 'not_checked' as const, source: 'native' as const }),
        listModels: async () => ({ state: 'unsupported' as const }),
        getType: () => 'claude',
        getCapabilities: mockClaudeCapabilities,
      }));
      const retry = { max_attempts: 2, on_error: 'all' as const, delay_ms: 1 };
      const node: DagNode =
        kind === 'agent'
          ? { id: 'work', kind: 'agent', source: { kind: 'inline', prompt: 'finish once' }, retry }
          : kind === 'loop'
            ? {
                id: 'work',
                kind: 'loop',
                loop: {
                  prompt: 'finish once',
                  until_bash: 'true',
                  max_iterations: 3,
                  fresh_context: false,
                },
                retry: { max_attempts: 2, delay_ms: 1 },
              }
            : {
                id: 'work',
                kind: 'exec',
                runtime: 'bun',
                script:
                  'import { appendFileSync } from "node:fs"; appendFileSync("workload-count", "x"); console.log("done");',
                retry,
              };
      const emitted: string[] = [];
      await expect(run(store, createMockPlatform(), [node], emitted)).rejects.toMatchObject({
        name: 'NodeEventWriteError',
        cause,
      });
      if (kind !== 'script') expect(mockSendQueryDag).toHaveBeenCalledTimes(1);
      else expect(await readFile(join(testDir, 'workload-count'), 'utf8')).toBe('x');
      expect(
        store.persistWorkflowEvent.mock.calls.filter(
          ([event]) => event.event_type === 'node_failed'
        )
      ).toHaveLength(0);
      expect(emitted).not.toContain('node_completed');
      expect(store.completeWorkflowRun).not.toHaveBeenCalled();
    }
  );

  // A reader of workflow_completed (the chat host re-reads the run for its outcome) must
  // find the completion stored, since the outcome lands only in that write (#5660).
  it('emits workflow_completed after the completion write', async () => {
    const store = createMockStore();
    const emitted: string[] = [];
    store.completeWorkflowRun = mock(async () => {
      emitted.push('completion_stored');
      return { startReceipts: [] };
    });

    await run(store, createMockPlatform(), [okNode], emitted);

    expect(emitted.slice(-2)).toEqual(['completion_stored', 'workflow_completed']);
  });

  it('still emits workflow_completed and telemetry when the completion write rejects', async () => {
    const store = createMockStore();
    store.completeWorkflowRun = mock(async () => {
      throw new Error('completion write failed');
    });
    const emitted: string[] = [];

    await expect(run(store, createMockPlatform(), [okNode], emitted)).rejects.toThrow(
      'Failed to persist terminal workflow status'
    );

    expect(emitted).toContain('workflow_completed');
  });

  it.each([false, true])(
    'withholds live failure but unregisters the run when the failure write rejects (successful sibling: %s)',
    async successfulSibling => {
      const store = createMockStore();
      store.failWorkflowRun = mock(async () => {
        throw new Error('failure write failed');
      });
      const platform = createMockPlatform();
      const emitted: string[] = [];
      const emitter = getWorkflowEventEmitter();
      emitter.registerRun('terminal-order-run', 'conv-terminal-order');

      await expect(
        run(store, platform, [...(successfulSibling ? [okNode] : []), badNode], emitted)
      ).rejects.toThrow('Failed to persist terminal workflow status');

      expect(emitted).not.toContain('workflow_failed');
      expect(emitter.getConversationId('terminal-order-run')).toBeUndefined();
      const sent = platform.sendMessage.mock.calls.map(c => c[1]);
      expect(
        sent.some(m => m.includes(successfulSibling ? 'completed with failures' : 'failed: node'))
      ).toBe(true);
    }
  );

  it('announces the failure kind the failure write recorded', async () => {
    const store = createMockStore();
    store.failWorkflowRun = mock(async () => ({
      failed: true,
      failureKind: 'schema_unmet' as const,
    }));
    const announced: WorkflowEmitterEvent[] = [];
    const unsubscribe = getWorkflowEventEmitter().subscribe(event => {
      if (event.type === 'workflow_failed') announced.push(event);
    });
    try {
      await run(store, createMockPlatform(), [badNode], []);
    } finally {
      unsubscribe();
    }
    expect(announced).toEqual([expect.objectContaining({ failureKind: 'schema_unmet' })]);
  });

  it.each([false, true])(
    'announces no failure another writer already committed (successful sibling: %s)',
    async successfulSibling => {
      const store = createMockStore();
      store.failWorkflowRun = mock(async () => ({ failed: false }));
      // A status read after the write fails, so only the write result can decide the announcement.
      store.getWorkflowRunStatus = mock(async () => {
        if (store.failWorkflowRun.mock.calls.length > 0) throw new Error('status read failed');
        return 'running' as const;
      });
      const emitted: string[] = [];

      await run(
        store,
        createMockPlatform(),
        [...(successfulSibling ? [okNode] : []), badNode],
        emitted
      );

      expect(store.failWorkflowRun).toHaveBeenCalledTimes(1);
      expect(emitted).not.toContain('workflow_failed');
    }
  );
});

describe('executeDagWorkflow -- completed run worktree release', () => {
  const proof = { envId: 'env-release', creationId: '00000000-0000-4000-8000-000000000001' };
  let testDir: string;

  beforeEach(async () => {
    testDir = join(
      tmpdir(),
      `dag-release-test-${Date.now()}-${Math.random().toString(36).slice(2)}`
    );
    await mkdir(testDir, { recursive: true });
  });

  afterEach(async () => {
    await removeTempTree(testDir);
  });

  async function complete(
    disposition: WorktreeDisposition | null,
    release: () => Promise<void> = async () => {},
    readRun: (id: string) => Promise<WorkflowRun | null> = async id =>
      makeWorkflowRun(id, { working_path: '/wt', metadata: { owned_worktree: proof } }),
    releaseChild?: () => Promise<void>
  ): Promise<{
    order: string[];
    store: MockWorkflowStore;
    released: boolean;
    seen: WorkflowRun[];
    warnings: string[];
    notices: string[];
    noticesAtComplete: string[];
  }> {
    const order: string[] = [];
    const seen: WorkflowRun[] = [];
    let released = false;
    let noticesAtComplete: string[] = [];
    const logDir = join(testDir, 'logs');
    const readNotices = async (): Promise<string[]> =>
      (await readTranscript(logDir, 'release-run-id'))
        .filter(row => row.type === 'notice')
        .map(row => String(row.content ?? ''));
    const mockDeps = createMockDeps();
    mockDeps.store.completeWorkflowRun.mockImplementation(async () => {
      order.push('complete');
      noticesAtComplete = await readNotices();
      return { startReceipts: [] };
    });
    // The in-memory run predates the proof a pre-created run's row receives later.
    mockDeps.store.getWorkflowRun.mockImplementation(readRun);
    if (releaseChild) {
      mockDeps.store.findChildRuns.mockResolvedValue([
        makeWorkflowRun('child', { status: 'completed', metadata: { owned_worktree: proof } }),
      ]);
    }
    const deps: MockWorkflowDeps<MockWorkflowStore> = {
      ...mockDeps,
      completedRunWorktree: {
        assessChildren: async (_parent, children) => {
          order.push('assess children');
          return children.map(() => ({
            path: '/wt-child',
            disposition: { disposition: 'release' },
            release: async () => {
              order.push('release child');
              await releaseChild?.();
            },
          }));
        },
        assess: async run => {
          order.push('assess');
          seen.push(run);
          return disposition;
        },
        release: async run => {
          order.push('release');
          seen.push(run);
          released = true;
          await release();
        },
      },
    };
    const platform = createMockPlatform();
    await executeDagWorkflow(
      dagOptions({
        deps,
        platform,
        conversationId: 'conv-release',
        cwd: testDir,
        workflow: {
          name: 'release-test',
          nodes: [{ id: 'only', kind: 'exec', runtime: 'sh', script: 'echo done' }],
        },
        workflowRun: makeWorkflowRun('release-run-id'),
      })
    );
    const warnings = platform.sendMessage.mock.calls
      .map(call => call[1])
      .filter(message => message.includes('Kept worktree'));
    const notices = await readNotices();
    return { order, store: mockDeps.store, released, seen, warnings, notices, noticesAtComplete };
  }

  it('records the assessment in the completion and releases only after the write', async () => {
    const { order, store, seen, warnings, notices } = await complete({ disposition: 'release' });

    expect(order).toEqual(['assess', 'complete', 'release']);
    expect(warnings).toEqual([]);
    expect(notices).toEqual([]);
    expect(seen.map(run => run.metadata.owned_worktree)).toEqual([proof, proof]);
    expect(store.completeWorkflowRun.mock.calls[0]?.[2]).toMatchObject({
      worktree_disposition: { disposition: 'release' },
    });
  });

  it('keeps a retained worktree and records why', async () => {
    const retained: WorktreeDisposition = {
      disposition: 'retained',
      reason: 'unpushed_commits',
      detail: '2 commit(s) on no remote',
    };
    const { order, store, released, warnings, notices, noticesAtComplete } =
      await complete(retained);

    expect(released).toBe(false);
    expect(order).toEqual(['assess', 'complete']);
    expect(store.completeWorkflowRun.mock.calls[0]?.[2]).toMatchObject({
      worktree_disposition: retained,
    });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('/wt');
    expect(warnings[0]).toContain('2 commit(s) on no remote');
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain('Kept worktree /wt');
    expect(notices[0]).toContain('2 commit(s) on no remote');
    expect(noticesAtComplete).toEqual(notices);
  });

  it('keeps a workspace the platform retains without a warning', async () => {
    const { warnings, notices } = await complete({
      disposition: 'retained',
      reason: 'workspace_retained',
    });

    expect(warnings).toEqual([]);
    expect(notices).toEqual([]);
  });

  it('leaves the run completed when the release fails', async () => {
    const { order, store, warnings, notices } = await complete(
      { disposition: 'release' },
      async () => {
        throw new Error('worktree is no longer releasable: uncommitted_changes');
      }
    );

    expect(order).toEqual(['assess', 'complete', 'release']);
    expect(store.failWorkflowRun).not.toHaveBeenCalled();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('no longer releasable: uncommitted_changes');
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain('Kept worktree /wt');
    expect(notices[0]).toContain('no longer releasable: uncommitted_changes');
  });

  it("releases a child's worktree after the write and before its own, and a failure stops neither", async () => {
    const { order, store, warnings } = await complete(
      { disposition: 'release' },
      undefined,
      undefined,
      async () => {
        throw new Error('child is in use');
      }
    );

    expect(order).toEqual(['assess', 'assess children', 'complete', 'release child', 'release']);
    expect(store.failWorkflowRun).not.toHaveBeenCalled();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('/wt-child');
  });

  it('completes the run without a disposition when the run cannot be re-read', async () => {
    const { order, store } = await complete({ disposition: 'release' }, undefined, async () => {
      throw new Error('store unavailable');
    });

    expect(order).toEqual(['complete']);
    expect(store.failWorkflowRun).not.toHaveBeenCalled();
    expect(store.completeWorkflowRun.mock.calls[0]?.[2]).not.toHaveProperty('worktree_disposition');
  });
});

describe('executeDagWorkflow -- a run that ends off its branch', () => {
  let testDir: string;

  beforeEach(async () => {
    testDir = join(
      tmpdir(),
      `dag-branch-test-${Date.now()}-${Math.random().toString(36).slice(2)}`
    );
    await mkdir(testDir, { recursive: true });
  });

  afterEach(async () => {
    await removeTempTree(testDir);
  });

  async function end(
    endedOffBranch: (run: WorkflowRun) => Promise<OffBranch | undefined>,
    mutatesCheckout?: false
  ): Promise<{ store: MockWorkflowStore; calls: number; starts: number }> {
    let calls = 0;
    let starts = 0;
    const mockDeps = createMockDeps();
    const deps: MockWorkflowDeps<MockWorkflowStore> = {
      ...mockDeps,
      endedOffBranch: async run => {
        calls++;
        return endedOffBranch(run);
      },
      runEndedStarts: async () => {
        starts++;
        return { receipts: [], linked: [], unread: [] };
      },
    };
    await executeDagWorkflow(
      dagOptions({
        deps,
        platform: createMockPlatform(),
        conversationId: 'conv-branch',
        cwd: testDir,
        workflow: {
          name: 'branch-test',
          nodes: [{ id: 'only', kind: 'exec', runtime: 'sh', script: 'echo done' }],
          ...(mutatesCheckout === false ? { mutates_checkout: false } : {}),
        },
        workflowRun: makeWorkflowRun('branch-run-id'),
      })
    );
    return { store: mockDeps.store, calls, starts };
  }

  it('fails the run naming both branches, before anything is handed on', async () => {
    const { store, starts } = await end(async () => ({
      path: '/wt',
      branch: 'archon/task-1',
      current: 'work',
    }));

    expect(store.completeWorkflowRun).not.toHaveBeenCalled();
    expect(starts).toBe(0);
    expect(store.failWorkflowRun).toHaveBeenCalledWith(
      'branch-run-id',
      expect.stringMatching(/'work'.*'archon\/task-1'/),
      expect.objectContaining({ exitReason: 'checkout_off_branch' })
    );
  });

  it('completes a run that ended on its branch', async () => {
    const { store, starts } = await end(async () => undefined);

    expect(store.failWorkflowRun).not.toHaveBeenCalled();
    expect(store.completeWorkflowRun).toHaveBeenCalledTimes(1);
    expect(starts).toBe(1);
  });

  it('does not check a run that declares it does not change its checkout', async () => {
    const { store, calls } = await end(async () => {
      throw new Error('not called');
    }, false);

    expect(calls).toBe(0);
    expect(store.completeWorkflowRun).toHaveBeenCalledTimes(1);
  });

  it('completes a run whose checkout cannot be read; the next start refuses it', async () => {
    const { store } = await end(async () => {
      throw new Error('fatal: not a git repository');
    });

    expect(store.failWorkflowRun).not.toHaveBeenCalled();
    expect(store.completeWorkflowRun).toHaveBeenCalledTimes(1);
  });
});
