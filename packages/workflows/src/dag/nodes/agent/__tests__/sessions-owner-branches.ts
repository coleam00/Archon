import { createEscalationStore } from '../../../pause-test-utils';
import { afterEach, beforeEach, expect, it, mock } from 'bun:test';
import { mkdir } from 'fs/promises';
import { removeTempTree } from '@archon/paths/test-utils';
import { join } from 'path';
import { tmpdir } from 'os';
import type { ProviderRegistry } from '@archon/provider-contract';
import {
  createMockDeps,
  createMockStore,
  dagOptions,
  makeWorkflowRun,
  mockClaudeCapabilities,
  mockGetAgentProviderDag,
  mockProviderRegistry,
  mockSendQueryDag,
  persistedEvents,
  type MockWorkflowStore,
} from '../../../test-utils';
import { executeDagWorkflow } from '../../../../dag-executor';
import type { DagNode, WorkflowRunNodeSession } from '../../../../schemas';
import { makeTestResolvedNode } from '../../../../test-utils';
import type { PersistedNodeOutput } from '../../../../store';

export function setupAddressableTests() {
  let testDir: string;

  beforeEach(async () => {
    testDir = join(
      tmpdir(),
      `dag-addressable-${Date.now()}-${Math.random().toString(36).slice(2)}`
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
    await removeTempTree(testDir);
    mockSendQueryDag.mockImplementation(async function* () {
      yield { type: 'agent_message_chunk', text: 'DAG AI response' };
      yield { type: 'result', sessionId: 'dag-session-id' };
    });
  });

  async function runAddressableWorkflow(
    nodes: DagNode[],
    store = createMockStore(),
    priorCompletedNodes?: Map<string, PersistedNodeOutput>,
    priorNodeSessions?: readonly WorkflowRunNodeSession[],
    providers: ProviderRegistry = mockProviderRegistry
  ): Promise<MockWorkflowStore> {
    await executeDagWorkflow(
      dagOptions({
        deps: createMockDeps(store, providers),
        conversationId: 'conv-addressable',
        cwd: testDir,
        workflow: { name: 'addressable', nodes },
        workflowRun: makeWorkflowRun('addressable-run'),
        priorCompletedNodes,
        priorNodeSessions,
      })
    );
    return store;
  }

  function ownerWorkflow(provider = 'claude', fresh_context = false): DagNode[] {
    return [
      { id: 'source', kind: 'agent', provider, source: { kind: 'inline', prompt: 'source' } },
      {
        id: 'corrections',
        kind: 'loop_group',
        provider,
        depends_on: ['source'],
        loop_group: {
          max_iterations: 3,
          fresh_context,
          until_bash: 'test $review.output.done = true',
          nodes: [
            {
              id: 'owner',
              kind: 'agent',
              source: { kind: 'inline', prompt: 'owner' },
              context: { resume: 'source' },
            },
            {
              id: 'review',
              kind: 'agent',
              source: { kind: 'inline', prompt: 'review' },
              context: 'fresh',
              depends_on: ['owner'],
              output_format: {
                type: 'object',
                properties: { done: { type: 'boolean' } },
                required: ['done'],
                additionalProperties: false,
              },
            },
          ],
        },
      },
    ];
  }

  /** `b` resumes same-body `a`. */
  function sameBodyWorkflow(): DagNode[] {
    return [
      {
        id: 'group',
        kind: 'loop_group',
        provider: 'claude',
        loop_group: {
          max_iterations: 2,
          fresh_context: true,
          until_bash: 'test $b.output = B2',
          nodes: [
            { id: 'a', kind: 'agent', source: { kind: 'inline', prompt: 'a' } },
            {
              id: 'b',
              kind: 'agent',
              source: { kind: 'inline', prompt: 'b' },
              depends_on: ['a'],
              context: { resume: 'a' },
            },
          ],
        },
      },
    ];
  }

  /** Each `a` run yields session A<n>, each `b` run B<n>; one review pauses. */
  function mockSameBodySessions(pauseReview = 1): void {
    let aRuns = 0;
    let bRuns = 0;
    let reviews = 0;
    mockSendQueryDag.mockImplementation(async function* (prompt, _cwd, session, options) {
      if (prompt === 'review') {
        const done = ++reviews !== pauseReview;
        yield { type: 'agent_message_chunk', text: JSON.stringify({ done }) };
        yield {
          type: 'result',
          sessionId: `R${reviews}`,
          ...(options?.outputFormat ? { structuredOutput: { done } } : {}),
        };
        return;
      }
      const sessionId = prompt === 'a' ? `A${++aRuns}` : `B${++bRuns}`;
      yield { type: 'agent_message_chunk', text: sessionId };
      yield { type: 'result', sessionId, ...(session ? { resumed: true } : {}) };
    });
  }

  function sameBodyConsumerCalls(): unknown[][] {
    return mockSendQueryDag.mock.calls
      .filter(c => c[0] === 'b')
      .map(c => [c[2], c[3]?.forkSession]);
  }
  return {
    get testDir() {
      return testDir;
    },
    runAddressableWorkflow,
    ownerWorkflow,
    sameBodyWorkflow,
    mockSameBodySessions,
    sameBodyConsumerCalls,
  };
}

export function registerOwnerBranchTests(fixture: ReturnType<typeof setupAddressableTests>) {
  for (const provider of ['claude', 'codex', 'pi']) {
    for (const fresh of [false, true]) {
      it(`keeps the ${provider} owner branch across fresh reviews (fresh_context=${String(fresh)})`, async () => {
        let reviews = 0;
        let owners = 0;
        mockSendQueryDag.mockImplementation(async function* (prompt, _cwd, session, options) {
          const done = prompt === 'review' && ++reviews === 3;
          if (prompt === 'owner') owners++;
          yield {
            type: 'agent_message_chunk',
            text: prompt === 'review' ? JSON.stringify({ done }) : prompt,
          };
          yield {
            type: 'result',
            sessionId:
              prompt === 'source' ? 'S' : prompt === 'owner' ? `O${owners}` : `R${reviews}`,
            ...(options?.outputFormat ? { structuredOutput: { done } } : {}),
            ...(session ? { resumed: true } : {}),
          };
        });
        const store = await fixture.runAddressableWorkflow(fixture.ownerWorkflow(provider, fresh));
        expect(store.failWorkflowRun).not.toHaveBeenCalled();
        expect(store.completeWorkflowRun).toHaveBeenCalled();
        expect(mockSendQueryDag.mock.calls.map(c => c[2])).toEqual([
          undefined,
          'S',
          undefined,
          'O1',
          undefined,
          'O2',
          undefined,
        ]);
        // Each owner turn forks the owner's last completed turn, so a failed attempt
        // never enters the branch the next turn or a later node continues (#6470).
        expect(
          mockSendQueryDag.mock.calls.filter(c => c[0] === 'owner').map(c => c[3]?.forkSession)
        ).toEqual([true, true, true]);
        const completed = (store.createWorkflowEvent as ReturnType<typeof mock>).mock.calls
          .map(c => c[0])
          .filter(e => e.event_type === 'node_completed' && e.step_name === 'corrections.owner');
        expect(completed.map(e => e.data.session_id)).toEqual(['O1', 'O2', 'O3']);
        expect(completed.map(e => e.data.session_forked)).toEqual([true, true, true]);
        expect(store.upsertWorkflowRunNodeSession).toHaveBeenCalledWith({
          workflow_run_id: 'addressable-run',
          node_id: 'source',
          provider,
          provider_session_id: 'S',
        });
      });
    }
  }

  for (const boundary of ['time', 'event', 'attention'] as const) {
    it(`snapshots and restores the owner at a terminal ${boundary}, including repeated suspension`, async () => {
      const nodes = fixture.ownerWorkflow('claude', true);
      const group = nodes[1];
      if (group?.kind !== 'loop_group') throw new Error('missing group');
      const pause = makeTestResolvedNode({
        id: 'pause',
        depends_on: ['review'],
        wait:
          boundary === 'time'
            ? { duration_ms: 3600000 }
            : boundary === 'event'
              ? { event: 'checks.complete', deadline_ms: 3600000 }
              : { attention: 'Fix checks' },
      });
      nodes[1] = {
        ...group,
        loop_group: {
          ...group.loop_group,
          until_bash: 'exit 1',
          nodes: [...group.loop_group.nodes, pause],
        },
      };
      let owners = 0;
      mockSendQueryDag.mockImplementation(async function* (prompt, _cwd, session, options) {
        if (prompt === 'owner') owners++;
        yield {
          type: 'agent_message_chunk',
          text: prompt === 'review' ? '{"done":false}' : prompt,
        };
        yield {
          type: 'result',
          sessionId: prompt === 'source' ? 'S' : prompt === 'owner' ? `O${owners}` : 'R',
          ...(options?.outputFormat ? { structuredOutput: { done: false } } : {}),
          ...(session ? { resumed: true } : {}),
        };
      });
      const firstStore = createEscalationStore('addressable-run');
      await fixture.runAddressableWorkflow(nodes, firstStore);
      const metadata = JSON.parse(JSON.stringify(firstStore.getState().metadata));
      const paused = metadata.wait;
      expect(paused.bodySessionCursors).toEqual({
        owner: {
          sessionId: 'O1',
          provider: 'claude',
          lineage: [{ key: 'source', sessionId: 'S', provider: 'claude' }],
        },
      });
      if (boundary === 'time') paused.resumeAt = '2020-01-01T00:00:00.000Z';
      if (boundary === 'event') paused.signaledAt = new Date().toISOString();
      const resume = async (state: Record<string, unknown>) => {
        const store = createEscalationStore('addressable-run');
        await executeDagWorkflow(
          dagOptions({
            deps: createMockDeps(store),
            cwd: fixture.testDir,
            workflow: { name: 'addressable', nodes },
            workflowRun: makeWorkflowRun('addressable-run', { metadata: state }),
            priorCompletedNodes: new Map([['source', { output: 'source', sessionId: 'S' }]]),
          })
        );
        expect(store.failWorkflowRun).not.toHaveBeenCalled();
        return store;
      };
      if (boundary === 'time' || boundary === 'event') {
        const pending = {
          ...metadata,
          wait: { ...paused, signaledAt: undefined, resumeAt: '2099-01-01T00:00:00.000Z' },
        };
        const stillWaiting = await resume(JSON.parse(JSON.stringify(pending)));
        expect(stillWaiting.getState().metadata.wait).toMatchObject({
          bodySessionCursors: paused.bodySessionCursors,
          iteration: 1,
        });
        expect(mockSendQueryDag.mock.calls.filter(c => c[0] === 'owner')).toHaveLength(1);
      }
      const secondStore = await resume(JSON.parse(JSON.stringify(metadata)));
      expect(
        mockSendQueryDag.mock.calls
          .filter(c => c[0] === 'owner')
          .map(c => [c[2], c[3]?.forkSession])
      ).toEqual([
        ['S', true],
        ['O1', true],
      ]);
      const second = secondStore.getState().metadata.wait;
      expect(second).toMatchObject({
        iteration: 2,
        bodySessionCursors: { owner: { sessionId: 'O2', provider: 'claude' } },
      });
    });
  }

  it("forks each iteration's same-body consumer from that iteration's source", async () => {
    fixture.mockSameBodySessions();
    const store = await fixture.runAddressableWorkflow(fixture.sameBodyWorkflow());
    expect(store.failWorkflowRun).not.toHaveBeenCalled();
    expect(fixture.sameBodyConsumerCalls()).toEqual([
      ['A1', true],
      ['A2', true],
    ]);
  });

  for (const missingSource of ['skipped', 'completed without a session'] as const) {
    it(`rejects a stale same-body session when iteration 2's source is ${missingSource}`, async () => {
      const nodes = fixture.sameBodyWorkflow();
      const group = nodes[0];
      if (group?.kind !== 'loop_group') throw new Error('missing group');
      const [source, consumer] = group.loop_group.nodes;
      if (!source || consumer?.kind !== 'agent') throw new Error('missing body agents');
      if (missingSource === 'skipped') source.when = '$LOOP_PREV.b.output.skip != true';
      consumer.trigger_rule = 'all_done';
      consumer.output_format = {
        type: 'object',
        properties: { skip: { type: 'boolean' } },
        required: ['skip'],
      };
      group.loop_group.until_bash = 'test $b.output.skip = false';

      let aRuns = 0;
      let bRuns = 0;
      mockSendQueryDag.mockImplementation(async function* (prompt, _cwd, session) {
        const sessionId = prompt === 'a' ? `A${++aRuns}` : `B${++bRuns}`;
        yield { type: 'agent_message_chunk', text: sessionId };
        yield {
          type: 'result',
          ...(prompt === 'a' && aRuns === 2 ? {} : { sessionId }),
          ...(prompt === 'b' ? { structuredOutput: { skip: true } } : {}),
          ...(session ? { resumed: true } : {}),
        };
      });

      const store = await fixture.runAddressableWorkflow(nodes);
      expect(aRuns).toBe(missingSource === 'skipped' ? 1 : 2);
      expect(fixture.sameBodyConsumerCalls()).toEqual([['A1', true]]);
      expect(store.failWorkflowRun).toHaveBeenCalledTimes(1);
      const events = persistedEvents(store);
      expect(events).toContainEqual(
        expect.objectContaining({
          event_type: missingSource === 'skipped' ? 'node_skipped' : 'node_completed',
          step_name: 'group.a',
          data: expect.objectContaining({ iteration: 2 }),
        })
      );
      expect(events).toContainEqual(
        expect.objectContaining({
          event_type: 'node_failed',
          step_name: 'group.b',
          data: expect.objectContaining({
            invocation: expect.objectContaining({ loopPath: [{ groupId: 'group', iteration: 2 }] }),
            session_source_node_id: 'a',
            error:
              "Node 'b' cannot resume 'a': the completed source has no available provider session.",
          }),
        })
      );
      expect(events).toContainEqual(
        expect.objectContaining({ event_type: 'node_failed', step_name: 'group' })
      );
    });
  }
}
