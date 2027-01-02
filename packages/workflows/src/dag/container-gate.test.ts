// @archon-test-isolated
import { WorkflowExecutionHandoffError } from '../engine-port';
import * as nodeEventWrite from '../node-event-write';
import * as pauseModule from './pause';
import { mkdir, writeFile } from 'node:fs/promises';
import { describe, it, expect, afterEach, beforeEach, mock, spyOn } from 'bun:test';
import { removeTempTree } from '@archon/paths/test-utils';
import { dagNodeSchema, isWorkflowWaitContext } from '../schemas';
import { join } from 'path';
import { tmpdir } from 'os';
import {
  type MockWorkflowEventCollector,
  createMockStore,
  createMockDeps,
  createMockPlatform,
  persistedEvents,
  ready,
  mockLogger,
  mockSendQueryDag,
  stubMissingContainer,
  dagOptions,
  makeWorkflowRun,
  mockCodexCapabilities,
  mockProviderRegistry,
  withProviderCapabilities,
} from './test-utils';
import { executeDagWorkflow } from '../dag-executor';
import {
  CONTAINER_TEARDOWN_RETRY_DELAYS_MS,
  hasUnresolvedWriteback,
  releaseRunContainer,
} from './container-gate';
import type { IWorkflowStore } from '../store';
import type { ContainerWriteBackBackend } from '../container-context';
import type { WorkflowRun } from '../schemas/workflow-run';
import { createFileWorkflowStore } from '../file-store/store';
import * as sourceLoader from '../workflow-source/load';
import {
  captureWorkflowSource,
  capturedSourceRoots,
  WorkflowSourceUnavailableError,
} from '../workflow-source';
import { WriteBackApplyUncertainError, WriteBackDriftError } from '../container-context';

// ---------------------------------------------------------------------------
// Container write-back gate + suspend-on-pause (Phase C)
// ---------------------------------------------------------------------------

describe('executeDagWorkflow -- container write-back gate', () => {
  const CONTAINER_EXEC = { kind: 'container' as const, containerId: 'cid-1' };
  const wbTestDir = join(tmpdir(), `dag-wb-test-${Date.now()}`);
  // The executor creates `logs/` under the run's cwd, so this path becomes a real tree.
  const eventWrites: Promise<unknown>[] = [];
  let containerProbe: ReturnType<typeof stubMissingContainer>;
  // Every run here uses the made-up container `cid-1`. Without this stub, the checkout probe at
  // node start and at run end spawns a real `docker exec`, which can outlast a test's budget on CI.
  beforeEach(() => {
    containerProbe = stubMissingContainer();
  });
  afterEach(async () => {
    containerProbe.mockRestore();
    await Promise.all(eventWrites.splice(0));
    await removeTempTree(wbTestDir);
  });

  /** `cid-1` runs nothing; answer a loop's `until_bash` (its stdin) as `true`/`false` would. */
  function answerUntilBashInContainer(): void {
    containerProbe.mockImplementation(async (_cmd, _args, options) => {
      if (options?.input === 'true') return { stdout: '', stderr: '' };
      if (options?.input === 'false') throw Object.assign(new Error('exit 1'), { code: 1 });
      throw new Error('Error response from daemon: No such container');
    });
  }

  function trackEventWrites(store: IWorkflowStore): void {
    const create = store.createWorkflowEvent.bind(store);
    store.createWorkflowEvent = (...args) => {
      const write = create(...args);
      eventWrites.push(write);
      return write;
    };
  }

  function makeWritebackBackend(
    over?: Partial<Record<string, unknown>>
  ): ContainerWriteBackBackend {
    const backend: ContainerWriteBackBackend = {
      suspend: mock(async () => undefined),
      prepareSuspend: mock(async () => mock(async () => undefined)),
      finalize: mock(async () => ({ requiresApproval: false as boolean })),
      finalizeForApproval: mock(async () => ({
        requiresApproval: false,
        reviewDigest: 'summary-digest',
      })),
      applyChanges: mock(async () => ({
        filesApplied: 0,
        filesDeleted: 0,
        warnings: [] as string[],
      })),
      discardChanges: mock(async () => undefined),
      destroy: mock(async () => undefined),
    };
    Object.assign(backend, over);
    // The approval path asks for the digest. This reads `finalize` at call time, so a test
    // that reassigns it answers both, and its own digest wins.
    backend.finalizeForApproval = mock(async () => ({
      reviewDigest: 'summary-digest',
      ...(await backend.finalize('env-x')),
    }));
    return backend;
  }

  /** Run a single pre-completed bash node under a container context so the gate runs. */
  async function runGate(opts: {
    backend: ReturnType<typeof makeWritebackBackend>;
    writeBack?: 'approve' | 'auto';
    runMetadata?: Record<string, unknown>;
    platform?: ReturnType<typeof createMockPlatform>;
    store?: ReturnType<typeof createMockStore>;
  }): Promise<ReturnType<typeof createMockStore>> {
    const store = opts.store ?? createMockStore();
    store.getWorkflowRunStatus = mock(() => Promise.resolve('running' as const));
    store.getWorkflowRun = mock(() =>
      Promise.resolve(makeWorkflowRun('wb-run', { metadata: opts.runMetadata ?? {} }))
    );
    store.claimWriteback = mock(() => Promise.resolve({ claimed: true }));
    const deps = createMockDeps(store);
    await executeDagWorkflow(
      dagOptions({
        deps,
        ...(opts.platform ? { platform: opts.platform } : {}),
        conversationId: 'conv-wb',
        cwd: wbTestDir,
        workflow: {
          name: 'wb',
          nodes: [{ id: 'a', kind: 'exec', runtime: 'sh', script: 'echo hi' }],
        },
        workflowRun: makeWorkflowRun('wb-run'),
        priorCompletedNodes: new Map([['a', { output: 'out' }]]),
        execContext: CONTAINER_EXEC,
        containerCtx: {
          envId: 'env-x',
          writeBack: opts.writeBack ?? 'approve',
          backend: opts.backend,
        },
      })
    );
    return store;
  }

  it.each(['wait', 'writeback', 'unresolved'] as const)(
    '%s cannot be resumed until suspension has finished',
    async kind => {
      const store = await createFileWorkflowStore({ root: join(wbTestDir, 'store') });
      trackEventWrites(store);
      const created = await store.createWorkflowRun({
        workflow_name: 'ordering',
        user_message: '',
      });
      const run = await store.claimPendingWorkflowRun(created.id);
      if (!run) throw new Error('run was not claimed');
      const summary = {
        added: ['x'],
        modified: [],
        deleted: [],
        symlinks: [],
        skipped: [],
        totalCount: 1,
        truncated: false,
      };
      if (kind === 'unresolved') {
        await store.updateWorkflowRun(run.id, {
          metadata: {
            pending_writeback: { envId: 'env-x' },
            wait: wbWait(),
          },
        });
      }
      const order: string[] = [];
      const suspendStarted = Promise.withResolvers<void>();
      const releaseSuspend = Promise.withResolvers<void>();
      const backend = makeWritebackBackend({
        finalize: mock(async () => ({
          requiresApproval: true,
          changeSummary: summary,
          reviewDigest: 'summary-digest',
        })),
        suspend: mock(async () => {
          order.push('stop');
          suspendStarted.resolve();
          await releaseSuspend.promise;
          order.push('stopped');
        }),
      });
      const resumePublishedPause = async (): Promise<void> => {
        order.push('published');
        expect(await store.getWorkflowRunStatus(run.id)).toBe('paused');
        expect((await store.resumeWorkflowRun(run.id)).status).toBe('running');
        order.push('successor');
      };
      const pauseForWait = store.pauseWorkflowRunForWait.bind(store);
      store.pauseWorkflowRunForWait = async (...args) => {
        await pauseForWait(...args);
        await resumePublishedPause();
      };
      const options = dagOptions({
        deps: createMockDeps(store),
        cwd: wbTestDir,
        workflowRun: run,
        workflow: {
          name: 'ordering',
          nodes:
            kind === 'wait'
              ? [dagNodeSchema.parse({ id: 'delay', wait: { duration_ms: 60_000 } })]
              : [{ id: 'a', kind: 'exec', runtime: 'sh', script: 'echo hi' }],
        },
        priorCompletedNodes: kind === 'wait' ? undefined : new Map([['a', { output: 'out' }]]),
        execContext: CONTAINER_EXEC,
        containerCtx: { envId: 'env-x', writeBack: 'approve', backend },
      });
      const pending = executeDagWorkflow(options);
      try {
        await suspendStarted.promise;
        expect(await store.getWorkflowRunStatus(run.id)).toBe('running');
        await expect(store.resumeWorkflowRun(run.id)).rejects.toThrow();
        expect(order).toEqual(['stop']);
      } finally {
        releaseSuspend.resolve();
        await pending;
      }
      expect(order).toEqual(['stop', 'stopped', 'published', 'successor']);
      expect(await store.getWorkflowRunStatus(run.id)).toBe('running');
      expect(backend.applyChanges).not.toHaveBeenCalled();
      expect(backend.discardChanges).not.toHaveBeenCalled();
    }
  );

  async function realPauseFixture(nodes: Parameters<typeof dagOptions>[0]['workflow']['nodes']) {
    const store = await createFileWorkflowStore({ root: join(wbTestDir, 'store') });
    trackEventWrites(store);
    const created = await store.createWorkflowRun({ workflow_name: 'pause', user_message: '' });
    const run = await store.claimPendingWorkflowRun(created.id);
    if (!run) throw new Error('run was not claimed');
    const backend = makeWritebackBackend();
    const options = dagOptions({
      deps: createMockDeps(store),
      cwd: wbTestDir,
      workflowRun: run,
      workflow: { name: 'pause', nodes },
      execContext: CONTAINER_EXEC,
      containerCtx: { envId: 'env-x', writeBack: 'approve', backend },
    });
    return { store, backend, options, run };
  }

  const reviewNode = (id = 'review') =>
    dagNodeSchema.parse({ id, wait: { attention: 'Review', form: 'approval' } });

  it('releases unreadable source instead of publishing a same-layer attention wait', async () => {
    const { options, backend, store, run } = await realPauseFixture([
      reviewNode(),
      dagNodeSchema.parse({ id: 'check', runtime: 'bun', script: 'check' }),
    ]);
    const metadata = { ...run.metadata, isolation: 'container', isolation_env_id: 'env-x' };
    await store.updateWorkflowRun(run.id, { metadata });
    options.workflowRun = { ...run, metadata };
    const scripts = join(wbTestDir, '.archon', 'scripts');
    await mkdir(scripts, { recursive: true });
    await writeFile(join(scripts, 'check.ts'), 'console.log("ok")');
    const capture = await captureWorkflowSource({
      sourceRoot: wbTestDir,
      captureRoot: join(wbTestDir, 'capture'),
    });
    options.workflowSourceRoots = capturedSourceRoots(capture.anchor);
    const fault = spyOn(sourceLoader, 'assertWorkflowSourceIntegrity').mockRejectedValue(
      new WorkflowSourceUnavailableError(join(wbTestDir, 'capture'), new Error('read denied'))
    );
    try {
      expect(await executeDagWorkflow(options)).toEqual({ kind: 'source_release', released: true });
    } finally {
      fault.mockRestore();
    }
    const released = await store.getWorkflowRun(run.id);
    expect(released?.metadata.wait).toBeUndefined();
    expect(released?.metadata.source_release).toBeDefined();
    expect(backend.suspend).not.toHaveBeenCalled();
    expect(backend.prepareSuspend).toHaveBeenCalledTimes(1);
  });

  it('joins an active peer before stopping or publishing, and does not admit the next layer', async () => {
    const peerStarted = Promise.withResolvers<void>();
    const releasePeer = Promise.withResolvers<void>();
    let peerSettled = false;
    mockSendQueryDag.mockImplementationOnce(async function* () {
      peerStarted.resolve();
      await releasePeer.promise;
      peerSettled = true;
      yield { type: 'agent_message_chunk', text: 'Peer finished' };
      yield { type: 'result', sessionId: 'peer-session' };
    });
    const { store, options, backend, run } = await realPauseFixture([
      dagNodeSchema.parse({ id: 'peer', prompt: 'Slow peer' }),
      reviewNode(),
      dagNodeSchema.parse({ id: 'later', depends_on: ['review'], bash: 'echo should-not-run' }),
    ]);
    const suspendStarted = Promise.withResolvers<void>();
    const releaseSuspend = Promise.withResolvers<void>();
    backend.suspend = mock(async () => {
      expect(peerSettled).toBe(true);
      suspendStarted.resolve();
      await releaseSuspend.promise;
    });
    const head = await store.getWorkflowEventHead();
    const pending = executeDagWorkflow(options);
    try {
      await peerStarted.promise;
      expect(backend.suspend).not.toHaveBeenCalled();
      expect(await store.getWorkflowRunStatus(run.id)).toBe('running');
      releasePeer.resolve();
      await suspendStarted.promise;
      expect(await store.getWorkflowRunStatus(run.id)).toBe('running');
      await expect(store.resumeWorkflowRun(run.id)).rejects.toThrow();
    } finally {
      releasePeer.resolve();
      releaseSuspend.resolve();
      await pending;
    }
    expect(await store.getWorkflowRunStatus(run.id)).toBe('paused');
    const page = await store.readWorkflowEventsAfter(head, { limit: 100 });
    expect(page.events.filter(({ event }) => event.step_name === 'later')).toHaveLength(0);
    expect(backend.suspend).toHaveBeenCalledTimes(1);
  });

  for (const container of [false, true]) {
    it.each([
      { duration_ms: 60_000 },
      { until: '2099-01-01T00:00:00.000Z' },
      { event: 'ready', deadline_ms: 60_000 },
    ])(
      `keeps an unresolved loop-group wait paused at the iteration cap (container=${container}, %j)`,
      async wait => {
        const group = dagNodeSchema.parse({
          id: 'group',
          loop: {
            nodes: [{ id: 'delay', wait }],
            until_bash: 'false',
            max_iterations: 1,
          },
        });
        const { options, backend, store, run } = await realPauseFixture([group]);
        if (!container) {
          options.execContext = { kind: 'host' };
          options.containerCtx = undefined;
        }
        await executeDagWorkflow(options);
        const original = (await store.getWorkflowRun(run.id))?.metadata.wait;
        options.workflowRun = await store.resumeWorkflowRun(run.id);
        options.priorCompletedNodes = (
          await store.getDagResumeSnapshot(run.id)
        ).completedNodeOutputs;
        const head = await store.getWorkflowEventHead();
        await executeDagWorkflow(options);
        expect((await store.getWorkflowRun(run.id))?.metadata.wait).toEqual(original);
        expect(await store.getWorkflowRunStatus(run.id)).toBe('paused');
        expect((await store.getDagResumeSnapshot(run.id)).failedNodes.size).toBe(0);
        const page = await store.readWorkflowEventsAfter(head, { limit: 100 });
        expect(page.events.filter(({ event }) => event.event_type === 'node_failed')).toHaveLength(
          0
        );
        expect(backend.suspend).toHaveBeenCalledTimes(container ? 2 : 0);
      }
    );
  }

  it('a nested wait pause stops before completion checks or another iteration', async () => {
    const outer = dagNodeSchema.parse({
      id: 'outer',
      loop: {
        nodes: [
          {
            id: 'inner',
            loop: {
              nodes: [{ id: 'delay', wait: { duration_ms: 60_000 } }],
              until_bash: 'false',
              max_iterations: 2,
            },
          },
        ],
        until_bash: 'exit 0',
        max_iterations: 2,
      },
    });
    const { options, backend, store, run } = await realPauseFixture([outer]);
    answerUntilBashInContainer();
    await executeDagWorkflow({
      ...options,
      execContext: { kind: 'host' },
      containerCtx: undefined,
    });
    const previousWait = (await store.getWorkflowRun(run.id))?.metadata.wait;
    options.workflowRun = await store.resumeWorkflowRun(run.id);
    options.priorCompletedNodes = (await store.getDagResumeSnapshot(run.id)).completedNodeOutputs;
    const head = await store.getWorkflowEventHead();
    await executeDagWorkflow(options);
    expect(backend.suspend).toHaveBeenCalledTimes(1);
    const paused = await store.getWorkflowRun(run.id);
    expect(paused?.status).toBe('paused');
    const page = await store.readWorkflowEventsAfter(head, { limit: 100 });
    expect(page.events.filter(({ event }) => event.event_type === 'node_failed')).toHaveLength(0);
    expect(
      page.events.filter(
        ({ event }) =>
          event.event_type === 'loop_iteration_completed' && event.step_name === 'outer'
      )
    ).toHaveLength(0);
    expect(
      page.events.filter(
        ({ event }) =>
          event.event_type === 'node_completed' &&
          ['outer', 'outer.inner'].includes(event.step_name ?? '')
      )
    ).toHaveLength(0);
    expect(paused?.metadata.wait).toEqual(previousWait);
    expect(paused?.metadata.wait).toMatchObject({
      kind: 'time',
      nodeId: 'inner',
      bodyWaitId: 'delay',
      iteration: 1,
    });
    expect(
      page.events.some(
        ({ event }) =>
          event.event_type === 'node_suspended' && event.step_name === 'outer.inner.delay'
      )
    ).toBe(true);
  });

  it.each([false, true])('stages a held child pause (fan-out=%s)', async fanOut => {
    const child = dagNodeSchema.parse({
      id: 'child',
      workflow: 'child-workflow',
      ...(fanOut ? { fan_out: { items: '["a"]', max_parallel: 1, join: 'all_done' } } : {}),
    });
    const { options, backend, store, run } = await realPauseFixture([child]);
    await mkdir(join(wbTestDir, '.archon', 'workflows'), { recursive: true });
    await writeFile(
      join(wbTestDir, '.archon', 'workflows', 'child-workflow.yaml'),
      'name: child-workflow\ndescription: Child\nnodes:\n  - id: work\n    bash: echo done\n'
    );
    options.runChildWorkflow = async () => ({ childRunId: 'held-child', status: 'paused' });
    backend.suspend = mock(async () => {
      expect(await store.getWorkflowRunStatus(run.id)).toBe('running');
      await expect(store.resumeWorkflowRun(run.id)).rejects.toThrow();
    });
    const receipt = await executeDagWorkflow(options);
    expect(receipt).toMatchObject({
      kind: 'container_pause',
      pause: { kind: 'wait', context: { kind: 'children', childRunIds: ['held-child'] } },
    });
    expect(backend.suspend).toHaveBeenCalledTimes(1);
    expect((await store.getDagResumeSnapshot(run.id)).completedNodeOutputs.has('child')).toBe(
      false
    );
  });

  it.each([false, true])(
    'surfaces a post-publication error and reports suspension failure=%s after resume',
    async suspensionFails => {
      const { options, store, run, backend } = await realPauseFixture([reviewNode()]);
      if (suspensionFails) {
        backend.suspend = mock(async () => {
          throw new Error('stop failed');
        });
      }
      const head = await store.getWorkflowEventHead();
      const pause = store.pauseWorkflowRunForWait.bind(store);
      store.pauseWorkflowRunForWait = async (...args) => {
        await pause(...args);
        await store.resumeWorkflowRun(run.id);
      };
      // The pause notice is sent after the pause is published.
      const failure = new Error('notice write failed');
      const derived = spyOn(pauseModule, 'sendPauseNotice').mockRejectedValue(failure);
      try {
        await expect(executeDagWorkflow(options)).rejects.toMatchObject({
          name: WorkflowExecutionHandoffError.name,
          workflowRunId: run.id,
          cause: failure,
        });
        expect(await store.getWorkflowRunStatus(run.id)).toBe('running');
        const page = await store.readWorkflowEventsAfter(head, { limit: 100 });
        expect(
          page.events.filter(({ event }) => event.event_type === 'workflow_cleanup_warning')
        ).toHaveLength(suspensionFails ? 1 : 0);
      } finally {
        derived.mockRestore();
      }
    }
  );

  it('does not expose a continued wait when its required suspended record cannot be written', async () => {
    const { options, store, run, backend } = await realPauseFixture([
      dagNodeSchema.parse({ id: 'delay', wait: { duration_ms: 60_000 } }),
    ]);
    await executeDagWorkflow({
      ...options,
      execContext: { kind: 'host' },
      containerCtx: undefined,
    });
    options.workflowRun = await store.resumeWorkflowRun(run.id);
    options.priorCompletedNodes = (await store.getDagResumeSnapshot(run.id)).completedNodeOutputs;
    const persist = store.persistWorkflowEvent.bind(store);
    store.persistWorkflowEvent = async event => {
      if (event.event_type === 'node_suspended') throw new Error('required record rejected');
      return persist(event);
    };
    const pause = mock(store.pauseWorkflowRunForWait.bind(store));
    store.pauseWorkflowRunForWait = pause;
    await expect(executeDagWorkflow(options)).rejects.toBeInstanceOf(
      nodeEventWrite.NodeEventWriteError
    );
    expect(backend.suspend).toHaveBeenCalledTimes(1);
    expect(pause).not.toHaveBeenCalled();
    expect(await store.getWorkflowRunStatus(run.id)).toBe('running');
  });

  it('only publishes one of two competing attention waits', async () => {
    const { options, backend, store, run } = await realPauseFixture([
      reviewNode('one'),
      reviewNode('two'),
    ]);
    const pause = mock(store.pauseWorkflowRunForWait.bind(store));
    store.pauseWorkflowRunForWait = pause;
    await executeDagWorkflow(options);
    expect(pause).toHaveBeenCalledTimes(1);
    expect(backend.suspend).toHaveBeenCalledTimes(1);
    expect(await store.getWorkflowRunStatus(run.id)).toBe('paused');
  });

  it.each(['time', 'event', 'attention'] as const)(
    'records only the selected loop-group terminal %s wait as suspended',
    async kind => {
      const wait =
        kind === 'time'
          ? { duration_ms: 60_000 }
          : kind === 'event'
            ? { event: 'ready', deadline_ms: 60_000 }
            : { attention: 'Continue?', form: 'approval' };
      const { options, store, run } = await realPauseFixture(
        ['selected', 'deferred'].map(id =>
          dagNodeSchema.parse({
            id,
            loop: {
              until_bash: 'false',
              max_iterations: 1,
              nodes: [{ id: 'hold', wait }],
            },
          })
        )
      );
      await executeDagWorkflow(options);
      const current = await store.getWorkflowRun(run.id);
      const cursor = current?.metadata.wait;
      if (!isWorkflowWaitContext(cursor)) throw new Error('Missing wait cursor');
      const selected = cursor.nodeId;
      expect(cursor).toMatchObject({
        owner: 'loop_group',
        nodeId: selected,
        bodyWaitId: 'hold',
        iteration: 1,
      });
      const events = await store.listWorkflowEvents(run.id);
      expect(
        events.filter(event => event.event_type === 'node_suspended').map(event => event.step_name)
      ).toEqual([selected, `${selected}.hold`]);
      expect(
        events.find(event => event.step_name === selected && event.event_type === 'node_suspended')
          ?.data
      ).toMatchObject({ suspend_point: 'wait' });
      expect(await store.getWorkflowRunStatus(run.id)).toBe('paused');

      options.workflow = ready({
        name: 'pause',
        nodes: options.workflow.nodes.filter(node => node.id === selected),
      });
      options.workflowRun = await store.resumeWorkflowRun(run.id);
      options.priorCompletedNodes = (await store.getDagResumeSnapshot(run.id)).completedNodeOutputs;
      await executeDagWorkflow(options);
      const continued = await store.listWorkflowEvents(run.id);
      expect(
        continued
          .slice(events.length)
          .filter(event => event.event_type === 'node_suspended')
          .map(event => event.step_name)
      ).toEqual([selected, `${selected}.hold`]);
      expect((await store.getWorkflowRun(run.id))?.metadata.wait).toEqual(current?.metadata.wait);

      options.workflowRun = await store.resumeWorkflowRun(run.id);
      options.priorCompletedNodes = (await store.getDagResumeSnapshot(run.id)).completedNodeOutputs;
      options.workflow = ready({
        name: 'pause',
        nodes: [reviewNode('winner'), ...options.workflow.nodes],
      });
      await executeDagWorkflow(options);
      const lost = await store.listWorkflowEvents(run.id);
      expect(
        lost
          .slice(continued.length)
          .filter(event => event.event_type === 'node_suspended')
          .map(event => event.step_name)
      ).toEqual(['winner']);
      expect((await store.getWorkflowRun(run.id))?.metadata.wait).toMatchObject({
        nodeId: 'winner',
      });
    }
  );

  /** Answer the paused attention wait as `archon workflow answer` does: the run stays paused. */
  async function answerWait(
    store: IWorkflowStore,
    runId: string,
    nodeId: string,
    decision: string
  ): Promise<void> {
    const wait = (await store.getWorkflowRun(runId))?.metadata.wait;
    if (!isWorkflowWaitContext(wait) || wait.kind !== 'attention' || !wait.pauseId)
      throw new Error('missing attention wait');
    expect(wait).toMatchObject({ owner: 'node', nodeId });
    expect(
      await store.answerAttentionWait(runId, {
        pauseId: wait.pauseId,
        answer: { decision, text: '' },
        answeredVia: 'cli',
        answeredAt: new Date().toISOString(),
      })
    ).toEqual({ answered: true });
  }

  // The write-back cases answer the engine-raised attention wait, as `archon workflow
  // answer` does on any surface, then resume as the CLI's inline continuation does.
  it.each(['approval', 'approved writeback', 'rejected writeback'] as const)(
    'normal %s resumes and finishes with no second stop',
    async kind => {
      const { options, backend, store, run } = await realPauseFixture(
        kind === 'approval'
          ? [reviewNode()]
          : [dagNodeSchema.parse({ id: 'work', bash: 'echo work' })]
      );
      if (kind !== 'approval') {
        options.priorCompletedNodes = new Map([['work', { output: 'work' }]]);
        backend.finalize = mock(async () => ({
          requiresApproval: true,
          reviewDigest: 'summary-digest',
          changeSummary: {
            added: ['x'],
            modified: [],
            deleted: [],
            symlinks: [],
            skipped: [],
            totalCount: 1,
            truncated: false,
          },
        }));
      }
      await executeDagWorkflow(options);
      if (kind === 'approval') await answerWait(store, run.id, 'review', 'approve');
      else
        await answerWait(
          store,
          run.id,
          '__writeback__',
          kind === 'approved writeback' ? 'apply' : 'discard'
        );
      const resumed = await store.resumeWorkflowRun(run.id);
      await executeDagWorkflow({
        ...options,
        workflowRun: resumed,
        priorCompletedNodes: (await store.getDagResumeSnapshot(run.id)).completedNodeOutputs,
      });
      expect(await store.getWorkflowRunStatus(run.id)).toBe('completed');
      expect(backend.suspend).toHaveBeenCalledTimes(1);
      expect(backend.applyChanges).toHaveBeenCalledTimes(kind === 'approved writeback' ? 1 : 0);
      expect(backend.discardChanges).toHaveBeenCalledTimes(kind === 'rejected writeback' ? 1 : 0);
    }
  );

  it.each([
    ['fuse', 'created', { containerId: 'cid-1' }],
    ['native', 'created', { containerId: 'cid-1', overlayMode: 'native', gateBypassable: true }],
    ['fuse', 'resumed', { containerId: 'cid-1' }],
    ['native', 'resumed', { containerId: 'cid-1', overlayMode: 'native', gateBypassable: true }],
  ] as const)(
    'a %s-overlay container_%s event retains its security facts',
    async (overlayMode, lifecycle, expectedData) => {
      const store = createMockStore();
      const platform = createMockPlatform();
      await executeDagWorkflow(
        dagOptions({
          deps: createMockDeps(store),
          platform,
          conversationId: 'conv-created',
          cwd: wbTestDir,
          workflow: {
            name: 'created',
            nodes: [{ id: 'a', kind: 'exec', runtime: 'sh', script: 'echo hi' }],
          },
          workflowRun: makeWorkflowRun('created-run'),
          ...(lifecycle === 'resumed'
            ? { priorCompletedNodes: new Map([['a', { output: 'out' }]]) }
            : {}),
          execContext: CONTAINER_EXEC,
          containerCtx: {
            envId: 'env-x',
            writeBack: 'approve',
            backend: makeWritebackBackend(),
            overlayMode,
          },
        })
      );

      const created = persistedEvents(store).filter(
        event => event.event_type === `container_${lifecycle}`
      );
      expect(created.map(event => event.data)).toEqual([expectedData]);
      expect(
        platform.sendMessage.mock.calls.some(([, message]) =>
          message.includes('NATIVE overlay mode (CAP_SYS_ADMIN)')
        )
      ).toBe(overlayMode === 'native');
    }
  );

  it('empty diff → completes normally, no pause', async () => {
    const backend = makeWritebackBackend({
      finalize: mock(async () => ({ requiresApproval: false })),
    });
    const store = await runGate({ backend });
    expect(backend.finalize).toHaveBeenCalledTimes(1);
    expect(store.completeWorkflowRun).toHaveBeenCalledTimes(1);
    expect(store.pauseWorkflowRunForWait).not.toHaveBeenCalled();
    expect(backend.suspend).not.toHaveBeenCalled();
  });

  it('non-empty diff + approve policy → pauses at the write-back wait + suspends, does NOT complete', async () => {
    const backend = makeWritebackBackend({
      finalize: mock(async () => ({
        requiresApproval: true,
        reviewDigest: 'summary-digest',
        changeSummary: {
          added: ['x.md'],
          modified: [],
          deleted: [],
          symlinks: [],
          skipped: [],
          totalCount: 1,
          truncated: false,
        },
      })),
    });
    const platform = createMockPlatform();
    // Hold the `pending_writeback` write open: no pause may publish until the marker that
    // keeps the volume is durable.
    const store = createMockStore();
    const markerWriting = Promise.withResolvers<void>();
    const releaseMarker = Promise.withResolvers<void>();
    store.updateWorkflowRun = mock(async (_id, updates) => {
      if (updates.metadata?.pending_writeback === undefined) return;
      markerWriting.resolve();
      await releaseMarker.promise;
    });
    const gate = runGate({ backend, platform, store });
    await markerWriting.promise;
    // Let every step that could follow the marker write run before checking it waited.
    await new Promise(resolve => setImmediate(resolve));
    expect(store.pauseWorkflowRunForWait).not.toHaveBeenCalled();
    releaseMarker.resolve();
    await gate;
    expect(store.pauseWorkflowRunForWait).toHaveBeenCalledTimes(1);
    const [, wait, pause] = store.pauseWorkflowRunForWait.mock.calls[0];
    expect(wait).toMatchObject({
      owner: 'node',
      nodeId: '__writeback__',
      kind: 'attention',
      form: 'select',
      options: [{ id: 'apply' }, { id: 'discard' }],
      pauseId: expect.any(String),
    });
    if (wait.kind !== 'attention') throw new Error('expected an attention wait');
    expect(wait.message).toContain('+ `x.md`');
    expect(pause).toEqual({ kind: 'started', stepName: '__writeback__' });
    // The volume-preserve marker lands before the pause, so the run is never paused for
    // write-back without it.
    expect(store.updateWorkflowRun).toHaveBeenCalledWith('wb-run', {
      metadata: {
        pending_writeback: {
          envId: 'env-x',
          reviewDigest: 'summary-digest',
          pauseId: expect.any(String),
        },
        writeback_apply_claimed: null,
      },
    });
    expect(store.updateWorkflowRun.mock.invocationCallOrder[0]).toBeLessThan(
      store.pauseWorkflowRunForWait.mock.invocationCallOrder[0]
    );
    const writes = (store.createWorkflowEvent as MockWorkflowEventCollector).mock.calls;
    expect(writes.filter(([event]) => event.event_type === 'writeback_requested')).toHaveLength(1);
    // The pause notice carries the change summary.
    const notice = platform.sendMessage.mock.calls.map(([, message]) => message).join('\n');
    expect(notice).toContain('+ `x.md`');
    expect(backend.suspend).toHaveBeenCalledTimes(1);
    expect(store.completeWorkflowRun).not.toHaveBeenCalled();
  });

  it('a skip-only overlay still pauses and shows the approver what will not land', async () => {
    const backend = makeWritebackBackend({
      finalize: mock(async () => ({
        requiresApproval: true,
        reviewDigest: 'summary-digest',
        changeSummary: {
          added: [],
          modified: [],
          deleted: [],
          symlinks: [],
          skipped: [{ path: 'docs/new.md', reason: 'escaping-file' }],
          totalCount: 0,
          truncated: false,
        },
      })),
    });
    const platform = createMockPlatform();
    const store = await runGate({ backend, platform });
    expect(store.pauseWorkflowRunForWait).toHaveBeenCalledTimes(1);
    expect(store.completeWorkflowRun).not.toHaveBeenCalled();
    expect(
      platform.sendMessage.mock.calls.some(([, message]) =>
        message.includes('! `docs/new.md` (`escaping-file`)')
      )
    ).toBe(true);
  });

  it('records an undelivered pause notice when the write-back wait message cannot be sent', async () => {
    const backend = makeWritebackBackend({
      finalize: mock(async () => ({
        requiresApproval: true,
        reviewDigest: 'summary-digest',
        changeSummary: {
          added: ['x.md'],
          modified: [],
          deleted: [],
          symlinks: [],
          skipped: [],
          totalCount: 1,
          truncated: false,
        },
      })),
    });
    const platform = createMockPlatform();
    platform.sendMessage = mock(async (): Promise<void> => {
      throw new Error('401 unauthorized');
    });
    const store = await runGate({ backend, platform });
    expect(store.pauseWorkflowRunForWait).toHaveBeenCalledTimes(1);
    expect(store.createWorkflowEvent).toHaveBeenCalledWith({
      workflow_run_id: 'wb-run',
      event_type: 'pause_notice_undelivered',
      step_name: '__writeback__',
      data: { nodeId: '__writeback__', occurrence: expect.any(String), platform: 'test' },
    });
  });

  it('a lost write-back pause stays fail-closed after suspension (#2489)', async () => {
    const backend = makeWritebackBackend({
      finalize: mock(async () => ({
        requiresApproval: true,
        reviewDigest: 'summary-digest',
        changeSummary: {
          added: ['x.md'],
          modified: [],
          deleted: [],
          symlinks: [],
          skipped: [],
          totalCount: 1,
          truncated: false,
        },
      })),
    });
    const store = createMockStore();
    store.getWorkflowRunStatus = mock(() => Promise.resolve('running' as const));
    store.getWorkflowRun = mock(() => Promise.resolve(makeWorkflowRun('wb-run', { metadata: {} })));
    store.claimWriteback = mock(() => Promise.resolve({ claimed: true }));
    store.pauseWorkflowRunForWait = mock(() =>
      Promise.reject(new Error('Workflow run not found or not in running state (id: wb-run)'))
    );

    await expect(runGateWithStore(store, backend, 'approve')).rejects.toThrow(
      /not found or not in running state/
    );
    expect(backend.suspend).toHaveBeenCalledTimes(1);
    expect(backend.applyChanges).not.toHaveBeenCalled();
    expect(backend.discardChanges).not.toHaveBeenCalled();
    expect(store.completeWorkflowRun).not.toHaveBeenCalled();
  });

  it('non-empty diff + auto policy → applies without pausing, then completes', async () => {
    const backend = makeWritebackBackend({
      finalize: mock(async () => ({
        requiresApproval: true,
        reviewDigest: 'summary-digest',
        changeSummary: {
          added: ['x.md'],
          modified: [],
          deleted: [],
          symlinks: [],
          skipped: [],
          totalCount: 1,
          truncated: false,
        },
      })),
      applyChanges: mock(async () => ({ filesApplied: 1, filesDeleted: 0, warnings: [] })),
    });
    const store = await runGate({ backend, writeBack: 'auto' });
    expect(backend.applyChanges).toHaveBeenCalledTimes(1);
    expect(store.pauseWorkflowRunForWait).not.toHaveBeenCalled();
    expect(store.completeWorkflowRun).toHaveBeenCalledTimes(1);
  });

  // The write-back attention wait as `archon workflow answer` leaves it: answered, still paused.
  const wbWait = (decision?: 'apply' | 'discard') => ({
    owner: 'node' as const,
    nodeId: '__writeback__',
    kind: 'attention' as const,
    form: 'select' as const,
    options: [{ id: 'apply' }, { id: 'discard' }],
    pauseId: 'wb-pause',
    waitingSince: '2026-12-10T00:00:00.000Z',
    message: 'review',
    ...(decision
      ? {
          answer: { decision, text: '' },
          answeredVia: 'cli',
          answeredAt: '2026-12-10T00:01:00.000Z',
        }
      : {}),
  });

  // R2-F4 — a failed apply RELEASES the claim (so `workflow resume` can retry) and
  // propagates the error (run fails → volume preserved by H2).
  it('resume after approve with a FAILED apply releases the claim and rethrows', async () => {
    const backend = makeWritebackBackend({
      applyChanges: mock(async () => {
        throw new Error('cp: No space left on device');
      }),
    });
    // executeDagWorkflow lets the apply error propagate; the outer executor marks the
    // run failed. Assert release was called and the error surfaced.
    let threw = false;
    const store = createMockStore();
    store.getWorkflowRunStatus = mock(() => Promise.resolve('running' as const));
    store.getWorkflowRun = mock(() =>
      Promise.resolve(
        makeWorkflowRun('wb-run', {
          metadata: {
            pending_writeback: {
              envId: 'env-x',
              reviewDigest: 'summary-digest',
              pauseId: 'wb-pause',
            },
            wait: wbWait('apply'),
          },
        })
      )
    );
    store.claimWriteback = mock(() => Promise.resolve({ claimed: true }));
    try {
      await executeDagWorkflow(
        dagOptions({
          deps: createMockDeps(store),
          conversationId: 'conv-wb',
          cwd: wbTestDir,
          workflow: {
            name: 'wb',
            nodes: [{ id: 'a', kind: 'exec', runtime: 'sh', script: 'echo hi' }],
          },
          workflowRun: makeWorkflowRun('wb-run'),
          priorCompletedNodes: new Map([['a', { output: 'out' }]]),
          execContext: CONTAINER_EXEC,
          containerCtx: { envId: 'env-x', writeBack: 'approve', backend },
        })
      );
    } catch {
      threw = true;
    }
    expect(threw).toBe(true);
    expect(store.releaseWritebackClaim).toHaveBeenCalledTimes(1);
    expect(store.completeWorkflowRun).not.toHaveBeenCalled();
  });

  // A stateful store that accumulates metadata from updateWorkflowRun,
  // so an apply-throw test can inspect the FINAL run metadata — the exact input
  // `releaseRunContainer` reads, through `hasUnresolvedWriteback`, to decide preserve-vs-destroy.
  function statefulGateStore(initialMeta: Record<string, unknown>): {
    store: IWorkflowStore;
    metadata: Record<string, unknown>;
  } {
    const metadata: Record<string, unknown> = { ...initialMeta };
    const store = createMockStore();
    store.getWorkflowRunStatus = mock(() => Promise.resolve('running' as const));
    store.getWorkflowRun = mock(() => Promise.resolve(makeWorkflowRun('wb-run', { metadata })));
    store.claimWriteback = mock(() => Promise.resolve({ claimed: true }));
    store.updateWorkflowRun = mock(
      (_id: string, updates: { metadata?: Record<string, unknown> }) => {
        for (const [k, v] of Object.entries(updates.metadata ?? {})) {
          if (v === null) delete metadata[k];
          else metadata[k] = v;
        }
        return Promise.resolve();
      }
    );
    return { store, metadata };
  }

  async function runGateWithStore(
    store: IWorkflowStore,
    backend: ReturnType<typeof makeWritebackBackend>,
    writeBack: 'approve' | 'auto'
  ): Promise<void> {
    await executeDagWorkflow(
      dagOptions({
        deps: createMockDeps(store),
        conversationId: 'conv-wb',
        cwd: wbTestDir,
        workflow: {
          name: 'wb',
          nodes: [{ id: 'a', kind: 'exec', runtime: 'sh', script: 'echo hi' }],
        },
        workflowRun: makeWorkflowRun('wb-run'),
        priorCompletedNodes: new Map([['a', { output: 'out' }]]),
        execContext: CONTAINER_EXEC,
        containerCtx: { envId: 'env-x', writeBack, backend },
      })
    );
  }

  // N1/item-2 — an apply-throw in APPROVE mode leaves the run with pending_writeback set
  // and unresolved, so the teardown PRESERVES the volume (never destroy the only copy).
  it('apply-throw in approve mode leaves an unresolved write-back (teardown preserves)', async () => {
    const { store, metadata } = statefulGateStore({
      pending_writeback: { envId: 'env-x', reviewDigest: 'summary-digest', pauseId: 'wb-pause' },
      wait: wbWait('apply'),
    });
    const backend = makeWritebackBackend({
      applyChanges: mock(async () => {
        throw new Error('cp: read-only file system');
      }),
    });
    await expect(runGateWithStore(store, backend, 'approve')).rejects.toThrow(/read-only/);
    expect(hasUnresolvedWriteback(metadata)).toBe(true);
  });

  // A held claim with no recorded resolution means a prior attempt may have crashed
  // before, during or after the copy. The gate must not guess: no apply, no resolution,
  // overlay preserved for the operator to reconcile.
  it('resume after approve with a held claim and no resolution fails for reconciliation', async () => {
    const { store, metadata } = statefulGateStore({
      pending_writeback: { envId: 'env-x', reviewDigest: 'summary-digest', pauseId: 'wb-pause' },
      wait: wbWait('apply'),
    });
    store.claimWriteback = mock(async () => ({ claimed: false }));
    const backend = makeWritebackBackend();
    await expect(runGateWithStore(store, backend, 'approve')).rejects.toThrow(/reconcil/i);
    expect(backend.applyChanges).not.toHaveBeenCalled();
    expect(backend.discardChanges).not.toHaveBeenCalled();
    expect(store.releaseWritebackClaim).not.toHaveBeenCalled();
    expect(store.completeWorkflowRun).not.toHaveBeenCalled();
    expect(metadata.writeback_resolved).toBeUndefined();
    expect(hasUnresolvedWriteback(metadata)).toBe(true);
  });

  // A held claim with no recorded resolution is an UNKNOWN outcome, so the paths that
  // never claim must refuse too: a fresh review or a discard could destroy the overlay
  // an earlier attempt may already have written from.
  it.each([
    ['a legacy apply answer', { pending_writeback: { envId: 'env-x' }, wait: wbWait('apply') }],
    [
      'a drifted apply answer',
      {
        pending_writeback: { envId: 'env-x', reviewDigest: 'reviewed-digest', pauseId: 'other' },
        wait: wbWait('apply'),
      },
    ],
    [
      'a discard answer',
      {
        pending_writeback: { envId: 'env-x', reviewDigest: 'summary-digest', pauseId: 'wb-pause' },
        wait: wbWait('discard'),
      },
    ],
    ['no answer', { pending_writeback: { envId: 'env-x' }, wait: wbWait() }],
  ] as const)('a held claim with %s refuses for reconciliation', async (_label, held) => {
    const { store, metadata } = statefulGateStore({ ...held, writeback_apply_claimed: true });
    const backend = makeWritebackBackend();

    await expect(runGateWithStore(store, backend, 'approve')).rejects.toThrow(/reconcil/i);

    expect(store.claimWriteback).not.toHaveBeenCalled();
    expect(backend.applyChanges).not.toHaveBeenCalled();
    expect(backend.discardChanges).not.toHaveBeenCalled();
    expect(backend.finalize).not.toHaveBeenCalled();
    expect(store.pauseWorkflowRunForWait).not.toHaveBeenCalled();
    expect(store.completeWorkflowRun).not.toHaveBeenCalled();
    expect(metadata.writeback_resolved).toBeUndefined();
    expect(hasUnresolvedWriteback(metadata)).toBe(true);
  });

  it('resume after an apply whose resolution was recorded completes without a second apply', async () => {
    const { store, metadata } = statefulGateStore({
      pending_writeback: { envId: 'env-x' },
      wait: wbWait('apply'),
      writeback_apply_claimed: true,
      writeback_resolved: true,
      writeback_outcome: 'applied',
    });
    const backend = makeWritebackBackend();
    await runGateWithStore(store, backend, 'approve');
    expect(store.claimWriteback).not.toHaveBeenCalled();
    expect(backend.applyChanges).not.toHaveBeenCalled();
    expect(store.completeWorkflowRun).toHaveBeenCalledTimes(1);
    expect(hasUnresolvedWriteback(metadata)).toBe(false);
  });

  // N1 — an apply-throw in AUTO mode must ALSO leave pending_writeback set (auto sets the
  // preserve marker BEFORE mutating the live root), so the teardown preserves the volume.
  it('apply-throw in auto mode sets the preserve marker (teardown preserves)', async () => {
    const { store, metadata } = statefulGateStore({}); // fresh: no pending_writeback yet
    const backend = makeWritebackBackend({
      finalize: mock(async () => ({
        requiresApproval: true,
        reviewDigest: 'summary-digest',
        changeSummary: {
          added: ['x.md'],
          modified: [],
          deleted: [],
          symlinks: [],
          skipped: [],
          totalCount: 1,
          truncated: false,
        },
      })),
      applyChanges: mock(async () => {
        throw new Error('cp: read-only file system');
      }),
    });
    await expect(runGateWithStore(store, backend, 'auto')).rejects.toThrow(/read-only/);
    expect(metadata.pending_writeback).toBeDefined(); // marker set before the throw
    expect(hasUnresolvedWriteback(metadata)).toBe(true);
  });

  // The first inspection runs before any wait exists, so nothing has recorded the overlay as
  // worth keeping: a failure there must still leave teardown preserving it.
  it('a first inspection that fails preserves the overlay instead of destroying it', async () => {
    const { store, metadata } = statefulGateStore({});
    const backend = makeWritebackBackend({
      finalize: mock(async () => {
        throw new Error('fingerprint list: cannot write');
      }),
    });
    await expect(runGateWithStore(store, backend, 'approve')).rejects.toThrow(/fingerprint list/);
    expect(hasUnresolvedWriteback(metadata)).toBe(true);
  });

  it('an empty first inspection leaves nothing preserved, so teardown destroys the container', async () => {
    const { store, metadata } = statefulGateStore({});
    await runGateWithStore(store, makeWritebackBackend(), 'approve');
    expect(metadata.pending_writeback).toBeUndefined();
    expect(hasUnresolvedWriteback(metadata)).toBe(false);
  });

  it.each([
    ['apply', 1, 0],
    ['discard', 0, 1],
  ] as const)(
    'an answered write-back wait (%s) claims and applies, or discards, then completes',
    async (decision, applies, discards) => {
      const { store, metadata } = statefulGateStore({
        pending_writeback: { envId: 'env-x', reviewDigest: 'summary-digest', pauseId: 'wb-pause' },
        wait: wbWait(decision),
      });
      const backend = makeWritebackBackend();
      await runGateWithStore(store, backend, 'approve');
      expect(store.claimWriteback).toHaveBeenCalledTimes(applies);
      expect(backend.applyChanges).toHaveBeenCalledTimes(applies);
      if (decision === 'apply')
        expect(backend.applyChanges).toHaveBeenCalledWith('env-x', 'summary-digest');
      expect(backend.discardChanges).toHaveBeenCalledTimes(discards);
      expect(backend.finalize).not.toHaveBeenCalled();
      expect(store.pauseWorkflowRunForWait).not.toHaveBeenCalled();
      expect(store.completeWorkflowRun).toHaveBeenCalledTimes(1);
      expect(metadata.writeback_outcome).toBe(decision === 'apply' ? 'applied' : 'discarded');
      expect(hasUnresolvedWriteback(metadata)).toBe(false);
    }
  );

  it('an unanswered write-back wait re-raises a fresh wait on resume and never applies', async () => {
    const backend = makeWritebackBackend({
      finalize: mock(async () => ({
        requiresApproval: true,
        reviewDigest: 'summary-digest',
        changeSummary: {
          added: ['x'],
          modified: [],
          deleted: [],
          symlinks: [],
          skipped: [],
          totalCount: 1,
          truncated: false,
        },
      })),
    });
    const store = await runGate({
      backend,
      runMetadata: {
        pending_writeback: { envId: 'env-x' },
        wait: wbWait(),
      },
    });
    expect(backend.applyChanges).not.toHaveBeenCalled();
    expect(backend.discardChanges).not.toHaveBeenCalled();
    expect(store.pauseWorkflowRunForWait).toHaveBeenCalledTimes(1);
    expect(store.pauseWorkflowRunForWait.mock.calls[0][1].pauseId).not.toBe('wb-pause');
    expect(store.completeWorkflowRun).not.toHaveBeenCalled();
  });

  it('an approved write-back whose live state drifted writes nothing and opens a fresh review', async () => {
    const { store, metadata } = statefulGateStore({
      pending_writeback: { envId: 'env-x', reviewDigest: 'reviewed-digest', pauseId: 'wb-pause' },
      wait: wbWait('apply'),
    });
    store.claimWriteback = mock(() => Promise.resolve({ claimed: true }));
    const backend = makeWritebackBackend({
      applyChanges: mock(async () => {
        throw new WriteBackDriftError();
      }),
      finalize: mock(async () => ({
        requiresApproval: true,
        reviewDigest: 'current-digest',
        changeSummary: {
          added: ['x'],
          modified: [],
          deleted: [],
          symlinks: [],
          skipped: [],
          totalCount: 1,
          truncated: false,
        },
      })),
    });
    await runGateWithStore(store, backend, 'approve');
    expect(backend.applyChanges).toHaveBeenCalledWith('env-x', 'reviewed-digest');
    expect(store.releaseWritebackClaim).toHaveBeenCalledTimes(1);
    expect(backend.finalize).toHaveBeenCalledTimes(1);
    expect(store.pauseWorkflowRunForWait).toHaveBeenCalledTimes(1);
    expect(store.completeWorkflowRun).not.toHaveBeenCalled();
    expect(metadata.writeback_resolved).toBeUndefined();
    expect(metadata.pending_writeback).toEqual({
      envId: 'env-x',
      reviewDigest: 'current-digest',
      pauseId: expect.any(String),
    });
    expect(hasUnresolvedWriteback(metadata)).toBe(true);
  });

  // A drift refusal writes nothing, so a claim it leaves behind would send the next entry
  // into reconciliation for an apply that never touched the live folder.
  it('a drift refusal whose claim release failed leaves no claim behind', async () => {
    const { store, metadata } = statefulGateStore({
      pending_writeback: { envId: 'env-x', reviewDigest: 'reviewed-digest', pauseId: 'wb-pause' },
      wait: wbWait('apply'),
    });
    store.claimWriteback = mock(async () => {
      metadata.writeback_apply_claimed = true;
      return { claimed: true };
    });
    store.releaseWritebackClaim = mock(() => Promise.reject(new Error('database is down')));
    const backend = makeWritebackBackend({
      applyChanges: mock(async () => {
        throw new WriteBackDriftError();
      }),
      finalize: mock(async () => ({
        requiresApproval: true,
        reviewDigest: 'current-digest',
        changeSummary: {
          added: ['x'],
          modified: [],
          deleted: [],
          symlinks: [],
          skipped: [],
          totalCount: 1,
          truncated: false,
        },
      })),
    });
    await runGateWithStore(store, backend, 'approve');
    expect(store.pauseWorkflowRunForWait).toHaveBeenCalledTimes(1);
    expect(metadata.writeback_apply_claimed).toBeUndefined();
    // The next entry must not be refused for an apply that wrote nothing.
    await runGateWithStore(store, makeWritebackBackend(), 'approve');
  });

  // An apply that failed once its writable helper had started may already have written, so the
  // run records the attempt and refuses: nothing may retry it, and nothing may offer to discard
  // the overlay that holds the rest of the diff.
  it('an apply that failed once its helper had started records the attempt and refuses', async () => {
    const { store, metadata } = statefulGateStore({
      pending_writeback: { envId: 'env-x', reviewDigest: 'summary-digest', pauseId: 'wb-pause' },
      wait: wbWait('apply'),
    });
    const uncertain = new WriteBackApplyUncertainError(
      'Write-back apply failed partway (2 path(s) confirmed completed on the live root; the ' +
        'failing path may already have changed; inspect and reconcile manually): ERR cp ' +
        'src/foo.ts No space left on device'
    );
    const backend = makeWritebackBackend({
      applyChanges: mock(async () => {
        throw uncertain;
      }),
    });

    // Retry is off, so the operator reconciles by hand: the refusal carries what the apply
    // reported, and the original error as its cause.
    const refusal = await runGateWithStore(store, backend, 'approve').then(
      () => undefined,
      (err: unknown) => err
    );
    expect(refusal).toBeInstanceOf(Error);
    expect((refusal as Error).message).toContain(uncertain.message);
    expect((refusal as Error).message).toMatch(/reconcil/i);
    expect((refusal as Error).cause).toBe(uncertain);

    expect(metadata.pending_writeback).toEqual({
      envId: 'env-x',
      reviewDigest: 'summary-digest',
      pauseId: 'wb-pause',
      writeAttempted: true,
    });
    expect(store.releaseWritebackClaim).not.toHaveBeenCalled();
    expect(backend.discardChanges).not.toHaveBeenCalled();
    expect(store.pauseWorkflowRunForWait).not.toHaveBeenCalled();
    expect(store.completeWorkflowRun).not.toHaveBeenCalled();
    expect(hasUnresolvedWriteback(metadata)).toBe(true);

    // The record alone refuses every later entry, whatever became of the claim: no retry, and
    // no discard that would destroy the only copy of what may be on disk.
    const next = makeWritebackBackend();
    await expect(runGateWithStore(store, next, 'approve')).rejects.toThrow(/reconcil/i);
    expect(next.applyChanges).not.toHaveBeenCalled();
    expect(next.discardChanges).not.toHaveBeenCalled();
    expect(store.pauseWorkflowRunForWait).not.toHaveBeenCalled();
  });

  // The other side of the marker: a failure that provably wrote nothing records no attempt, so
  // the claim is released and the apply can be retried.
  it('a failure that provably wrote nothing records no attempt and stays retryable', async () => {
    const { store, metadata } = statefulGateStore({
      pending_writeback: { envId: 'env-x', reviewDigest: 'summary-digest', pauseId: 'wb-pause' },
      wait: wbWait('apply'),
    });
    const backend = makeWritebackBackend({
      applyChanges: mock(async () => {
        throw new Error('Write-back apply refused before writing: cannot reach the daemon');
      }),
    });

    await expect(runGateWithStore(store, backend, 'approve')).rejects.toThrow(/before writing/);

    expect(metadata.pending_writeback).toEqual({
      envId: 'env-x',
      reviewDigest: 'summary-digest',
      pauseId: 'wb-pause',
    });
    expect(store.releaseWritebackClaim).toHaveBeenCalledTimes(1);

    // The retry the failure allows applies, since none of it reached the live folder.
    const next = makeWritebackBackend();
    await runGateWithStore(store, next, 'approve');
    expect(next.applyChanges).toHaveBeenCalledWith('env-x', 'summary-digest');
    expect(metadata.writeback_outcome).toBe('applied');
    expect(hasUnresolvedWriteback(metadata)).toBe(false);
  });

  // A drifted approval whose re-inspection proves there is nothing left to apply resolves the
  // write-back, as an empty diff does: a completed run keeps no overlay no decision can clear.
  it('a re-inspection that finds nothing left to apply resolves the write-back', async () => {
    const { store, metadata } = statefulGateStore({
      pending_writeback: { envId: 'env-x', reviewDigest: 'reviewed-digest', pauseId: 'wb-pause' },
      wait: wbWait('apply'),
    });
    const backend = makeWritebackBackend({
      applyChanges: mock(async () => {
        throw new WriteBackDriftError();
      }),
      finalize: mock(async () => ({ requiresApproval: false, reviewDigest: 'current-digest' })),
    });

    await runGateWithStore(store, backend, 'approve');

    expect(backend.finalize).toHaveBeenCalledTimes(1);
    expect(store.pauseWorkflowRunForWait).not.toHaveBeenCalled();
    expect(store.completeWorkflowRun).toHaveBeenCalledTimes(1);
    expect(metadata.pending_writeback).toBeUndefined();
    expect(hasUnresolvedWriteback(metadata)).toBe(false);
  });

  it('a reopen whose pause never lands leaves no answer that applies unreviewed state', async () => {
    const summary = {
      added: ['x'],
      modified: [],
      deleted: [],
      symlinks: [],
      skipped: [],
      totalCount: 1,
      truncated: false,
    };
    const { store, metadata } = statefulGateStore({
      pending_writeback: { envId: 'env-x', reviewDigest: 'reviewed-digest', pauseId: 'wb-pause' },
      wait: wbWait('apply'),
    });
    const backend = makeWritebackBackend({
      applyChanges: mock(async () => {
        throw new WriteBackDriftError();
      }),
      finalize: mock(async () => ({
        requiresApproval: true,
        reviewDigest: 'current-digest',
        changeSummary: summary,
      })),
    });
    // The pause that would show the new digest never lands.
    store.pauseWorkflowRunForWait = mock(() => Promise.reject(new Error('did not pause')));
    await expect(runGateWithStore(store, backend, 'approve')).rejects.toThrow(/did not pause/);
    expect(metadata.pending_writeback).toEqual({
      envId: 'env-x',
      reviewDigest: 'current-digest',
      pauseId: expect.any(String),
    });

    // The next entry still sees the answer that approved `reviewed-digest`, beside a digest
    // it never reviewed: it must re-open review rather than apply that state.
    const next = makeWritebackBackend({
      finalize: mock(async () => ({
        requiresApproval: true,
        reviewDigest: 'current-digest',
        changeSummary: summary,
      })),
    });
    store.pauseWorkflowRunForWait = mock(() => Promise.resolve(undefined));
    await runGateWithStore(store, next, 'approve');
    expect(next.applyChanges).not.toHaveBeenCalled();
    expect(store.pauseWorkflowRunForWait).toHaveBeenCalledTimes(1);
  });

  it('an applied decision from a wait without a review digest re-opens review without claiming', async () => {
    const { store } = statefulGateStore({
      pending_writeback: { envId: 'env-x' },
      wait: wbWait('apply'),
    });
    const backend = makeWritebackBackend({
      finalize: mock(async () => ({
        requiresApproval: true,
        reviewDigest: 'current-digest',
        changeSummary: {
          added: ['x'],
          modified: [],
          deleted: [],
          symlinks: [],
          skipped: [],
          totalCount: 1,
          truncated: false,
        },
      })),
    });
    await runGateWithStore(store, backend, 'approve');
    expect(store.claimWriteback).not.toHaveBeenCalled();
    expect(backend.applyChanges).not.toHaveBeenCalled();
    expect(backend.finalize).toHaveBeenCalledTimes(1);
    expect(store.pauseWorkflowRunForWait).toHaveBeenCalledTimes(1);
    expect(store.completeWorkflowRun).not.toHaveBeenCalled();
  });

  // H1 — FAIL CLOSED. A bare `archon workflow resume` (no decision) reaches the still-open
  // write-back wait: it must RE-PAUSE, never apply.
  // The re-raised wait shows a fresh inspection, never a summary an earlier binary
  // persisted: an old summary listed an escaping symlink as a planned link.
  it('resume at an unanswered write-back wait shows a fresh inspection, does NOT apply', async () => {
    const backend = makeWritebackBackend({
      finalize: mock(async () => ({
        requiresApproval: true,
        reviewDigest: 'summary-digest',
        changeSummary: {
          added: [],
          modified: [],
          deleted: [],
          symlinks: [],
          skipped: [{ path: 'leak', reason: 'escaping-symlink' }],
          totalCount: 0,
          truncated: false,
        },
      })),
    });
    const platform = createMockPlatform();
    const store = await runGate({
      backend,
      platform,
      runMetadata: {
        pending_writeback: {
          envId: 'env-x',
          summary: {
            added: [],
            modified: [],
            deleted: [],
            symlinks: [{ path: 'leak', target: '/etc/passwd', escapes: true }],
            skipped: [],
            totalCount: 1,
            truncated: false,
          },
        },
        wait: wbWait(),
      },
    });
    expect(backend.applyChanges).not.toHaveBeenCalled();
    expect(backend.discardChanges).not.toHaveBeenCalled();
    expect(backend.finalize).toHaveBeenCalledTimes(1);
    expect(store.pauseWorkflowRunForWait).toHaveBeenCalledTimes(1); // re-raised
    expect(store.completeWorkflowRun).not.toHaveBeenCalled();
    const messages = platform.sendMessage.mock.calls.map(([, message]) => message).join('\n');
    expect(messages).toContain('! `leak` (`escaping-symlink`)');
    expect(messages).not.toContain('@ `leak`');
  });

  it.each([false, true])('ordinary pause survives suspension failure=%s', async fails => {
    const backend = makeWritebackBackend({
      suspend: mock(async () => {
        if (fails) throw new Error('Cannot connect to the Docker daemon');
      }),
    });
    const store = createMockStore();
    const result = await executeDagWorkflow(
      dagOptions({
        deps: createMockDeps(store),
        cwd: wbTestDir,
        workflowRun: makeWorkflowRun('ordinary'),
        workflow: {
          name: 'ordinary',
          nodes: [reviewNode()],
        },
        execContext: CONTAINER_EXEC,
        containerCtx: { envId: 'env-x', writeBack: 'approve', backend },
      })
    );
    expect(result).toMatchObject({ kind: 'container_pause' });
    expect(backend.suspend).toHaveBeenCalledTimes(1);
    expect(backend.finalize).not.toHaveBeenCalled();
    expect(store.pauseWorkflowRunForWait).toHaveBeenCalledTimes(1);
    expect(store.failWorkflowRun).not.toHaveBeenCalled();
    expect(store.completeWorkflowRun).not.toHaveBeenCalled();
    const events = persistedEvents(store);
    expect(events.filter(e => e.event_type === 'workflow_cleanup_warning')).toHaveLength(
      fails ? 1 : 0
    );
    expect(events.filter(e => e.event_type === 'container_stopped')).toHaveLength(fails ? 0 : 1);
  });

  it.each(['ordinary', 'writeback'] as const)(
    '%s still pauses when suspension, warning persistence and notification all fail',
    async kind => {
      const store = createMockStore();
      const persist = store.createWorkflowEvent;
      store.createWorkflowEvent = mock(async event => {
        if (event.event_type === 'workflow_cleanup_warning')
          throw new Error('warning write failed');
        return persist(event);
      });
      const platform = createMockPlatform();
      platform.sendMessage = mock(async () => {
        throw new Error('offline');
      });
      const backend = makeWritebackBackend({
        suspend: mock(async () => {
          throw new Error('stop failed');
        }),
        finalize: mock(async () => ({
          requiresApproval: true,
          reviewDigest: 'summary-digest',
          changeSummary: {
            added: ['x'],
            modified: [],
            deleted: [],
            symlinks: [],
            skipped: [],
            totalCount: 1,
            truncated: false,
          },
        })),
      });
      const result = await executeDagWorkflow(
        dagOptions({
          deps: createMockDeps(store),
          platform,
          cwd: wbTestDir,
          workflowRun: makeWorkflowRun('warning-run'),
          workflow: {
            name: 'warning',
            nodes:
              kind === 'ordinary'
                ? [reviewNode()]
                : [dagNodeSchema.parse({ id: 'work', bash: 'echo done' })],
          },
          priorCompletedNodes:
            kind === 'ordinary' ? undefined : new Map([['work', { output: 'done' }]]),
          execContext: CONTAINER_EXEC,
          containerCtx: { envId: 'env-x', writeBack: 'approve', backend },
        })
      );
      expect(result).toMatchObject({ kind: 'container_pause' });
      expect(store.pauseWorkflowRunForWait).toHaveBeenCalledTimes(1);
      expect(store.createWorkflowEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          event_type: 'workflow_cleanup_warning',
          data: { warnings: [expect.stringContaining('stop failed')] },
        })
      );
      expect(mockLogger.error).toHaveBeenCalledWith(
        expect.objectContaining({ runId: 'warning-run' }),
        'dag.container_cleanup_warning_persist_failed'
      );
      expect(store.failWorkflowRun).not.toHaveBeenCalled();
    }
  );

  // A run refused at preflight must not announce a container it will never use.
  it.each([
    [
      'a strict-schema violation',
      withProviderCapabilities(mockProviderRegistry, 'codex', {
        ...mockCodexCapabilities(),
        containerExec: true,
      }),
      /output_format schema strict-mode violation/,
    ],
    ['a container-incompatible provider', mockProviderRegistry, /cannot run inside a container/],
  ])('%s refuses the run before the container is announced', async (_, providers, refusal) => {
    const store = createMockStore();
    const platform = createMockPlatform();
    await expect(
      executeDagWorkflow(
        dagOptions({
          deps: createMockDeps(store, providers),
          platform,
          cwd: wbTestDir,
          workflow: {
            name: 'refused',
            nodes: [
              {
                id: 'work',
                kind: 'agent',
                source: { kind: 'inline', prompt: 'Do the work' },
                output_format: {
                  type: 'object',
                  properties: { ready: { type: 'boolean' }, note: { type: 'string' } },
                  required: ['ready'],
                },
              },
            ],
          },
          workflowRun: makeWorkflowRun('refused-run'),
          workflowProvider: 'codex',
          execContext: CONTAINER_EXEC,
          containerCtx: {
            envId: 'env-x',
            writeBack: 'approve',
            backend: makeWritebackBackend(),
            overlayMode: 'native',
          },
        })
      )
    ).rejects.toThrow(refusal);

    expect(
      persistedEvents(store).filter(event => event.event_type.startsWith('container_'))
    ).toEqual([]);
    expect(platform.sendMessage).not.toHaveBeenCalled();
  });
});

describe('releaseRunContainer', () => {
  function release(
    run: Promise<WorkflowRun>,
    ending: Parameters<typeof releaseRunContainer>[3],
    destroy = mock(async (_envId: string) => undefined),
    suspend = mock(async (_envId: string) => undefined)
  ) {
    const store = createMockStore();
    store.getWorkflowRun = mock(() => run);
    const backend = {
      suspend,
      prepareSuspend: mock(async () => async () => undefined),
      finalize: mock(async () => ({ requiresApproval: false })),
      finalizeForApproval: mock(async () => ({
        requiresApproval: false,
        reviewDigest: 'summary-digest',
      })),
      applyChanges: mock(async () => ({ filesApplied: 0, filesDeleted: 0, warnings: [] })),
      discardChanges: mock(async () => undefined),
      destroy,
    };
    const done = releaseRunContainer({ store }, 'run-1', { envId: 'env-1', backend }, ending);
    return { done: done.then(() => destroy), store };
  }
  const running = () => Promise.resolve(makeWorkflowRun('run-1', { status: 'running' }));

  it('keeps the container when the run cannot be read', async () => {
    const { done } = release(Promise.reject(new Error('store gone')), 'completed');
    expect(await done).not.toHaveBeenCalled();
  });

  it('keeps the container of a paused run, which continues in it', async () => {
    const paused = Promise.resolve(makeWorkflowRun('run-1', { status: 'paused' }));
    expect(await release(paused, 'completed').done).not.toHaveBeenCalled();
  });

  it('removes it for a run about to end, and only once ended for if-ended', async () => {
    expect(await release(running(), 'completed').done).toHaveBeenCalledWith('env-1');
    expect(await release(running(), 'if-ended').done).not.toHaveBeenCalled();
  });

  it('removes it for a run that fails before it started, which has nothing to keep', async () => {
    const pending = Promise.resolve(makeWorkflowRun('run-1', { status: 'pending' }));
    expect(await release(pending, 'failed').done).toHaveBeenCalledWith('env-1');
  });

  it('records a stop that fails and keeps the container', async () => {
    const suspend = mock(async (_envId: string): Promise<undefined> => {
      throw new Error('docker daemon gone');
    });
    const { done, store } = release(running(), 'failed', undefined, suspend);
    expect(await done).not.toHaveBeenCalled();
    expect(persistedEvents(store).map(event => event.event_type)).toEqual([
      'workflow_cleanup_warning',
    ]);
  });

  describe('a failed removal', () => {
    /** Each backoff the release waited, run at once rather than waited out. */
    let delays: number[];
    let timer: { mockRestore(): void };
    beforeEach(() => {
      delays = [];
      timer = spyOn(globalThis, 'setTimeout').mockImplementation(((
        callback: () => void,
        ms?: number
      ) => {
        delays.push(ms ?? 0);
        callback();
        return 0;
      }) as unknown as typeof setTimeout);
    });
    afterEach(() => timer.mockRestore());

    it('is retried with backoff, then recorded on the run, and never throws', async () => {
      const destroy = mock(async (_envId: string): Promise<undefined> => {
        throw new Error('docker daemon gone');
      });
      const { done, store } = release(running(), 'completed', destroy);
      await done;
      expect(destroy).toHaveBeenCalledTimes(CONTAINER_TEARDOWN_RETRY_DELAYS_MS.length + 1);
      expect(delays).toEqual([...CONTAINER_TEARDOWN_RETRY_DELAYS_MS]);
      const warnings = persistedEvents(store).filter(
        event => event.event_type === 'workflow_cleanup_warning'
      );
      expect(warnings).toHaveLength(1);
      expect(warnings[0]?.data).toEqual({
        warnings: [expect.stringContaining('docker daemon gone')],
      });
      expect(JSON.stringify(warnings[0]?.data)).toContain(
        'archon workflow release-container --run run-1'
      );
    });

    it('that succeeds on a retry records the removal and no warning', async () => {
      let attempts = 0;
      const destroy = mock(async (_envId: string): Promise<undefined> => {
        if (++attempts === 1) throw new Error('volume busy');
        return undefined;
      });
      const { done, store } = release(running(), 'completed', destroy);
      await done;
      expect(delays).toEqual([CONTAINER_TEARDOWN_RETRY_DELAYS_MS[0]]);
      expect(destroy).toHaveBeenCalledTimes(2);
      const types = persistedEvents(store).map(event => event.event_type);
      expect(types).toContain('container_destroyed');
      expect(types).not.toContain('workflow_cleanup_warning');
    });
  });
});
