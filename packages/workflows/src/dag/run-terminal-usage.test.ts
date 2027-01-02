// @archon-test-isolated
import * as runControl from './run-control';
import { readNodeRecordEvent } from '../node-record-reader';
import { foldDagResumeSnapshot } from '../dag-resume-snapshot';
import { inspectResumableRun } from '../run-resume';
import { NodeEventWriteError } from '../node-event-write';
import {
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
  mock,
  setSystemTime,
  spyOn,
  type Mock,
} from 'bun:test';
import { mkdir, writeFile } from 'fs/promises';
import { ITEM_ASKS_DESCRIPTION, itemAsksJsonSchema } from '../schemas/item-ask';
import { offeredAskOptions } from '../schemas/ask-option';
import { readCompletedAsks } from '../completed-asks';
import { removeTempTree } from '@archon/paths/test-utils';
import { join } from 'path';
import { tmpdir } from 'os';
import {
  mockLogFn,
  type MockWorkflowStore,
  createMockStore,
  runUsageWrites,
  mockClaudeCapabilities,
  mockSendQueryDag,
  mockGetAgentProviderDag,
  createMockDeps,
  createMockPlatform,
  persistedEvents,
  failedLoopIterations,
  type TestWorkflowDefinition,
  type DagOptionsOverrides,
  dagOptions,
  makeWorkflowRun,
  readTranscript,
} from './test-utils';
import { executeDagWorkflow } from '../dag-executor';
import {
  dagNodeSchema,
  type DagNode,
  type AgentNode,
  type NodeOutput,
  type WorkflowRun,
} from '../schemas';
import type { IWorkflowStore, PersistedNodeOutput } from '../store';
import type { RunEnd, WorkflowDeps } from '../deps';
import type { LinkedRunEndedStart, SourceReceiptAcceptance } from '../schemas/resource-start';
import { packEventBindingSchema } from '../schemas/pack-bindings';
import { readItemStopped } from '../schemas/run-metadata';

/**
 * #2469 — a run's spend has to survive its outcome. Usage used to be written only in
 * the metadata argument of completeWorkflowRun, so anything other than a clean
 * completion recorded nothing at all: the number was simply lower than reality, in the
 * direction that does not prompt investigation.
 */
describe('executeDagWorkflow -- run usage survives every disposition', () => {
  let testDir: string;

  beforeEach(async () => {
    testDir = join(tmpdir(), `dag-usage-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    await mkdir(join(testDir, '.archon', 'commands'), { recursive: true });

    mockSendQueryDag.mockClear();
    mockGetAgentProviderDag.mockClear();
    mockLogFn.mockClear();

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

  it('records what a FAILED run burned before it died', async () => {
    mockSendQueryDag.mockImplementation(async function* () {
      yield { type: 'agent_message_chunk', text: 'partial output before failure' };
      yield {
        type: 'result',
        sessionId: 'sid-1',
        cost: 0.05,
        tokens: { input: 900, output: 90, cacheRead: 700, cacheWrite: 0 },
        isError: true,
        errorSubtype: 'stream_error',
      };
    });

    const store = createMockStore();
    const mockDeps = createMockDeps(store);
    const workflowRun = makeWorkflowRun('usage-failure-run');

    await executeDagWorkflow(
      dagOptions({
        deps: mockDeps,
        conversationId: 'conv-usage',
        cwd: testDir,
        workflow: {
          name: 'usage-on-failure',
          nodes: [
            {
              id: 'spend-and-die',
              kind: 'agent',
              source: { kind: 'inline', prompt: 'Burn some tokens, then fail.' },
              retry: { max_attempts: 1, delay_ms: 1 },
            },
          ],
        },
        workflowRun,
      })
    );

    expect(store.failWorkflowRun).toHaveBeenCalled();
    expect(store.completeWorkflowRun).not.toHaveBeenCalled();
    expect(runUsageWrites(store)).toEqual([
      {
        total_cost_usd: 0.05,
        total_tokens_in: 900,
        total_tokens_out: 90,
        total_cache_read_tokens: 700,
        total_cache_write_tokens: 0,
      },
    ]);
    const errorRow = (await readTranscript(join(testDir, 'logs'), workflowRun.id)).find(
      row => row.type === 'workflow_error'
    );
    expect(errorRow?.cost_usd).toBe(0.05);
    expect(errorRow?.tokens).toEqual({
      input: 900,
      output: 90,
      cacheRead: 700,
      cacheWrite: 0,
    });
  });

  it('a node that fails mid-stream reports its spend in the transcript, not just the DB', async () => {
    // #2609's worked example. Node A completes at $0.01; a loop body burns
    // $0.02 and then the provider throws. The DB row has carried that $0.02 since #2654
    // — the JSONL failure row did not, because logNodeError had no usage parameter. The
    // two sinks disagreeing about what a node cost is the bug. The body sits under a
    // loop so the failure path also has a restatement row above it to keep honest.
    let call = 0;
    mockSendQueryDag.mockImplementation(async function* () {
      call++;
      if (call === 1) {
        yield { type: 'agent_message_chunk', text: 'node A output' };
        yield { type: 'result', sessionId: 'sid-a', cost: 0.01, tokens: { input: 10, output: 1 } };
        return;
      }
      // The body node streams, reports what it burned, and the same result chunk carries
      // the provider's error — so it throws with its usage already accumulated. This is
      // the ordering that makes the bug reachable: the spend is real and the node still
      // ends at a failure writer.
      yield { type: 'agent_message_chunk', text: 'node B got this far' };
      yield {
        type: 'result',
        sessionId: 'sid-b',
        cost: 0.02,
        tokens: { input: 20, output: 2 },
        isError: true,
        errorSubtype: 'stream_error',
      };
    });

    const store = createMockStore();
    const logDir = join(testDir, 'logs');
    const workflowRun = makeWorkflowRun('spend-transcript-run');

    await executeDagWorkflow(
      dagOptions({
        deps: createMockDeps(store),
        conversationId: 'conv-spend',
        cwd: testDir,
        workflow: {
          name: 'spend-transcript',
          nodes: [
            { id: 'a', kind: 'agent', source: { kind: 'inline', prompt: 'Cheap work.' } },
            {
              id: 'grp',
              kind: 'loop_group',
              loop: {
                until_bash: 'false',
                max_iterations: 2,
                fresh_context: false,
                nodes: [
                  {
                    id: 'b',
                    kind: 'agent',
                    source: { kind: 'inline', prompt: 'Expensive work that dies.' },
                    depends_on: [],
                  },
                ],
              },
              depends_on: ['a'],
            },
          ],
        },
        workflowRun,
        logDir,
      })
    );

    const rows = await readTranscript(logDir, workflowRun.id);

    const failureRow = rows.find(row => row.type === 'node_error' && row.step === 'b');
    expect(failureRow?.cost_usd).toBe(0.02);
    expect(failureRow?.tokens).toEqual({ input: 20, output: 2 });

    // The completed node was already right; asserting it here proves the transcript
    // now accounts for the whole run rather than trading one gap for another.
    const completeRow = rows.find(row => row.type === 'node_complete' && row.step === 'a');
    expect(completeRow?.cost_usd).toBe(0.01);

    // The loop's own failure row restates the body's $0.02, which that body already
    // reported, so it reports none of its own (#3508). A failed restatement is the one
    // a run that spent money and then died cannot afford to re-report.
    const rollUp = rows.find(row => row.type === 'node_error' && row.step === 'grp');
    expect(rollUp).toBeDefined();
    expect(rollUp).not.toHaveProperty('cost_usd');
    // Counting the error rows, not only the completed ones, is what makes this fail if a
    // failed restatement row starts reporting again.
    expect(
      rows
        .filter(row => row.type === 'node_complete' || row.type === 'node_error')
        .reduce((total, row) => total + (typeof row.cost_usd === 'number' ? row.cost_usd : 0), 0)
    ).toBeCloseTo(0.03, 5);

    // Same figure in the persisted event: the fix closes the gap between the sinks
    // rather than moving it.
    const failedEvents = (store.createWorkflowEvent as ReturnType<typeof mock>).mock.calls.filter(
      (c: unknown[]) => {
        const e = c[0] as { event_type: string; step_name?: string };
        return e.event_type === 'node_failed' && e.step_name === 'grp.b';
      }
    );
    expect(failedEvents.length).toBe(1);
    expect((failedEvents[0][0] as { data: Record<string, unknown> }).data.cost_usd).toBe(0.02);
    expect(typeof (failedEvents[0][0] as { data: Record<string, unknown> }).data.duration_ms).toBe(
      'number'
    );

    // And the run total is the money burned across both nodes — the loop restating the
    // body's spend in its own result does not add to it.
    expect(runUsageWrites(store)).toEqual([
      { total_cost_usd: 0.03, total_tokens_in: 30, total_tokens_out: 3 },
    ]);
  });

  it.each([{ fault: 'shell' }, { fault: 'listing' }, { fault: 'spawn' }] as const)(
    'a loop retains paid usage after its $fault throws',
    async test => {
      const store = createMockStore();
      const platform = createMockPlatform();
      const workflowRun = makeWorkflowRun();
      const tokens = { input: 100, output: 20, cacheRead: 40, cacheWrite: 5 };
      const invalidShell = join(
        testDir,
        test.fault === 'spawn' ? 'nonexecutable-bash' : 'missing-bash'
      );
      if (test.fault === 'spawn') await writeFile(invalidShell, '', { mode: 0o600 });
      const listingDir = join(testDir, 'artifacts', '.archon', 'typed-artifacts');
      const savedBashPath = process.env.ARCHON_BASH_PATH;
      mockSendQueryDag.mockImplementation(async function* () {
        yield { type: 'agent_message_chunk', text: 'Paid work.' };
        yield { type: 'result', sessionId: 'paid-session', cost: 0.25, tokens };
        if (test.fault !== 'listing') process.env.ARCHON_BASH_PATH = invalidShell;
        else {
          await removeTempTree(listingDir);
          await writeFile(listingDir, 'blocks directory creation');
        }
      });
      const node: DagNode = {
        id: 'work',
        kind: 'loop_group',
        loop: {
          until_bash: 'true',
          max_iterations: 3,
          fresh_context: false,
          nodes: [{ id: 'body', kind: 'agent', source: { kind: 'inline', prompt: 'Work.' } }],
        },
      };
      try {
        const iterations = await failedLoopIterations('work', () =>
          executeDagWorkflow(
            dagOptions({
              deps: createMockDeps(store),
              platform,
              cwd: testDir,
              logDir: join(testDir, 'logs'),
              workflowRun,
              workflow: { name: 'loop-thrown-usage', nodes: [node] },
            })
          )
        );
        expect(iterations).toBe(1);
      } finally {
        if (savedBashPath === undefined) delete process.env.ARCHON_BASH_PATH;
        else process.env.ARCHON_BASH_PATH = savedBashPath;
      }
      expect(mockSendQueryDag).toHaveBeenCalledTimes(1);
      expect(store.failWorkflowRun).toHaveBeenCalledTimes(1);
      expect(store.completeWorkflowRun).not.toHaveBeenCalled();
      const events = persistedEvents(store);
      const failures = events.filter(event => event.event_type === 'node_failed');
      expect(failures).toHaveLength(1);
      const failed = failures[0];
      expect(failed.step_name).toBe('work');
      expect(failed.data?.failure_kind).toBe('unknown');
      expect(failed.data?.error).toContain(test.fault === 'listing' ? listingDir : invalidShell);
      if (test.fault === 'listing') expect(failed.data?.error).toContain('EEXIST');
      if (test.fault === 'spawn') expect(failed.data?.error).toContain('cannot execute bash');
      expect(failed.data?.cost_usd).toBe(0.25);
      expect(failed.data?.spend).toMatchObject({
        costUsd: { source: 'provider', value: 0.25 },
        tokens: { source: 'provider', value: tokens },
      });
      expect(
        events.filter(event => event.event_type === 'node_completed' && event.step_name === 'work')
      ).toHaveLength(0);
      expect(runUsageWrites(store)).toEqual([
        {
          total_cost_usd: 0.25,
          total_tokens_in: 100,
          total_tokens_out: 20,
          total_cache_read_tokens: 40,
          total_cache_write_tokens: 5,
        },
      ]);
      const snapshot = await foldDagResumeSnapshot(events, workflowRun.id);
      expect(snapshot.costUsd).toBe(0.25);
      expect(snapshot.tokens).toEqual(tokens);
      expect(snapshot.completedNodeOutputs.has('work')).toBe(false);
      const rows = await readTranscript(join(testDir, 'logs'), workflowRun.id);
      const failureRow = rows.find(row => row.type === 'node_error' && row.step === 'work');
      expect(failureRow).toBeDefined();
      expect(failed.data?.accounting).toBe('aggregate');
      expect(
        events.filter(
          event => event.event_type === 'node_completed' && event.step_name === 'work.body'
        )
      ).toHaveLength(1);
      expect(failureRow).not.toHaveProperty('cost_usd');
      expect(failureRow).not.toHaveProperty('tokens');
      expect(
        rows
          .filter(row => row.type === 'node_complete' || row.type === 'node_error')
          .reduce((total, row) => total + (typeof row.cost_usd === 'number' ? row.cost_usd : 0), 0)
      ).toBe(0.25);
      const messages = platform.sendMessage.mock.calls.map(call => call[1]).join('\n');
      expect(messages).toContain(String(failed.data?.error));
      expect(messages).not.toContain('failed before execution');
    }
  );

  it.each([
    'post-body cancel',
    'between-iteration cancel',
    'until-bash cancel',
    'completion error',
  ] as const)('loop retains paid usage on %s', async exit => {
    const store = createMockStore();
    const platform = createMockPlatform();
    const workflowRun = makeWorkflowRun();
    let status: 'running' | 'cancelled' = 'running';
    let calls = 0;
    store.getWorkflowRunStatus.mockImplementation(async () => status);
    mockSendQueryDag.mockImplementation(async function* () {
      calls++;
      yield { type: 'agent_message_chunk', text: 'Paid work.' };
      yield {
        type: 'result',
        sessionId: `paid-${calls}`,
        cost: 0.05,
        tokens: { input: 100, output: 10, cacheRead: 40, cacheWrite: 5 },
      };
      if (exit === 'post-body cancel' && calls === 2) status = 'cancelled';
    });
    store.createWorkflowEvent.mockImplementation(async event => {
      if (
        exit === 'between-iteration cancel' &&
        event.event_type === 'loop_iteration_completed' &&
        event.step_name === 'grp' &&
        event.data?.iteration === 2
      )
        status = 'cancelled';
    });
    const shell =
      exit === 'until-bash cancel'
        ? spyOn(runControl, 'runSubprocessUntilRunStops').mockRejectedValue(
            Object.assign(new Error('Workflow cancelled'), { cancelled: true })
          )
        : undefined;
    let iterations: number | undefined;
    try {
      iterations = await failedLoopIterations('grp', () =>
        executeDagWorkflow(
          dagOptions({
            deps: createMockDeps(store),
            platform,
            cwd: testDir,
            logDir: join(testDir, 'logs'),
            workflowRun,
            workflow: {
              name: 'loop-early-exit-usage',
              nodes: [
                {
                  id: 'grp',
                  kind: 'loop_group',
                  loop: {
                    until_bash:
                      exit === 'completion error'
                        ? 'test -n "$skipped.output"'
                        : exit === 'until-bash cancel'
                          ? 'true'
                          : 'false',
                    max_iterations: 4,
                    fresh_context: false,
                    nodes: [
                      { id: 'b', kind: 'agent', source: { kind: 'inline', prompt: 'Work.' } },
                      ...(exit === 'completion error'
                        ? [
                            {
                              id: 'skipped',
                              kind: 'agent' as const,
                              source: { kind: 'inline' as const, prompt: 'Skip.' },
                              depends_on: ['b'],
                              when: "$b.output == 'never'",
                            },
                          ]
                        : []),
                    ],
                  },
                },
              ],
            },
          })
        )
      );
    } finally {
      shell?.mockRestore();
    }
    expect(calls).toBe(exit === 'completion error' || exit === 'until-bash cancel' ? 1 : 2);
    expect(iterations).toBe(calls);
    const loopFailure = persistedEvents(store).find(
      event => event.event_type === 'node_failed' && event.step_name === 'grp'
    );
    expect(loopFailure?.data?.failure_kind).toBe(
      exit === 'completion error' ? 'unknown' : 'cancelled'
    );
    if (exit === 'completion error')
      expect(loopFailure?.data?.error).toContain("cannot resolve '$skipped.output'");
    // A stop before or after the body keeps the last accepted iteration's output.
    if (exit === 'post-body cancel' || exit === 'between-iteration cancel')
      expect(loopFailure?.data?.node_output).toBe('Paid work.');
    expect(loopFailure?.data?.cost_usd).toBe(0.05 * calls);
    expect(loopFailure?.data?.spend).toMatchObject({
      costUsd: { source: 'provider', value: 0.05 * calls },
      tokens: {
        source: 'provider',
        value: {
          input: 100 * calls,
          output: 10 * calls,
          cacheRead: 40 * calls,
          cacheWrite: 5 * calls,
        },
      },
    });
    expect(runUsageWrites(store)).toEqual([
      {
        total_cost_usd: 0.05 * calls,
        total_tokens_in: 100 * calls,
        total_tokens_out: 10 * calls,
        total_cache_read_tokens: 40 * calls,
        total_cache_write_tokens: 5 * calls,
      },
    ]);
    const snapshot = await foldDagResumeSnapshot(persistedEvents(store), workflowRun.id);
    expect(snapshot.costUsd).toBe(0.05 * calls);
    expect(snapshot.tokens).toEqual({
      input: 100 * calls,
      output: 10 * calls,
      cacheRead: 40 * calls,
      cacheWrite: 5 * calls,
    });
    const rows = await readTranscript(join(testDir, 'logs'), workflowRun.id);
    const loopRow = rows.find(row => row.type === 'node_error' && row.step === 'grp');
    expect(loopRow).toBeDefined();
    expect(loopRow).not.toHaveProperty('cost_usd');
    expect(loopRow).not.toHaveProperty('tokens');
    expect(
      rows
        .filter(row => row.type === 'node_complete' || row.type === 'node_error')
        .reduce((total, row) => total + (typeof row.cost_usd === 'number' ? row.cost_usd : 0), 0)
    ).toBeCloseTo(0.05 * calls, 5);
  });

  it('a node cancelled by the user leaves its spend in the transcript', async () => {
    // The abort branch called no logNodeError at all, so a cancelled node produced no
    // transcript row whatsoever — not even one without usage (#2693). It is the only
    // terminal outcome in executeNodeInternal that was missing from the transcript.
    //
    // The cancel is driven the way production drives it: the throttled mid-stream
    // status check sees a non-running run and aborts. setSystemTime jumps past
    // CANCEL_CHECK_INTERVAL_MS between chunks so that check fires deterministically,
    // and the usage-bearing result chunk is delivered BEFORE the jump so the node has
    // something to report by the time it is torn down.
    let usageDelivered = false;
    mockSendQueryDag.mockImplementation(async function* () {
      // A live background task keeps the stream open past the result chunk, which is
      // what lets the node still be streaming once it has usage to report.
      yield {
        type: 'subtask',
        taskId: 't-live',
        status: 'started',
        taskType: 'local_agent',
        description: 'still running',
      };
      yield { type: 'agent_message_chunk', text: 'partial work' };
      yield { type: 'result', sessionId: 'sid-x', cost: 0.02, tokens: { input: 30, output: 3 } };
      usageDelivered = true;
      setSystemTime(new Date(Date.now() + 11_000));
      yield { type: 'agent_message_chunk', text: 'MUST NOT BE REACHED' };
    });

    const store = createMockStore();
    (store.getWorkflowRunStatus as Mock<() => Promise<string | null>>).mockImplementation(() =>
      Promise.resolve(usageDelivered ? 'cancelled' : 'running')
    );
    const logDir = join(testDir, 'logs');
    const workflowRun = makeWorkflowRun('cancel-transcript-run');

    try {
      await executeDagWorkflow(
        dagOptions({
          deps: createMockDeps(store),
          conversationId: 'conv-cancel',
          cwd: testDir,
          workflow: {
            name: 'cancel-transcript',
            nodes: [{ id: 'only', kind: 'agent', source: { kind: 'inline', prompt: 'Work.' } }],
          },
          workflowRun,
          logDir,
        })
      );
    } finally {
      setSystemTime(); // restore the real clock
    }

    // Prove the abort branch is the one that ran: it is the only path that reports
    // exactly 'Cancelled by user'.
    const rows = await readTranscript(logDir, workflowRun.id);
    const cancelRow = rows.find(row => row.type === 'node_error' && row.step === 'only');
    expect(cancelRow?.error).toBe('Cancelled by user');
    expect(cancelRow?.cost_usd).toBe(0.02);
    expect(cancelRow?.tokens).toEqual({ input: 30, output: 3 });

    const failedEvent = store.createWorkflowEvent.mock.calls
      .map(([event]) => event)
      .find(event => event.event_type === 'node_failed' && event.step_name === 'only');
    expect(typeof failedEvent?.data?.duration_ms).toBe('number');
    // The cancelled record keeps the prose the turn streamed before the stop.
    expect(failedEvent?.data?.node_output).toContain('partial work');
  });

  it('records usage when the run is CANCELLED out of band mid-flight', async () => {
    // A cancel is driven by another process (CLI abandon, the API abandon route, a
    // fan-out cancelling a child), so the cancelling side has no usage in scope. The
    // executing side notices at its next status check and bails out of BOTH terminal
    // writers — which is exactly why the usage write cannot live in either of them.
    mockSendQueryDag.mockImplementation(async function* () {
      yield { type: 'agent_message_chunk', text: 'work done before the cancel landed' };
      yield {
        type: 'result',
        sessionId: 'sid-cancel',
        cost: 0.02,
        tokens: { input: 30, output: 3 },
      };
    });

    const store = createMockStore();
    // The cancel lands the moment the node finishes — pinned to the node's own
    // node_completed write so the run is unambiguously past accumulation and the
    // during-streaming cancel check never tears the node down mid-stream.
    let nodeFinished = false;
    const realPersistEvent = store.persistWorkflowEvent;
    store.persistWorkflowEvent = mock<IWorkflowStore['persistWorkflowEvent']>(data => {
      if (data.event_type === 'node_completed') nodeFinished = true;
      return realPersistEvent(data);
    });
    store.getWorkflowRunStatus = mock(() =>
      Promise.resolve(nodeFinished ? ('cancelled' as const) : ('running' as const))
    );
    const mockDeps = createMockDeps(store);

    await executeDagWorkflow(
      dagOptions({
        deps: mockDeps,
        conversationId: 'conv-usage',
        cwd: testDir,
        workflow: {
          name: 'usage-on-cancel',
          nodes: [
            { id: 'spend', kind: 'agent', source: { kind: 'inline', prompt: 'Burn some tokens.' } },
          ],
        },
        workflowRun: makeWorkflowRun(),
      })
    );

    expect(store.completeWorkflowRun).not.toHaveBeenCalled();
    expect(store.failWorkflowRun).not.toHaveBeenCalled();
    expect(runUsageWrites(store)).toEqual([
      { total_cost_usd: 0.02, total_tokens_in: 30, total_tokens_out: 3 },
    ]);
  });

  it('records usage accumulated before an attention wait PAUSES the run', async () => {
    // A paused run may never resume (an operator can abandon it, cancelling it without
    // running it again), so the pause is its only chance to record what it spent.
    mockSendQueryDag.mockImplementation(async function* () {
      yield { type: 'agent_message_chunk', text: 'analysis' };
      yield {
        type: 'result',
        sessionId: 'sid-pause',
        cost: 0.04,
        tokens: { input: 60, output: 6 },
      };
    });

    const store = createMockStore();
    let paused = false;
    store.pauseWorkflowRunForWait = mock(() => {
      paused = true;
      return Promise.resolve();
    });
    store.getWorkflowRunStatus = mock(() =>
      Promise.resolve(paused ? ('paused' as const) : ('running' as const))
    );
    const mockDeps = createMockDeps(store);

    await executeDagWorkflow(
      dagOptions({
        deps: mockDeps,
        conversationId: 'conv-usage',
        cwd: testDir,
        workflow: {
          name: 'usage-on-pause',
          nodes: [
            { id: 'analyze', kind: 'agent', source: { kind: 'inline', prompt: 'Analyze.' } },
            dagNodeSchema.parse({
              id: 'review',
              wait: { attention: 'Ship it?', form: 'approval' },
              depends_on: ['analyze'],
            }),
          ],
        },
        workflowRun: makeWorkflowRun(),
      })
    );

    expect(store.pauseWorkflowRunForWait).toHaveBeenCalled();
    expect(store.completeWorkflowRun).not.toHaveBeenCalled();
    expect(runUsageWrites(store)).toEqual([
      { total_cost_usd: 0.04, total_tokens_in: 60, total_tokens_out: 6 },
    ]);
  });

  it("one node reporting a non-finite cost does not erase the whole run's cost", async () => {
    // NaN > 0 is false, so an unguarded NaN would drop total_cost_usd for EVERY node in
    // the run, silently — the exact loss this work exists to remove, arriving through a
    // provider instead of a code path. Tokens have carried this guard; cost had not.
    let call = 0;
    mockSendQueryDag.mockImplementation(async function* () {
      call++;
      if (call === 1) {
        yield { type: 'agent_message_chunk', text: 'good node' };
        yield { type: 'result', sessionId: 'sid-ok', cost: 0.05, tokens: { input: 10, output: 2 } };
        return;
      }
      yield { type: 'agent_message_chunk', text: 'bad provider' };
      yield {
        type: 'result',
        sessionId: 'sid-nan',
        cost: Number.NaN,
        tokens: { input: 4, output: 1 },
      };
    });

    const store = createMockStore();
    const mockDeps = createMockDeps(store);

    await executeDagWorkflow(
      dagOptions({
        deps: mockDeps,
        conversationId: 'conv-usage',
        cwd: testDir,
        workflow: {
          name: 'usage-nan-cost',
          nodes: [
            { id: 'good', kind: 'agent', source: { kind: 'inline', prompt: 'Spend normally.' } },
            {
              id: 'bad',
              kind: 'agent',
              source: { kind: 'inline', prompt: 'Report a broken cost.' },
              depends_on: ['good'],
            },
          ],
        },
        workflowRun: makeWorkflowRun(),
      })
    );

    // The healthy node's spend survives; only the broken node's contribution is dropped.
    // Tokens are unaffected — both nodes reported finite ones.
    expect(runUsageWrites(store)).toEqual([
      { total_cost_usd: 0.05, total_tokens_in: 14, total_tokens_out: 3 },
    ]);
  });

  it('a failed usage write is logged and never fails the run', async () => {
    // persistRunUsage is documented best-effort: a bookkeeping write must not turn an
    // otherwise-fine run into a failed one. Documented, but never watched failing — and
    // the durability tail stands between the run and its own completion, so a throw here
    // would be maximally disruptive.
    mockSendQueryDag.mockImplementation(async function* () {
      yield { type: 'agent_message_chunk', text: 'done' };
      yield {
        type: 'result',
        sessionId: 'sid-dbfail',
        cost: 0.02,
        tokens: { input: 9, output: 3 },
      };
    });

    const store = createMockStore();
    store.updateWorkflowRun = mock(
      (_id: string, updates: { metadata?: Record<string, unknown> }): Promise<void> =>
        updates.metadata && 'total_cost_usd' in updates.metadata
          ? Promise.reject(new Error('Workflow run not found (id: gone)'))
          : Promise.resolve()
    );
    const mockDeps = createMockDeps(store);

    await executeDagWorkflow(
      dagOptions({
        deps: mockDeps,
        conversationId: 'conv-usage',
        cwd: testDir,
        workflow: {
          name: 'usage-write-fails',
          nodes: [
            { id: 'spend', kind: 'agent', source: { kind: 'inline', prompt: 'Burn some tokens.' } },
          ],
        },
        workflowRun: makeWorkflowRun(),
      })
    );

    // The run still completes normally — the usage figure is simply absent, and every
    // reader type-guards that. Absent is safe; plausible-and-wrong is the failure mode.
    expect(store.completeWorkflowRun).toHaveBeenCalled();
    expect(store.failWorkflowRun).not.toHaveBeenCalled();
    // ...and the loss is recorded rather than swallowed.
    expect(
      (mockLogFn as unknown as Mock<(obj: unknown, msg?: string) => void>).mock.calls.some(
        call => call[1] === 'dag.run_usage_persist_failed'
      )
    ).toBe(true);
  });

  it('records usage when a store write escapes', async () => {
    // A halt's rejected cancel write interrupts the layer before its usage reaches the
    // run accumulator. It must survive without a terminal transition.
    mockSendQueryDag.mockImplementation(async function* () {
      yield { type: 'agent_message_chunk', text: 'spent before the halt write failed' };
      yield {
        type: 'result',
        sessionId: 'sid-throw',
        cost: 0.01,
        tokens: { input: 20, output: 2 },
        structuredOutput: { green: true },
      };
    });

    const store = createMockStore();
    store.getDagResumeSnapshot.mockImplementation(async id =>
      foldDagResumeSnapshot(persistedEvents(store), id)
    );
    let announceNodeFinished: (() => void) | undefined;
    const nodeFinishedSignal = new Promise<void>(resolve => {
      announceNodeFinished = resolve;
    });
    const realPersistEvent = store.persistWorkflowEvent;
    store.persistWorkflowEvent = mock<IWorkflowStore['persistWorkflowEvent']>(data => {
      if (data.event_type === 'node_completed') {
        announceNodeFinished?.();
      }
      return realPersistEvent(data);
    });

    // Ordering is the real discriminator. The unwind catch runs AFTER runLayers throws, so
    // the usage write must land after the rejected cancel write. A write placed inside runLayers
    // (per-node or per-layer) would satisfy a bare "usage was persisted" assertion while
    // recording BEFORE the throw — and would not need the unwind backstop at all.
    const order: string[] = [];
    const realUpdateRun = store.updateWorkflowRun;
    store.updateWorkflowRun = mock<IWorkflowStore['updateWorkflowRun']>((id, updates) => {
      if (updates.metadata && 'total_cost_usd' in updates.metadata) order.push('usage-write');
      return realUpdateRun(id, updates);
    });

    // The halt sibling starts concurrently but waits for the spending node to finish
    // before its cancel write rejects, so the usage write is left to the unwind backstop.
    const platform = createMockPlatform();
    platform.sendMessage = mock(async (_conversationId, message): Promise<void> => {
      if (message.includes('Workflow cancelled')) await nodeFinishedSignal;
    });
    store.cancelWorkflowRun = mock<IWorkflowStore['cancelWorkflowRun']>(() => {
      order.push('cancel-write-rejected');
      return Promise.reject(new Error('database unavailable'));
    });

    await expect(
      executeDagWorkflow(
        dagOptions({
          deps: createMockDeps(store),
          platform,
          conversationId: 'conv-usage',
          cwd: testDir,
          workflow: {
            name: 'usage-on-throw',
            nodes: [
              {
                id: 'spend',
                kind: 'agent',
                source: { kind: 'inline', prompt: 'Burn some tokens.' },
                output_format: {
                  type: 'object',
                  properties: { green: { type: 'boolean' } },
                  required: ['green'],
                },
              },
              { id: 'stop', kind: 'halt', reason: 'stop the run' },
            ],
          },
          workflowRun: makeWorkflowRun(),
        })
      )
    ).rejects.toMatchObject({ name: 'TerminalStatusWriteError' });

    // Neither terminal writer ran — the throw skipped them both — yet the spend survived.
    expect(store.completeWorkflowRun).not.toHaveBeenCalled();
    expect(store.failWorkflowRun).not.toHaveBeenCalled();
    expect(runUsageWrites(store)).toEqual([
      { total_cost_usd: 0.01, total_tokens_in: 20, total_tokens_out: 2 },
    ]);
    // The durable backstop runs only after the write that killed layer aggregation.
    expect(order[0]).toBe('cancel-write-rejected');
    expect(order.indexOf('cancel-write-rejected')).toBeLessThan(order.indexOf('usage-write'));
  });
});

describe('executeDagWorkflow -- the outcome is written when the run completes (#5660)', () => {
  let testDir: string;

  const booleanSchema = {
    type: 'object',
    properties: { green: { type: 'boolean' } },
    required: ['green'],
  };

  const resultNode = (
    alwaysRun = false,
    output_format: Record<string, unknown> = booleanSchema
  ): DagNode => ({
    id: 'result',
    kind: 'agent',
    source: { kind: 'inline', prompt: 'author the result' },
    ...(alwaysRun ? { always_run: true } : {}),
    output_format,
  });

  const mockStructuredResult = (value: Record<string, unknown>): void => {
    mockSendQueryDag.mockImplementation(async function* () {
      yield { type: 'agent_message_chunk', text: JSON.stringify(value) };
      yield { type: 'result', sessionId: 'outcome-session', structuredOutput: value };
    });
  };

  const run = async (
    store: MockWorkflowStore,
    nodes: DagNode[],
    options: {
      workflowRun?: WorkflowRun;
      outcome?: string | false;
      priorCompletedNodes?: Map<string, PersistedNodeOutput>;
      runEndedStarts?: WorkflowDeps['runEndedStarts'];
      platform?: ReturnType<typeof createMockPlatform>;
      observeItemMerge?: () => Promise<void>;
    } = {}
  ): Promise<void> => {
    await executeDagWorkflow(
      dagOptions({
        deps: { ...createMockDeps(store), runEndedStarts: options.runEndedStarts },
        ...(options.platform ? { platform: options.platform } : {}),
        conversationId: 'conv-outcome',
        cwd: testDir,
        workflow: {
          name: 'completed-outcome',
          nodes,
          ...(options.outcome === false
            ? {}
            : { returns: 'result', result: { outcome: options.outcome ?? 'green' } }),
        },
        workflowRun: options.workflowRun ?? makeWorkflowRun('completed-outcome-run'),
        priorCompletedNodes: options.priorCompletedNodes,
        observeItemMerge: options.observeItemMerge,
      })
    );
  };

  /** The `result` argument of the one completion write. */
  const completedWith = (store: MockWorkflowStore): unknown => {
    expect(store.completeWorkflowRun).toHaveBeenCalledTimes(1);
    return store.completeWorkflowRun.mock.calls[0]?.[3];
  };

  beforeEach(async () => {
    testDir = join(tmpdir(), `dag-outcome-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    await mkdir(testDir, { recursive: true });
    mockSendQueryDag.mockClear();
    mockGetAgentProviderDag.mockClear();
  });

  afterEach(async () => {
    mockSendQueryDag.mockImplementation(async function* () {
      yield { type: 'agent_message_chunk', text: 'DAG AI response' };
      yield { type: 'result', sessionId: 'dag-session-id' };
    });
    await removeTempTree(testDir);
  });

  it('completes a boolean false as the failed outcome, with lifecycle completion', async () => {
    mockStructuredResult({ green: false });
    const store = createMockStore();

    await run(store, [resultNode()]);

    expect(completedWith(store)).toEqual({ outcome: { kind: 'boolean', value: 'failed' } });
    expect(store.failWorkflowRun).not.toHaveBeenCalled();
  });

  it('completes an enum outcome with its value', async () => {
    mockStructuredResult({ stage: 'built' });
    const store = createMockStore();

    await run(
      store,
      [
        resultNode(false, {
          type: 'object',
          properties: { stage: { type: 'string', enum: ['built', 'stop'] } },
          required: ['stage'],
        }),
      ],
      { outcome: 'stage' }
    );

    expect(completedWith(store)).toEqual({ outcome: { kind: 'enum', value: 'built' } });
  });

  it("prepares the starts its end causes against the item's merge its end observed", async () => {
    mockStructuredResult({ green: true });
    const store = createMockStore();
    const receipt = { receipt: { id: 'after-merge' } } as unknown as SourceReceiptAcceptance;
    // The observation records the merge only after a timer, as a forge read would.
    let merged = false;
    await run(store, [resultNode()], {
      workflowRun: makeWorkflowRun('land-run', { item_id: 'item-1' }),
      observeItemMerge: async () => {
        await new Promise(resolve => setTimeout(resolve, 10));
        merged = true;
      },
      // A run-ended binding that starts only after its item merged.
      runEndedStarts: async () => ({ receipts: merged ? [receipt] : [], linked: [], unread: [] }),
    });
    expect(completedWith(store)).toMatchObject({ startReceipts: [receipt] });
  });

  it('hands the starts its end causes, read from its result and inputs, to the completing write', async () => {
    mockStructuredResult({ green: true, plan: 'ship it' });
    const store = createMockStore();
    const receipt = { receipt: { id: 'r' } } as unknown as SourceReceiptAcceptance;
    const linked = { endedRunId: 'ended-run' } as unknown as LinkedRunEndedStart;
    const seen: RunEnd[] = [];

    await run(store, [resultNode()], {
      workflowRun: makeWorkflowRun('ended-run', { metadata: { inputs: { issue: 'i-1' } } }),
      runEndedStarts: async ended => {
        seen.push(ended);
        return { receipts: [receipt], linked: [linked], unread: [] };
      },
    });

    expect(seen).toMatchObject([
      {
        run: { id: 'ended-run' },
        outcome: { kind: 'boolean', value: 'succeeded' },
        outcomeForm: { kind: 'boolean' },
        result: { green: true, plan: 'ship it' },
        inputs: { issue: 'i-1' },
      },
    ]);
    expect(completedWith(store)).toEqual({
      outcome: { kind: 'boolean', value: 'succeeded' },
      startReceipts: [receipt],
      linkedStarts: [linked],
    });
  });

  // A replayed completion that kept only text: the binding reads what the terminal record
  // holds, the text as a string, and nothing once the text passed the persisted cap.
  it.each([
    ['text within the cap', JSON.stringify({ green: true, plan: 'x' }), false],
    ['text past the cap', JSON.stringify({ green: true, pad: 'x'.repeat(40_000) }), true],
  ])('hands a binding the result its terminal record holds for %s', async (_, output, cut) => {
    const store = createMockStore();
    const seen: RunEnd[] = [];

    await run(store, [resultNode()], {
      priorCompletedNodes: new Map([['result', { output }]]),
      runEndedStarts: async ended => {
        seen.push(ended);
        return { receipts: [], linked: [], unread: [] };
      },
    });

    const replayed = persistedEvents(store).find(
      e => e.event_type === 'node_skipped_prior_success'
    );
    expect(replayed?.data?.node_output_truncated === true).toBe(cut);
    expect(seen).toHaveLength(1);
    const [end] = seen;
    expect(end !== undefined && 'result' in end ? end.result : 'no outcome').toEqual(
      cut ? undefined : output
    );
  });

  it('fails the run naming the reason when its triggers directory cannot be read', async () => {
    mockStructuredResult({ green: true });
    const store = createMockStore();

    await run(store, [resultNode()], {
      runEndedStarts: async () => {
        throw new Error("ENOTDIR: not a directory, scandir '/home/triggers'");
      },
    });

    expect(store.completeWorkflowRun).not.toHaveBeenCalled();
    expect(store.failWorkflowRun.mock.calls[0]?.[1]).toContain('/home/triggers');
  });

  it('completes past a trigger file that does not read, recording on its stop that its hand-off may be incomplete', async () => {
    mockStructuredResult({ green: true });
    const store = createMockStore();
    const unread = {
      file: '/home/triggers/b.json',
      reason: 'Trigger file /home/triggers/b.json is not readable JSON',
      fix: 'fix the JSON in /home/triggers/b.json or delete it',
    };
    const receipt = { receipt: { id: 'good' } } as unknown as SourceReceiptAcceptance;

    await run(store, [resultNode()], {
      workflowRun: makeWorkflowRun('ended-run', { item_id: 'item-1' }),
      runEndedStarts: async () => ({ receipts: [receipt], linked: [], unread: [unread] }),
    });

    expect(store.failWorkflowRun).not.toHaveBeenCalled();
    // The other bindings' starts still land with the completion.
    expect(completedWith(store)).toMatchObject({ startReceipts: [receipt] });
    const metadata = store.completeWorkflowRun.mock.calls[0]?.[2] as Record<string, unknown>;
    expect(readItemStopped(metadata)?.handOffIncomplete).toEqual([unread]);
  });

  it('reads the trigger files for an end with no outcome too, and records one that does not read', async () => {
    mockStructuredResult({ green: true });
    const store = createMockStore();
    const unread = {
      file: '/home/triggers/b.json',
      reason: 'Trigger file /home/triggers/b.json is not readable JSON',
      fix: 'fix the JSON in /home/triggers/b.json or delete it',
    };
    const seen: RunEnd[] = [];

    await run(store, [resultNode()], {
      outcome: false,
      workflowRun: makeWorkflowRun('ended-run', { item_id: 'item-1' }),
      runEndedStarts: async ended => {
        seen.push(ended);
        return { receipts: [], linked: [], unread: [unread] };
      },
    });

    // No outcome, so no facts to match a run-ended binding against: only the run.
    expect(seen).toEqual([{ run: expect.objectContaining({ id: 'ended-run' }) }]);
    expect(store.failWorkflowRun).not.toHaveBeenCalled();
    const metadata = store.completeWorkflowRun.mock.calls[0]?.[2] as Record<string, unknown>;
    expect(readItemStopped(metadata)?.handOffIncomplete).toEqual([unread]);
  });

  it('fails the run naming the field when the completed value is not of the declared form', async () => {
    const store = createMockStore();

    // A rehydrated output is not re-validated against its schema, so it can carry a value
    // the declared boolean does not admit.
    await run(store, [resultNode()], {
      priorCompletedNodes: new Map([['result', { output: JSON.stringify({ green: 'yes' }) }]]),
    });

    expect(store.completeWorkflowRun).not.toHaveBeenCalled();
    expect(store.failWorkflowRun).toHaveBeenCalledTimes(1);
    expect(store.failWorkflowRun.mock.calls[0]?.[1]).toContain(
      "returns.outcome 'green' on node 'result' is not a boolean"
    );
  });

  it('writes no outcome while later work runs after the returns node completed', async () => {
    let releaseLater: (() => void) | undefined;
    const laterReleased = new Promise<void>(resolve => {
      releaseLater = resolve;
    });
    let announceLaterStarted: (() => void) | undefined;
    const laterStarted = new Promise<void>(resolve => {
      announceLaterStarted = resolve;
    });
    mockSendQueryDag.mockImplementation(async function* (prompt) {
      if (prompt.includes('author the result')) {
        yield { type: 'agent_message_chunk', text: JSON.stringify({ green: true }) };
        yield { type: 'result', sessionId: 'outcome-session', structuredOutput: { green: true } };
        return;
      }
      announceLaterStarted?.();
      await laterReleased;
      yield { type: 'agent_message_chunk', text: 'later finished' };
      yield { type: 'result', sessionId: 'later-session' };
    });
    const store = createMockStore();

    const runPromise = run(store, [
      resultNode(),
      {
        id: 'later',
        kind: 'agent',
        source: { kind: 'inline', prompt: 'wait for release' },
        depends_on: ['result'],
      },
    ]);
    await laterStarted;

    // A process that died here would leave only these writes behind: none carries an outcome.
    expect(store.completeWorkflowRun).not.toHaveBeenCalled();
    const writtenKeys = store.updateWorkflowRun.mock.calls.flatMap(([, updates]) =>
      Object.keys(updates)
    );
    expect(writtenKeys).not.toContain('outcome');
    expect(writtenKeys).not.toContain('completed_outcome');

    releaseLater?.();
    await runPromise;
    expect(completedWith(store)).toEqual({ outcome: { kind: 'boolean', value: 'succeeded' } });
  });

  it('completes with the value of a returns node re-executed on resume', async () => {
    mockStructuredResult({ green: false });
    const store = createMockStore();

    await run(store, [resultNode(true)], {
      priorCompletedNodes: new Map([['result', { output: JSON.stringify({ green: true }) }]]),
    });

    expect(completedWith(store)).toEqual({ outcome: { kind: 'boolean', value: 'failed' } });
  });

  /** The messages the run sent that say it completed with no outcome. */
  const noOutcomeMessages = (platform: ReturnType<typeof createMockPlatform>): string[] =>
    platform.sendMessage.mock.calls
      .map(call => String(call[1]))
      .filter(text => text.includes('completed with no outcome'));

  it('completes an undeclared workflow with no outcome', async () => {
    mockStructuredResult({ green: true });
    const store = createMockStore();
    const platform = createMockPlatform();

    await run(store, [resultNode()], { outcome: false, platform });

    expect(completedWith(store)).toBeUndefined();
    expect(noOutcomeMessages(platform)).toEqual([]);
  });

  it('says the run completed with no outcome when its returns node was skipped', async () => {
    mockStructuredResult({ green: true });
    const store = createMockStore();
    const platform = createMockPlatform();

    await run(
      store,
      [
        { id: 'gate', kind: 'agent', source: { kind: 'inline', prompt: 'decide' } },
        { ...resultNode(), depends_on: ['gate'], when: "$gate.output == 'never'" },
      ],
      { platform }
    );

    expect(completedWith(store)).toBeUndefined();
    expect(noOutcomeMessages(platform)).toEqual([
      "\u2139\ufe0f Workflow 'completed-outcome' completed with no outcome: its returns node 'result' was skipped, so nothing bound to its outcome starts.",
    ]);
  });
});

describe('executeDagWorkflow -- run budget (#2814)', () => {
  let testDir: string;

  beforeEach(async () => {
    testDir = join(tmpdir(), `dag-budget-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    await mkdir(testDir, { recursive: true });
    mockSendQueryDag.mockClear();
    mockGetAgentProviderDag.mockClear();
  });

  afterEach(async () => {
    mockSendQueryDag.mockImplementation(async function* () {
      yield { type: 'agent_message_chunk', text: 'DAG AI response' };
      yield { type: 'result', sessionId: 'dag-session-id' };
    });
    await removeTempTree(testDir);
  });

  const ai = (id: string, depends_on?: string[], extra?: Partial<AgentNode>): AgentNode => ({
    id,
    kind: 'agent',
    source: { kind: 'inline', prompt: `Do ${id}` },
    ...(depends_on ? { depends_on } : {}),
    ...extra,
  });
  const sh = (id: string, depends_on?: string[]): DagNode => ({
    id,
    kind: 'exec',
    runtime: 'sh',
    script: 'echo ok',
    ...(depends_on ? { depends_on } : {}),
  });

  /** Every provider call reports `cost` (or none when undefined). */
  function providerCosts(cost: number | undefined): void {
    mockSendQueryDag.mockImplementation(async function* () {
      yield { type: 'agent_message_chunk', text: 'done' };
      yield { type: 'result', sessionId: 's', ...(cost !== undefined ? { cost } : {}) };
    });
  }

  /** A store whose resume read folds the rows written so far, as the real stores do. */
  function durableStore(): MockWorkflowStore {
    const store = createMockStore();
    store.getDagResumeSnapshot.mockImplementation(async id =>
      foldDagResumeSnapshot(persistedEvents(store), id)
    );
    return store;
  }

  async function run(
    workflow: TestWorkflowDefinition,
    store = durableStore(),
    extra: Partial<DagOptionsOverrides> = {}
  ): Promise<MockWorkflowStore> {
    await executeDagWorkflow(
      dagOptions({
        deps: createMockDeps(store),
        cwd: testDir,
        workflow,
        workflowRun: makeWorkflowRun('budget-run'),
        ...extra,
      })
    );
    return store;
  }

  const refusals = (store: MockWorkflowStore) =>
    persistedEvents(store).filter(e => e.event_type === 'run_budget_refused');
  const started = (store: MockWorkflowStore, step: string) =>
    persistedEvents(store).filter(e => e.event_type === 'node_started' && e.step_name === step);
  const exitReason = (store: MockWorkflowStore) =>
    (store.failWorkflowRun.mock.calls[0]?.[2] as { exitReason?: string } | undefined)?.exitReason;

  /** What a cold resume hands the executor, read through the same store handoff. */
  async function resumeOptions(store: MockWorkflowStore): Promise<Partial<DagOptionsOverrides>> {
    const inspection = await inspectResumableRun(
      createMockDeps(store),
      makeWorkflowRun('budget-run')
    );
    if (!inspection) throw new Error('Expected the refused run to be resumable');
    return {
      priorCompletedNodes: inspection.priorCompletedNodes,
      priorUsage: inspection.priorUsage,
    };
  }

  it('refuses the next attempt once the work ceiling is reached, before it starts', async () => {
    providerCosts(0.1);
    const store = await run({
      name: 'units',
      budget: { max_work_units: 2 },
      nodes: [ai('a'), ai('b', ['a']), ai('c', ['b'])],
    });
    expect(mockSendQueryDag).toHaveBeenCalledTimes(2);
    expect(exitReason(store)).toBe('budget_refused');
    expect(started(store, 'c')).toHaveLength(0);
    expect(
      persistedEvents(store).some(e => e.step_name === 'c' && e.event_type === 'node_failed')
    ).toBe(false);
    expect(refusals(store)).toHaveLength(1);
    expect(refusals(store)[0].data).toMatchObject({
      reason: 'work_units_exhausted',
      node: 'c',
      consumed: { work_units: 2 },
    });
  });

  it('lets an admitted attempt overshoot the spend ceiling and refuses the next one', async () => {
    providerCosts(0.6);
    const store = await run({
      name: 'spend',
      budget: { max_spend_usd: 1 },
      nodes: [ai('a'), ai('b', ['a']), ai('c', ['b'])],
    });
    expect(mockSendQueryDag).toHaveBeenCalledTimes(2);
    expect(refusals(store)[0].data).toMatchObject({
      reason: 'spend_exhausted',
      node: 'c',
      consumed: { work_units: 2, spend_usd: 1.2 },
    });
  });

  it('counts a retry as a work unit and refuses it once the spend is gone', async () => {
    mockSendQueryDag.mockImplementation(async function* () {
      yield {
        type: 'result',
        isError: true,
        errorSubtype: 'error_during_execution',
        errors: ['crash'],
        failure: { class: 'transient', evidence: 'crash' },
        sessionId: 's',
        cost: 0.6,
      };
    });
    const store = await run({
      name: 'retry',
      budget: { max_spend_usd: 0.5 },
      nodes: [ai('a', undefined, { retry: { max_attempts: 2, delay_ms: 1 } })],
    });
    expect(mockSendQueryDag).toHaveBeenCalledTimes(1);
    expect(exitReason(store)).toBe('budget_refused');
    expect(refusals(store)[0].data).toMatchObject({ reason: 'spend_exhausted', node: 'a' });
    // The refused retry's earlier attempt still counts toward the run's recorded spend.
    expect(runUsageWrites(store).at(-1)?.total_cost_usd).toBe(0.6);
  });

  it('admits exactly the remaining units from a parallel layer and lets them finish', async () => {
    providerCosts(0.1);
    const store = await run({
      name: 'parallel',
      budget: { max_work_units: 2 },
      nodes: [ai('a'), ai('b'), ai('c')],
    });
    expect(mockSendQueryDag).toHaveBeenCalledTimes(2);
    expect(persistedEvents(store).filter(e => e.event_type === 'node_completed')).toHaveLength(2);
    expect(
      persistedEvents(store).filter(e => e.event_type === 'run_budget_work_unit')
    ).toHaveLength(2);
    expect(exitReason(store)).toBe('budget_refused');
  });

  it('fails a spend-limited run as soon as an attempt reports no cost', async () => {
    providerCosts(undefined);
    const store = await run({
      name: 'unknown-cost',
      budget: { max_spend_usd: 5 },
      nodes: [ai('a'), ai('b', ['a'])],
    });
    expect(mockSendQueryDag).toHaveBeenCalledTimes(1);
    expect(started(store, 'b')).toHaveLength(0);
    expect(refusals(store)[0].data).toMatchObject({
      reason: 'cost_unavailable',
      cost_unavailable: { node: 'a', reason: 'not_reported' },
    });

    // A work ceiling alone does not need cost, so the same run completes.
    const unitsOnly = await run({
      name: 'unknown-cost-units',
      budget: { max_work_units: 5 },
      nodes: [ai('a'), ai('b', ['a'])],
    });
    expect(unitsOnly.completeWorkflowRun).toHaveBeenCalled();
    expect(refusals(unitsOnly)).toHaveLength(0);
  });

  it('treats an attempt that reported only part of its cost as unknown', async () => {
    mockSendQueryDag.mockImplementation(async function* () {
      yield { type: 'agent_message_chunk', text: 'done' };
      yield { type: 'result', sessionId: 's', cost: 0.2 };
      yield { type: 'result', sessionId: 's' };
    });
    const store = await run({
      name: 'partial',
      budget: { max_spend_usd: 5 },
      nodes: [ai('a'), ai('b', ['a'])],
    });
    expect(refusals(store)[0].data).toMatchObject({
      reason: 'cost_unavailable',
      cost_unavailable: { node: 'a', reason: 'partial' },
    });
    const completed = persistedEvents(store).find(
      e => e.event_type === 'node_completed' && e.step_name === 'a'
    );
    expect(completed?.data?.spend).toMatchObject({
      costUsd: { source: 'provider', value: 0.2, partial: true },
    });
    // Run telemetry keeps the reported value exactly as before.
    expect(runUsageWrites(store).at(-1)?.total_cost_usd).toBe(0.2);
  });

  it('rebuilds the same totals on cold resume and refuses again without calling the provider', async () => {
    providerCosts(0.1);
    const workflow = {
      name: 'resume-units',
      budget: { max_work_units: 2 },
      nodes: [ai('a'), ai('b', ['a']), ai('c', ['b'])],
    };
    const store = await run(workflow);
    const consumed = refusals(store)[0].data?.consumed;
    const snapshot = await foldDagResumeSnapshot(persistedEvents(store), 'budget-run');
    expect({ work_units: snapshot.budget.workUnits, spend_usd: snapshot.budget.spendUsd }).toEqual(
      consumed as { work_units: number; spend_usd: number }
    );

    // Cold resume: a new pass over the same durable rows.
    store.failWorkflowRun.mockClear();
    await run(workflow, store, await resumeOptions(store));
    expect(mockSendQueryDag).toHaveBeenCalledTimes(2);
    expect(exitReason(store)).toBe('budget_refused');
  });

  it('refuses a resumed spend-limited run at start when recorded spend is unknown', async () => {
    providerCosts(undefined);
    const workflow = {
      name: 'resume-unknown',
      budget: { max_spend_usd: 5 },
      nodes: [ai('a'), ai('b', ['a'])],
    };
    const store = await run(workflow);
    store.failWorkflowRun.mockClear();
    mockSendQueryDag.mockClear();
    await run(workflow, store, await resumeOptions(store));
    expect(mockSendQueryDag).not.toHaveBeenCalled();
    expect(exitReason(store)).toBe('budget_refused');
  });

  it('treats an attempt that started and never finished as unknown spend on resume', async () => {
    providerCosts(0.1);
    const seeded = createMockStore();
    const workflow = {
      name: 'interrupted',
      budget: { max_spend_usd: 5 },
      nodes: [ai('a')],
    };
    // A first pass that stopped after `a` started: its unit and start row, no terminal.
    await run({ ...workflow, budget: { max_work_units: 99 } }, seeded);
    const rows = persistedEvents(seeded).filter(
      e => e.event_type === 'run_budget_work_unit' || e.event_type === 'node_started'
    );

    const spendLimited = durableStore();
    spendLimited.getDagResumeSnapshot.mockImplementation(async id =>
      foldDagResumeSnapshot(rows, id)
    );
    mockSendQueryDag.mockClear();
    await run(workflow, spendLimited, { priorCompletedNodes: new Map() });
    expect(mockSendQueryDag).not.toHaveBeenCalled();
    expect(refusals(spendLimited)[0].data).toMatchObject({
      reason: 'cost_unavailable',
      cost_unavailable: { node: 'a', reason: 'interrupted' },
    });

    const unitsOnly = durableStore();
    unitsOnly.getDagResumeSnapshot.mockImplementation(async id => foldDagResumeSnapshot(rows, id));
    await run({ ...workflow, budget: { max_work_units: 5 } }, unitsOnly, {
      priorCompletedNodes: new Map(),
    });
    expect(mockSendQueryDag).toHaveBeenCalledTimes(1);
    expect(unitsOnly.completeWorkflowRun).toHaveBeenCalled();
  });

  it('never starts an attempt whose work-unit record cannot be written', async () => {
    providerCosts(0.1);
    const store = durableStore();
    store.persistWorkflowEvent.mockImplementation(async event => {
      if (event.event_type === 'run_budget_work_unit') throw new Error('disk full');
      await store.createWorkflowEvent(event);
    });
    await expect(
      run({ name: 'required-write', budget: { max_work_units: 3 }, nodes: [ai('a')] }, store)
    ).rejects.toBeInstanceOf(NodeEventWriteError);
    expect(mockSendQueryDag).not.toHaveBeenCalled();
    expect(started(store, 'a')).toHaveLength(0);
  });

  it('counts deterministic nodes as work but charges them no spend', async () => {
    const free = await run({
      name: 'bash-spend',
      budget: { max_spend_usd: 0.01 },
      nodes: [sh('x'), sh('y', ['x'])],
    });
    expect(free.completeWorkflowRun).toHaveBeenCalled();

    const counted = await run({
      name: 'bash-units',
      budget: { max_work_units: 1 },
      nodes: [sh('x'), sh('y', ['x'])],
    });
    expect(refusals(counted)[0].data).toMatchObject({ reason: 'work_units_exhausted', node: 'y' });
    expect(exitReason(counted)).toBe('budget_refused');
    // No AI attempt ran, so the refused run records no cost.
    expect(runUsageWrites(counted).some(write => 'total_cost_usd' in write)).toBe(false);
  });

  it('charges an attempt once on resume when its failure is recorded twice', async () => {
    mockSendQueryDag.mockImplementation(async function* () {
      yield {
        type: 'result',
        isError: true,
        errorSubtype: 'error_during_execution',
        errors: ['crash'],
        failure: { class: 'unknown', evidence: 'crash' },
        sessionId: 's',
        cost: 0.1,
      };
    });
    const store = await run(
      { name: 'double-terminal', budget: { max_spend_usd: 5 }, nodes: [ai('a')] },
      durableStore()
    );
    const events = persistedEvents(store);
    const failure = events.find(e => e.event_type === 'node_failed' && e.step_name === 'a');
    if (failure === undefined) throw new Error('Expected the attempt to fail');
    // An engine-side throw after the attempt finished makes the dispatch catch re-finish
    // its start record: a second terminal row for the same attempt id.
    const snapshot = await foldDagResumeSnapshot([...events, failure], 'budget-run');
    expect(snapshot.budget).toEqual({ workUnits: 1, spendUsd: 0.1 });
  });

  it('refuses later work in the same pass after an attempt throws once started', async () => {
    providerCosts(0.1);
    const nodes = [ai('a'), ai('b', ['a'], { trigger_rule: 'all_done' })];
    // Throws inside node `a`'s attempt, after its execution has begun.
    const throwingPlatform = () => {
      const platform = createMockPlatform();
      platform.getStreamingMode.mockImplementationOnce(() => {
        throw new Error('platform gone');
      });
      return platform;
    };

    const spendLimited = await run(
      { name: 'thrown', budget: { max_spend_usd: 5 }, nodes },
      durableStore(),
      { platform: throwingPlatform() }
    );
    expect(started(spendLimited, 'b')).toHaveLength(0);
    expect(refusals(spendLimited)[0].data).toMatchObject({
      reason: 'cost_unavailable',
      node: 'b',
      cost_unavailable: { node: 'a', reason: 'interrupted' },
    });

    const unitsOnly = await run(
      { name: 'thrown-units', budget: { max_work_units: 5 }, nodes },
      durableStore(),
      { platform: throwingPlatform() }
    );
    expect(started(unitsOnly, 'b')).toHaveLength(1);
    expect(refusals(unitsOnly)).toHaveLength(0);
  });

  it('charges no spend for an agent attempt that failed before calling its provider', async () => {
    providerCosts(0.1);
    const store = await run({
      name: 'missing-command',
      budget: { max_spend_usd: 5 },
      nodes: [
        { ...ai('a'), source: { kind: 'command', name: 'missing-command' } },
        ai('b', ['a'], { trigger_rule: 'all_done' }),
      ],
    });
    expect(refusals(store)).toHaveLength(0);
    expect(started(store, 'b')).toHaveLength(1);
    expect(mockSendQueryDag).toHaveBeenCalledTimes(1);
    const failed = persistedEvents(store).find(
      e => e.step_name === 'a' && e.event_type === 'node_failed'
    );
    expect(failed?.data).not.toHaveProperty('cost_usd');
    const record = failed && readNodeRecordEvent({ ...failed, data: failed.data });
    expect(record?.metadata?.spend.costUsd).toEqual({
      source: 'unavailable',
      reason: 'not_applicable',
    });
  });

  it('keeps an operator cancel instead of failing the run for its budget', async () => {
    providerCosts(0.1);
    const store = durableStore();
    store.getWorkflowRunStatus.mockImplementation(async () => 'cancelled');
    // One parallel layer, so the second node is refused inside the layer, before any
    // between-layer stop.
    await run(
      { name: 'cancelled', budget: { max_work_units: 1 }, nodes: [ai('a'), ai('b')] },
      store
    );
    expect(persistedEvents(store).filter(e => e.event_type === 'node_started')).toHaveLength(1);
    expect(store.failWorkflowRun).not.toHaveBeenCalled();
    expect(refusals(store)).toHaveLength(0);
  });

  it.each([
    ['bash', undefined, false],
    ['unpriced AI', undefined, true],
    ['free AI', 0, true],
    ['paid AI', 0.25, true],
  ] as const)(
    'preserves cost presence from %s when resuming into bash-only work',
    async (_label, cost, aiPrior) => {
      providerCosts(cost);
      const prior = aiPrior ? ai('prior') : sh('prior');
      const store = await run({ name: 'cost-presence', nodes: [prior] });
      const resume = await resumeOptions(store);
      expect(resume.priorUsage?.costUsd).toBe(cost);
      store.updateWorkflowRun.mockClear();
      mockSendQueryDag.mockClear();

      await run(
        { name: 'cost-presence', nodes: [prior, sh('remaining', ['prior'])] },
        store,
        resume
      );

      expect(store.completeWorkflowRun).toHaveBeenCalledTimes(2);
      expect(mockSendQueryDag).not.toHaveBeenCalled();
      expect(started(store, 'remaining')).toHaveLength(1);
      const writes = runUsageWrites(store);
      if (cost === undefined) {
        expect(writes.every(write => !('total_cost_usd' in write))).toBe(true);
      } else {
        expect(writes).toEqual([expect.objectContaining({ total_cost_usd: cost })]);
      }
    }
  );
});

describe('executeDagWorkflow -- the asks a run leaves are written when it completes', () => {
  let testDir: string;

  const asksSchema = {
    type: 'object',
    properties: { summary: { type: 'string' } },
    required: ['summary'],
  };
  const resultNode: DagNode = {
    id: 'decide',
    kind: 'agent',
    source: { kind: 'inline', prompt: 'decide' },
    output_format: asksSchema,
    retry: { max_attempts: 1, on_error: 'transient' },
  };
  const anAsk = {
    question: 'Keep the flag?',
    context: 'Two readings of the issue.',
    options: [
      { id: 'keep', does: 'Keep it.', cost: 'One more flag.' },
      { id: 'drop', does: 'Drop it.', cost: 'Old configs break.' },
    ],
    recommendation: { option: 'keep', why: 'Nothing needs it gone.' },
    artifacts: [],
  };

  /** The ask with the catch-all option the engine reserves written into it. */
  const withOther = {
    ...anAsk,
    options: [...anAsk.options, { id: 'other', does: 'Say what to do.', cost: 'Your time.' }],
  };

  const mockStructuredResult = (value: Record<string, unknown>): void => {
    mockSendQueryDag.mockImplementation(async function* () {
      yield { type: 'agent_message_chunk', text: JSON.stringify(value) };
      yield { type: 'result', sessionId: 'asks-session', structuredOutput: value };
    });
  };

  /** Why node `id` failed, as its event records it. */
  const nodeFailure = (store: MockWorkflowStore, id: string): string | undefined => {
    const failed = persistedEvents(store).find(
      event => event.event_type === 'node_failed' && event.step_name === id
    );
    return failed === undefined ? undefined : String(failed.data?.error);
  };

  const run = async (
    store: MockWorkflowStore,
    options: {
      asks?: boolean;
      names?: string[];
      deadlineMs?: number;
      workflowRun?: WorkflowRun;
      asksCheckout?: WorkflowDeps['asksCheckout'];
      nodes?: DagNode[];
      provider?: string;
    } = {}
  ): Promise<void> => {
    await executeDagWorkflow(
      dagOptions({
        ...(options.provider === undefined ? {} : { workflowProvider: options.provider }),
        deps: { ...createMockDeps(store), asksCheckout: options.asksCheckout },
        conversationId: 'conv-asks',
        cwd: testDir,
        workflow: {
          name: 'leaves-asks',
          nodes: options.nodes ?? [resultNode],
          returns: 'decide',
          ...(options.asks === false
            ? {}
            : { result: { asks: 'asks', names: options.names, deadline_ms: options.deadlineMs } }),
        },
        workflowRun: options.workflowRun ?? makeWorkflowRun('asks-run'),
      })
    );
  };

  beforeEach(async () => {
    testDir = join(tmpdir(), `dag-asks-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    await mkdir(testDir, { recursive: true });
    mockSendQueryDag.mockClear();
  });

  afterEach(async () => {
    mockSendQueryDag.mockImplementation(async function* () {
      yield { type: 'agent_message_chunk', text: 'DAG AI response' };
      yield { type: 'result', sessionId: 'dag-session-id' };
    });
    await removeTempTree(testDir);
  });

  /** The output schema the one provider call was sent. */
  const sentSchema = (): Record<string, unknown> | undefined =>
    (mockSendQueryDag.mock.calls[0]?.[3] as { outputFormat?: { schema: Record<string, unknown> } })
      ?.outputFormat?.schema;

  it('sends the engine-owned ask schema, with its descriptions, only when the workflow declares asks', async () => {
    mockStructuredResult({ summary: 'done', asks: [] });
    await run(createMockStore());
    const declared = sentSchema();
    expect((declared?.properties as Record<string, unknown>).asks).toEqual(itemAsksJsonSchema());
    expect(declared).toMatchObject({
      required: ['summary', 'asks'],
      properties: {
        asks: {
          description: ITEM_ASKS_DESCRIPTION,
          items: { properties: { options: { items: { required: ['id', 'does', 'cost'] } } } },
        },
      },
    });

    // Every field the model writes carries its own guidance: walk each property of the
    // sent schema, through objects and array items, and require a description on it.
    const undescribed: string[] = [];
    const walk = (schema: unknown, path: string): void => {
      if (typeof schema !== 'object' || schema === null) return;
      const { properties, items } = schema as { properties?: unknown; items?: unknown };
      if (typeof properties === 'object' && properties !== null)
        for (const [key, property] of Object.entries(properties)) {
          const description = (property as { description?: unknown }).description;
          if (typeof description !== 'string' || description.trim() === '')
            undescribed.push(`${path}.${key}`);
          walk(property, `${path}.${key}`);
        }
      walk(items, `${path}[]`);
    };
    walk({ properties: { asks: (declared?.properties as Record<string, unknown>).asks } }, '');
    expect(undescribed).toEqual([]);

    mockSendQueryDag.mockClear();
    await run(createMockStore(), { asks: false });
    const undeclared = sentSchema();
    expect((undeclared?.properties as Record<string, unknown>).asks).toBeUndefined();
    expect(JSON.stringify(undeclared)).not.toContain(ITEM_ASKS_DESCRIPTION.slice(0, 40));
  });

  it('refuses an asks: true node that recommends an undeclared option before a later node reads it', async () => {
    const options = [
      { id: 'send-back', does: 'The builder continues.', cost: 'A round.' },
      { id: 'take-as-is', does: 'The change goes on as it is.', cost: 'Nothing more is built.' },
    ];
    const { options: _own, ...declaredAsk } = anAsk;
    const writes = (option: string) =>
      mockSendQueryDag.mockImplementation(async function* (prompt: string) {
        const value =
          prompt === 'judge'
            ? { verdict: 'v', asks: [{ ...declaredAsk, recommendation: { option, why: 'w' } }] }
            : { summary: 'done', asks: [] };
        yield { type: 'agent_message_chunk', text: JSON.stringify(value) };
        yield { type: 'result', sessionId: 'asks-session', structuredOutput: value };
      });
    const runVerdict = async (store: MockWorkflowStore): Promise<void> => {
      await executeDagWorkflow(
        dagOptions({
          deps: createMockDeps(store),
          conversationId: 'conv-asks',
          cwd: testDir,
          workflow: {
            name: 'judges-early',
            nodes: [
              {
                id: 'verdict',
                kind: 'agent',
                source: { kind: 'inline', prompt: 'judge' },
                asks: true,
                output_format: {
                  type: 'object',
                  properties: { verdict: { type: 'string' } },
                  required: ['verdict'],
                },
              },
              { ...resultNode, depends_on: ['verdict'] },
            ],
            returns: 'decide',
            result: { asks: 'asks', options },
          },
          workflowRun: makeWorkflowRun('asks-run'),
        })
      );
    };
    const prompts = () => mockSendQueryDag.mock.calls.map(call => call[0]);
    const step = (store: MockWorkflowStore, type: string) =>
      persistedEvents(store).find(e => e.event_type === type && e.step_name === 'verdict');

    // The provider call for the judging node carries the declared-option schema.
    writes('drop');
    const refused = createMockStore();
    await runVerdict(refused);
    const sent = (mockSendQueryDag.mock.calls[0]?.[3] as { outputFormat?: { schema: unknown } })
      ?.outputFormat?.schema as { properties: Record<string, unknown> };
    expect(sent.properties.asks).toEqual(itemAsksJsonSchema({ options }));
    expect(step(refused, 'node_failed')).toBeDefined();
    expect(step(refused, 'node_completed')).toBeUndefined();
    expect(prompts()).not.toContain('decide');

    mockSendQueryDag.mockClear();
    writes('take-as-is');
    const accepted = createMockStore();
    await runVerdict(accepted);
    expect(step(accepted, 'node_completed')).toBeDefined();
    expect(prompts()).toContain('decide');
  });

  it('completes with the asks in the completing write, and with an empty set when none are left', async () => {
    mockStructuredResult({ summary: 'done', asks: [anAsk] });
    const store = createMockStore();
    await run(store);
    expect(store.completeWorkflowRun.mock.calls[0]?.[3]).toEqual({ asks: [anAsk] });

    mockStructuredResult({ summary: 'done', asks: [] });
    const empty = createMockStore();
    await run(empty);
    expect(empty.completeWorkflowRun.mock.calls[0]?.[3]).toEqual({ asks: [] });
  });

  it('gives every ask of a run one deadline, counted from its completion', async () => {
    mockStructuredResult({ summary: 'done', asks: [anAsk, anAsk] });
    const store = createMockStore();
    const before = Date.now();
    await run(store, { deadlineMs: 60_000 });
    const opened = store.completeWorkflowRun.mock.calls[0]?.[3]?.asks ?? [];
    const [deadlineAt = ''] = opened.map(ask => ask.deadlineAt);
    expect(opened).toEqual([
      { ...anAsk, deadlineAt },
      { ...anAsk, deadlineAt },
    ]);
    expect(Date.parse(deadlineAt)).toBeGreaterThanOrEqual(before + 60_000);
    expect(Date.parse(deadlineAt)).toBeLessThanOrEqual(Date.now() + 60_000);
  });

  it("has the agent correct an ask that offers the reserved 'other', then opens it as corrected", async () => {
    mockStructuredResult({ summary: 'done', asks: [anAsk] });
    mockSendQueryDag.mockImplementationOnce(async function* () {
      yield {
        type: 'result',
        sessionId: 'asks-session',
        structuredOutput: { summary: 'done', asks: [withOther] },
      };
    });
    const store = createMockStore();
    await run(store, { provider: 'codex' });
    expect(mockSendQueryDag).toHaveBeenCalledTimes(2);
    const [correction, , session] = mockSendQueryDag.mock.calls[1]!;
    expect(session).toBe('asks-session');
    expect(correction).toContain("/asks: [0].options[2].id 'other' is reserved");
    const opened = store.completeWorkflowRun.mock.calls[0]?.[3]?.asks;
    expect(opened).toEqual([anAsk]);
    expect(offeredAskOptions(opened![0]!).map(option => option.id)).toEqual([
      'keep',
      'drop',
      'other',
    ]);
  });

  it.each([
    ['after its 3 corrections', 'codex', 4],
    ['at once on a provider Archon does not ask again', 'claude', 1],
  ])(
    "fails the node naming an 'other' that stays, %s, and opens no ask",
    async (_case, provider, calls) => {
      mockStructuredResult({ summary: 'done', asks: [withOther] });
      const store = createMockStore();
      await run(store, { provider });
      expect(mockSendQueryDag).toHaveBeenCalledTimes(calls);
      expect(nodeFailure(store, 'decide')).toContain(
        "/asks: [0].options[2].id 'other' is reserved"
      );
      expect(store.failWorkflowRun).toHaveBeenCalledTimes(1);
      expect(store.completeWorkflowRun).not.toHaveBeenCalled();
    }
  );

  it("fails an asks: true node that offers 'other' before a later node reads it", async () => {
    mockStructuredResult({ summary: 'done', asks: [withOther] });
    const store = createMockStore();
    await run(store, {
      nodes: [
        { ...resultNode, id: 'verdict', source: { kind: 'inline', prompt: 'judge' }, asks: true },
        { ...resultNode, depends_on: ['verdict'] },
      ],
    });
    expect(nodeFailure(store, 'verdict')).toContain("[0].options[2].id 'other' is reserved");
    expect(mockSendQueryDag.mock.calls.map(call => call[0])).toEqual(['judge']);
  });

  it('refuses at completion an ask stored before the node check existed', () => {
    const workflow = { name: 'asks-wf', returns: 'decide', result: { asks: 'asks' } };
    const stored = { asks: [withOther] };
    const outputs = new Map<string, NodeOutput>([
      ['decide', { state: 'completed', output: JSON.stringify(stored), structuredOutput: stored }],
    ]);
    expect(readCompletedAsks(workflow, { parent_run_id: null }, outputs)).toEqual({
      kind: 'invalid',
      error: expect.stringContaining(
        "returns.asks 'asks' on node 'decide': [0].options[2].id 'other' is reserved"
      ),
    });
  });

  it('fails naming the name when two asks the run leaves carry it, and opens neither', async () => {
    const named = { ...anAsk, name: 'route' };
    mockStructuredResult({ summary: 'done', asks: [named, named] });
    const store = createMockStore();
    await run(store, { names: ['route', 'scope'] });
    expect(store.completeWorkflowRun).not.toHaveBeenCalled();
    expect(nodeFailure(store, 'decide')).toContain(
      "/asks: [1].name 'route' is already the name of another ask"
    );
  });

  it('completes with the waits the run leaves, and fails naming the field when two name one event', async () => {
    const checks = {
      event: 'checks',
      about: 'a'.repeat(40),
      subject: null,
      since_commit: null,
      within_minutes: 30,
    };
    const review = { event: 'review', about: 'a'.repeat(40), within_minutes: 30 };
    const waits = [
      checks,
      { ...review, subject: { kind: 'pr' as const, number: 34 }, since_commit: null },
    ];
    const complete = async (left: readonly unknown[], node: DagNode = resultNode) => {
      mockStructuredResult({ summary: 'done', waits: left });
      const store = createMockStore();
      await executeDagWorkflow(
        dagOptions({
          deps: createMockDeps(store),
          conversationId: 'conv-waits',
          cwd: testDir,
          workflow: {
            name: 'waits',
            nodes: [node],
            returns: 'decide',
            result: { waits: 'waits' },
          },
          workflowRun: makeWorkflowRun('waits-run'),
        })
      );
      return store.completeWorkflowRun.mock.calls[0]?.[3];
    };
    expect(await complete(waits)).toEqual({ waits });
    // A review wait that names no subject is not refused.
    const noSubject = { ...review, subject: null, since_commit: null };
    expect(await complete([noSubject])).toEqual({ waits: [noSubject] });
    // A script written before `subject` and `since_commit` existed leaves a wait with neither.
    const script: DagNode = {
      id: 'decide',
      kind: 'exec',
      runtime: 'sh',
      script: `printf '%s' '${JSON.stringify({ summary: 'done', waits: [review] })}'`,
      output_format: asksSchema,
    };
    expect(await complete([], script)).toEqual({ waits: [noSubject] });

    // The schema cannot hold "each event once"; the engine's check does.
    mockStructuredResult({ summary: 'done', waits: [checks, checks] });
    const twice = createMockStore();
    await executeDagWorkflow(
      dagOptions({
        deps: createMockDeps(twice),
        conversationId: 'conv-waits',
        cwd: testDir,
        workflow: {
          name: 'waits',
          nodes: [resultNode],
          returns: 'decide',
          result: { waits: 'waits' },
        },
        workflowRun: makeWorkflowRun('waits-run'),
      })
    );
    expect(twice.completeWorkflowRun).not.toHaveBeenCalled();
    expect(twice.failWorkflowRun.mock.calls[0]?.[1]).toContain(
      "returns.waits 'waits' on node 'decide': [1].event 'checks' is named more than once"
    );
  });

  it('records its checkout only for a wake its pack declares that takes it for a wait it leaves', async () => {
    const waits = [
      {
        event: 'checks',
        about: 'a'.repeat(40),
        subject: null,
        since_commit: null,
        within_minutes: 30,
      },
    ];
    const handoff = { runId: 'waits-run', branch: 'archon/host', commit: 'b'.repeat(40) };
    /** Complete a run of `waits` whose pack declares one wake binding on it. */
    const leaveWaits = async (wake: Record<string, unknown>) => {
      mockStructuredResult({ summary: 'done', waits });
      const store = createMockStore();
      const read: unknown[] = [];
      await executeDagWorkflow(
        dagOptions({
          deps: {
            ...createMockDeps(store),
            asksCheckout: async (_run, left) => {
              read.push(left);
              return { handoff, worktree: '/worktrees/host' };
            },
          },
          conversationId: 'conv-waits',
          cwd: testDir,
          workflow: {
            name: 'waits',
            nodes: [resultNode],
            returns: 'decide',
            result: { waits: 'waits' },
            pack: {
              key: 'factory',
              workflow: 'waits',
              source: 'project',
              bindings: {
                'checks-done': packEventBindingSchema.parse({
                  workflow: 'waits',
                  resource: 'host',
                  overlap: 'queue',
                  event: { kind: 'check.changed' },
                  wake: { workflow: 'waits', wait: 'checks', about: 'check.revision', ...wake },
                }),
              },
            },
          },
          workflowRun: makeWorkflowRun('waits-run'),
        })
      );
      const metadata = store.completeWorkflowRun.mock.calls[0]?.[2] as
        | Record<string, unknown>
        | undefined;
      return { read, recorded: metadata?.asks_checkout };
    };
    // A wake that takes the checkout: it is read now and recorded for the start.
    expect(await leaveWaits({ checkout: 'waiting-run' })).toEqual({
      read: [{ waits: true }],
      recorded: { handoff, worktree: '/worktrees/host' },
    });
    // A wake that carries event fields only: nothing is read, so the worktree is released.
    expect(await leaveWaits({})).toEqual({ read: [], recorded: undefined });
    // A wake that takes the checkout for a wait this run does not leave: released as well.
    expect(await leaveWaits({ wait: 'review', checkout: 'waiting-run' })).toEqual({
      read: [],
      recorded: undefined,
    });
  });

  it('opens no ask when the run fails after its returns node ran', async () => {
    mockStructuredResult({ summary: 'done', asks: [anAsk] });
    const store = createMockStore();
    const later: DagNode = {
      id: 'later',
      kind: 'exec',
      runtime: 'sh',
      script: 'exit 1',
      depends_on: ['decide'],
    };
    // On an item, so the run is one whose asks would be opened if it completed.
    await run(store, {
      nodes: [resultNode, later],
      workflowRun: makeWorkflowRun('asks-run', { item_id: 'item-1' }),
    });
    const completedNodes = store.createWorkflowEvent.mock.calls
      .map(([event]) => event)
      .filter(event => event.event_type === 'node_completed')
      .map(event => event.step_name);
    expect(completedNodes).toEqual(['decide']);
    // Asks are opened only from the completing write, so a run never completed opens none.
    expect(store.completeWorkflowRun).not.toHaveBeenCalled();
    expect(store.failWorkflowRun).toHaveBeenCalledTimes(1);
  });

  it('fails the node naming the field when an ask does not hold together, and opens none', async () => {
    // Valid JSON Schema, but the recommendation names no option: only the ask rules see it.
    mockStructuredResult({
      summary: 'done',
      asks: [{ ...anAsk, recommendation: { option: 'neither', why: 'x' } }],
    });
    const store = createMockStore();
    await run(store);
    expect(store.completeWorkflowRun).not.toHaveBeenCalled();
    expect(store.failWorkflowRun).toHaveBeenCalledTimes(1);
    expect(nodeFailure(store, 'decide')).toContain(
      "/asks: [0].recommendation.option names 'neither'"
    );
  });

  it('fails the run naming the field when the asks value has the wrong type, and opens none', async () => {
    // The node's own output check refuses it. Its node_failed error is what `workflow get`
    // prints as the run's reason (`terminalReason`).
    mockStructuredResult({ summary: 'done', asks: 'keep the flag' });
    const store = createMockStore();
    await run(store);
    expect(store.completeWorkflowRun).not.toHaveBeenCalled();
    expect(store.failWorkflowRun).toHaveBeenCalledTimes(1);
    expect(nodeFailure(store, 'decide')).toContain('/asks');
  });

  it('leaves an earlier open set alone when the returns node was skipped', () => {
    const workflow = { name: 'asks-wf', returns: 'decide', result: { asks: 'asks' } };
    const skipped = new Map([['decide', { state: 'skipped', output: '' } as NodeOutput]]);
    expect(readCompletedAsks(workflow, { parent_run_id: null }, skipped)).toEqual({ kind: 'none' });
  });

  it('records the checkout it leaves for the asks-settled bindings that take it', async () => {
    const recorded = (store: MockWorkflowStore): unknown =>
      (store.completeWorkflowRun.mock.calls[0]?.[2] as Record<string, unknown>).asks_checkout;
    const handoff = { runId: 'asks-run', branch: 'archon/plan', commit: 'b'.repeat(40) };
    const worktree = '/worktrees/plan';

    mockStructuredResult({ summary: 'done', asks: [anAsk] });
    const taken = createMockStore();
    await run(taken, { asksCheckout: async () => ({ handoff, worktree }) });
    expect(recorded(taken)).toEqual({ handoff, worktree });

    // No binding takes it, or the run leaves no asks to settle: nothing is read or recorded.
    const untaken = createMockStore();
    await run(untaken, { asksCheckout: async () => undefined });
    expect(recorded(untaken)).toBeUndefined();
    mockStructuredResult({ summary: 'done', asks: [] });
    const reads: string[] = [];
    const noAsks = createMockStore();
    await run(noAsks, {
      asksCheckout: async ended => {
        reads.push(ended.id);
        return { handoff, worktree };
      },
    });
    expect(reads).toEqual([]);
    expect(recorded(noAsks)).toBeUndefined();
  });

  it('fails the run naming the reason when its asks-settled triggers cannot be read', async () => {
    mockStructuredResult({ summary: 'done', asks: [anAsk] });
    const store = createMockStore();
    await run(store, {
      asksCheckout: async () => {
        throw new Error('Trigger file /home/triggers/build.json is not readable JSON');
      },
    });
    expect(store.completeWorkflowRun).not.toHaveBeenCalled();
    expect(store.failWorkflowRun.mock.calls[0]?.[1]).toContain(
      'Trigger file /home/triggers/build.json is not readable JSON'
    );
  });

  it('opens no asks from a workflow: child, whose asks stay data in its result', async () => {
    mockStructuredResult({ summary: 'done', asks: [anAsk] });
    const store = createMockStore();
    await run(store, { workflowRun: makeWorkflowRun('asks-child', { parent_run_id: 'parent' }) });
    expect(store.completeWorkflowRun.mock.calls[0]?.[3]).toBeUndefined();

    // A parent may pass them on, so they are held to the same rules.
    mockStructuredResult({ summary: 'done', asks: [withOther] });
    const refused = createMockStore();
    await run(refused, { workflowRun: makeWorkflowRun('asks-child', { parent_run_id: 'parent' }) });
    expect(nodeFailure(refused, 'decide')).toContain("[0].options[2].id 'other' is reserved");
  });
});

describe('executeDagWorkflow -- what a run on an item records about it as it completes', () => {
  let testDir: string;

  const anAsk = {
    question: 'Replan or drop?',
    context: 'The plan no longer fits.',
    options: [
      { id: 'replan', does: 'Plan it again.', cost: 'A round.' },
      { id: 'drop', does: 'Drop it.', cost: 'The work is lost.' },
    ],
    recommendation: null,
    artifacts: [],
  };

  const run = async (
    store: MockWorkflowStore,
    value: Record<string, unknown>,
    options: {
      asks?: boolean;
      waits?: boolean;
      observes?: boolean;
      noOutcome?: boolean;
      workflowRun?: WorkflowRun;
      receipts?: readonly SourceReceiptAcceptance[];
    } = {}
  ): Promise<void> => {
    mockSendQueryDag.mockImplementation(async function* () {
      yield { type: 'agent_message_chunk', text: JSON.stringify(value) };
      yield { type: 'result', sessionId: 'stop-session', structuredOutput: value };
    });
    await executeDagWorkflow(
      dagOptions({
        deps: {
          ...createMockDeps(store),
          runEndedStarts: async () => ({
            receipts: options.receipts ?? [],
            linked: [],
            unread: [],
          }),
        },
        conversationId: 'conv-stop',
        cwd: testDir,
        workflow: {
          name: 'deliver',
          nodes: [
            {
              id: 'result',
              kind: 'agent',
              source: { kind: 'inline', prompt: 'decide' },
              output_format: {
                type: 'object',
                properties: {
                  stage: { type: 'string', enum: ['approve', 'replan', 'landed'] },
                  why: { type: 'string' },
                },
                required: ['stage'],
              },
            },
          ],
          returns: 'result',
          result: {
            ...(options.noOutcome === true ? {} : { outcome: 'stage' }),
            ...(options.observes === true || options.noOutcome === true
              ? {}
              : { ends: ['landed'] }),
            summary: 'why',
            ...(options.asks === true ? { asks: 'asks' } : {}),
            ...(options.waits === true ? { waits: 'waits' } : {}),
          },
          ...(options.observes === true ? { observes: true } : {}),
        },
        workflowRun: options.workflowRun ?? makeWorkflowRun('stop-run', { item_id: 'item-1' }),
      })
    );
  };

  /** The metadata the one completion write merged. */
  const completedMetadata = (store: MockWorkflowStore): Record<string, unknown> | undefined => {
    expect(store.completeWorkflowRun).toHaveBeenCalledTimes(1);
    return store.completeWorkflowRun.mock.calls[0]?.[2];
  };

  beforeEach(async () => {
    testDir = join(tmpdir(), `dag-stop-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    await mkdir(testDir, { recursive: true });
    mockSendQueryDag.mockClear();
  });

  afterEach(async () => {
    mockSendQueryDag.mockImplementation(async function* () {
      yield { type: 'agent_message_chunk', text: 'DAG AI response' };
      yield { type: 'result', sessionId: 'dag-session-id' };
    });
    await removeTempTree(testDir);
  });

  /** The item facts the one completion write carried beside the metadata. */
  const completedResult = (store: MockWorkflowStore) =>
    store.completeWorkflowRun.mock.calls[0]?.[3];

  it('records the end, naming the workflow, outcome and summary, for an outcome that ends the item', async () => {
    const store = createMockStore();
    await run(
      store,
      { stage: 'landed', why: 'merged as abc123' },
      {
        receipts: [{ receipt: { id: 'r' } } as unknown as SourceReceiptAcceptance],
      }
    );

    expect(completedMetadata(store)).not.toHaveProperty('item_stopped');
    expect(completedResult(store)?.end).toEqual({
      reason: "Workflow 'deliver' ended the item with outcome 'landed': merged as abc123",
      node: 'result',
    });
  });

  it('records the end for an outcome that ends the item, even when the run also left an ask', async () => {
    const store = createMockStore();
    await run(store, { stage: 'landed', why: 'merged', asks: [anAsk] }, { asks: true });

    expect(completedMetadata(store)).not.toHaveProperty('item_stopped');
    expect(completedResult(store)?.end?.reason).toBe(
      "Workflow 'deliver' ended the item with outcome 'landed': merged"
    );
  });

  it('records the stop for a run on an item that completes with no outcome', async () => {
    const store = createMockStore();
    await run(store, { stage: 'replan' }, { noOutcome: true });

    expect(completedMetadata(store)?.item_stopped).toEqual({ summary: null });
  });

  it('records the stop even when its end starts a stage, which moves the item on once it runs', async () => {
    const store = createMockStore();
    await run(
      store,
      { stage: 'replan', why: 'Started the build.' },
      { receipts: [{ receipt: { id: 'r' } } as unknown as SourceReceiptAcceptance] }
    );

    expect(completedMetadata(store)?.item_stopped).toEqual({ summary: 'Started the build.' });
  });

  it('records the stop with its declared summary when the outcome starts nothing and ends nothing', async () => {
    const store = createMockStore();
    await run(store, { stage: 'replan', why: '  The plan missed the schema change.  ' });

    expect(completedMetadata(store)?.item_stopped).toEqual({
      summary: 'The plan missed the schema change.',
    });
  });

  it.each([
    ['observes its item', { stage: 'replan', why: 'x' }, { observes: true }],
    ['left an ask', { stage: 'replan', why: 'x', asks: [anAsk] }, { asks: true }],
    [
      'left a wait',
      {
        stage: 'replan',
        why: 'x',
        waits: [
          {
            event: 'checks',
            about: 'a'.repeat(40),
            subject: null,
            since_commit: null,
            within_minutes: 60,
          },
        ],
      },
      { waits: true },
    ],
    ['is on no item', { stage: 'landed', why: 'x' }, { workflowRun: makeWorkflowRun('stop-run') }],
  ] as const)('records neither a stop nor an end for a run that %s', async (_, value, options) => {
    const store = createMockStore();
    await run(store, value, options);

    expect(completedMetadata(store)).not.toHaveProperty('item_stopped');
    expect(completedResult(store)?.end).toBeUndefined();
  });
});
