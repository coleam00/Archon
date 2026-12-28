import { createEscalationStore } from '../../../pause-test-utils';
import { expect, it, type Mock } from 'bun:test';
import {
  createMockDeps,
  createMockStore,
  dagOptions,
  makeWorkflowRun,
  mockSendQueryDag,
  persistedEvents,
} from '../../../test-utils';
import { executeDagWorkflow } from '../../../../dag-executor';
import { makeTestResolvedNode } from '../../../../test-utils';
import type { IWorkflowStore } from '../../../../store';
import { waitCompletionEvents } from '../../../../store';
import { foldDagResumeSnapshot } from '../../../../dag-resume-snapshot';
import type { WorkflowEventRow } from '../../../../schemas/workflow-event';
import type { setupAddressableTests } from './sessions-owner-branches';

export function registerOwnerResumeTests(fixture: ReturnType<typeof setupAddressableTests>) {
  it('restores same-body ancestry across terminal duration waits in both iterations', async () => {
    fixture.mockSameBodySessions();
    const nodes = fixture.sameBodyWorkflow();
    const group = nodes[0];
    if (group?.kind !== 'loop_group') throw new Error('missing group');
    const pause = makeTestResolvedNode({
      id: 'pause',
      depends_on: ['b'],
      wait: { duration_ms: 3600000 },
    });
    nodes[0] = {
      ...group,
      loop_group: { ...group.loop_group, nodes: [...group.loop_group.nodes, pause] },
    };
    let store = createEscalationStore('addressable-run');
    const history: WorkflowEventRow[] = [];
    await fixture.runAddressableWorkflow(nodes, store);
    for (const iteration of [1, 2]) {
      expect(store.getState().status).toBe('paused');
      expect(store.failWorkflowRun).not.toHaveBeenCalled();
      const metadata = JSON.parse(JSON.stringify(store.getState().metadata));
      expect(metadata.wait).toMatchObject({
        iteration,
        bodySessionCursors: {},
        bodySessionCursorAncestry: { [JSON.stringify(['group', []])]: {} },
      });
      expect(fixture.sameBodyConsumerCalls()).toEqual(
        iteration === 1
          ? [['A1', true]]
          : [
              ['A1', true],
              ['A2', true],
            ]
      );
      metadata.wait.resumeAt = '2020-01-01T00:00:00.000Z';
      const completedWaits = store.clearWorkflowWaitContext.mock.calls.map(
        ([id, , completion]) => waitCompletionEvents(id, completion).node
      );
      history.push(
        ...[...completedWaits, ...persistedEvents(store)].map((event, index) => ({
          ...event,
          step_name: event.step_name ?? null,
          data: event.data ?? {},
          id: String(history.length + index),
          step_index: null,
          created_at: new Date().toISOString(),
        }))
      );
      store = createEscalationStore('addressable-run');
      store.listEventsForRuns.mockImplementation(
        async (_ids, types) =>
          new Map([
            [
              'addressable-run',
              history.filter(row => !types || types.some(type => type === row.event_type)),
            ],
          ])
      );
      const snapshot = await foldDagResumeSnapshot(history, 'addressable-run');
      expect(snapshot.completedNodeOutputs.has('group.pause')).toBe(false);
      store.getDagResumeSnapshot.mockResolvedValue(snapshot);
      await executeDagWorkflow(
        dagOptions({
          deps: createMockDeps(store),
          cwd: fixture.testDir,
          workflow: { name: 'addressable', nodes },
          workflowRun: makeWorkflowRun('addressable-run', { metadata }),
          priorCompletedNodes: new Map([
            ['group.a', { output: `A${iteration}`, sessionId: `A${iteration}` }],
            ['group.b', { output: `B${iteration}`, sessionId: `B${iteration}` }],
          ]),
        })
      );
    }
    expect(store.failWorkflowRun).not.toHaveBeenCalled();
    expect(store.completeWorkflowRun).toHaveBeenCalled();
    expect(fixture.sameBodyConsumerCalls()).toEqual([
      ['A1', true],
      ['A2', true],
    ]);
  });

  it('refuses missing, malformed, or foreign owner pause state before dispatch', async () => {
    for (const bodySessionCursors of [
      undefined,
      { owner: { sessionId: 'O' } },
      { stranger: { sessionId: 'O', provider: 'claude' } },
    ]) {
      const store = createMockStore();
      await executeDagWorkflow(
        dagOptions({
          deps: createMockDeps(store),
          cwd: fixture.testDir,
          workflow: { name: 'addressable', nodes: fixture.ownerWorkflow() },
          workflowRun: makeWorkflowRun('addressable-run', {
            metadata: {
              wait: {
                owner: 'loop_group',
                nodeId: 'corrections',
                bodyWaitId: 'pause',
                iteration: 1,
                sessionId: null,
                sessionProvider: null,
                kind: 'attention',
                pauseId: 'corrections-pause-1',
                waitingSince: '2026-08-24T10:00:00.000Z',
                message: 'Review',
                answer: { text: 'continue' },
                bodySessionCursors,
              },
            },
          }),
          priorCompletedNodes: new Map([['source', { output: 'source' }]]),
        })
      );
      expect(store.failWorkflowRun).toHaveBeenCalled();
    }
    expect(mockSendQueryDag).not.toHaveBeenCalled();
  });

  it('keeps separate parallel owner branches and preserves a cursor across a skipped turn', async () => {
    const nodes = fixture.ownerWorkflow();
    const group = nodes[1];
    if (group?.kind !== 'loop_group') throw new Error('missing group');
    const body = [
      makeTestResolvedNode({
        id: 'a',
        prompt: 'a',
        context: { resume: 'source' },
        when: '$LOOP_PREV.review.output.skip != true',
      }),
      makeTestResolvedNode({ id: 'b', prompt: 'b', context: { resume: 'source' } }),
      makeTestResolvedNode({
        id: 'review',
        prompt: 'review',
        context: 'fresh',
        depends_on: ['a', 'b'],
        trigger_rule: 'all_done',
        output_format: {
          type: 'object',
          properties: { done: { type: 'boolean' }, skip: { type: 'boolean' } },
          required: ['done', 'skip'],
        },
      }),
    ];
    nodes[1] = {
      ...group,
      loop_group: {
        ...group.loop_group,
        until_bash: 'test $review.output.done = true',
        nodes: body,
      },
    };
    let reviews = 0;
    const turns: Record<string, number> = { a: 0, b: 0 };
    mockSendQueryDag.mockImplementation(async function* (prompt, _cwd, session) {
      if (prompt === 'review') reviews++;
      if (prompt === 'a' || prompt === 'b') turns[prompt]++;
      const output = { done: reviews === 3, skip: reviews === 1 };
      yield {
        type: 'agent_message_chunk',
        text: prompt === 'review' ? JSON.stringify(output) : prompt,
      };
      yield {
        type: 'result',
        sessionId:
          prompt === 'source'
            ? 'S'
            : prompt === 'a' || prompt === 'b'
              ? `${prompt.toUpperCase()}${turns[prompt]}`
              : `R${reviews}`,
        ...(prompt === 'review' ? { structuredOutput: output } : {}),
        ...(session ? { resumed: true } : {}),
      };
    });
    const store = await fixture.runAddressableWorkflow(nodes);
    expect(store.failWorkflowRun).not.toHaveBeenCalled();
    expect(mockSendQueryDag.mock.calls.filter(c => c[0] === 'a').map(c => c[2])).toEqual([
      'S',
      'A1',
    ]);
    expect(mockSendQueryDag.mock.calls.filter(c => c[0] === 'b').map(c => c[2])).toEqual([
      'S',
      'B1',
      'B2',
    ]);
  });

  it('scopes nested sources and owner cursors to each enclosing invocation', async () => {
    let round = 0;
    let reviews = 0;
    let ownerTurns = 0;
    mockSendQueryDag.mockImplementation(async function* (prompt, _cwd, session, options) {
      if (prompt === 'local') round++;
      if (prompt === 'review') reviews++;
      if (prompt === 'owner') ownerTurns++;
      const output = prompt === 'local' ? { round } : { done: reviews % 2 === 0 };
      yield {
        type: 'agent_message_chunk',
        text: options?.outputFormat ? JSON.stringify(output) : prompt,
      };
      yield {
        type: 'result',
        sessionId:
          prompt === 'local' ? `L${round}` : prompt === 'owner' ? `O${ownerTurns}` : `R${reviews}`,
        ...(options?.outputFormat ? { structuredOutput: output } : {}),
        ...(session ? { resumed: true } : {}),
      };
    });
    const outer = makeTestResolvedNode({
      id: 'outer',
      loop_group: {
        max_iterations: 2,
        fresh_context: true,
        until_bash: 'test $local.output.round = 2',
        nodes: [
          {
            id: 'local',
            prompt: 'local',
            output_format: {
              type: 'object',
              properties: { round: { type: 'integer' } },
              required: ['round'],
            },
          },
          {
            id: 'inner',
            depends_on: ['local'],
            loop_group: {
              max_iterations: 2,
              until_bash: 'test $review.output.done = true',
              nodes: [
                { id: 'owner', prompt: 'owner', context: { resume: 'local' } },
                {
                  id: 'review',
                  prompt: 'review',
                  context: 'fresh',
                  depends_on: ['owner'],
                  output_format: {
                    type: 'object',
                    properties: { done: { type: 'boolean' } },
                    required: ['done'],
                  },
                },
              ],
            },
          },
        ],
      },
    });
    if (outer.kind !== 'loop_group') throw new Error('missing outer group');
    const store = await fixture.runAddressableWorkflow([outer]);
    expect(store.failWorkflowRun).not.toHaveBeenCalled();
    expect(store.completeWorkflowRun).toHaveBeenCalled();
    expect(
      mockSendQueryDag.mock.calls.filter(c => c[0] === 'owner').map(c => [c[2], c[3]?.forkSession])
    ).toEqual([
      ['L1', true],
      ['O1', true],
      ['L2', true],
      ['O3', true],
    ]);
    expect(
      (
        store.upsertWorkflowRunNodeSession as Mock<IWorkflowStore['upsertWorkflowRunNodeSession']>
      ).mock.calls.map(c => c[0].node_id)
    ).toEqual([
      'outer.local',
      // A resumer's session is forkable too, so each owner turn is checkpointed (#6470).
      'outer.inner.owner',
      'outer.inner.owner',
      'outer.local',
      'outer.inner.owner',
      'outer.inner.owner',
    ]);
  });

  it("re-forks a Pi owner's last completed turn for every structured-output pass", async () => {
    const nodes = fixture.ownerWorkflow('pi');
    const group = nodes[1];
    if (group?.kind !== 'loop_group') throw new Error('missing group');
    const owner = group.loop_group.nodes[0];
    if (owner?.kind !== 'agent') throw new Error('missing owner');
    owner.output_format = {
      type: 'object',
      properties: { done: { type: 'boolean' } },
      required: ['done'],
    };
    let ownerPass = 0;
    let reviews = 0;
    mockSendQueryDag.mockImplementation(async function* (prompt, _cwd, session, options) {
      const isOwner = prompt.startsWith('owner');
      if (isOwner) ownerPass++;
      if (prompt === 'review') reviews++;
      const valid = !isOwner || ownerPass % 2 === 0 || ownerPass === 5;
      const output = valid ? { done: reviews === 3 } : { wrong: true };
      yield {
        type: 'agent_message_chunk',
        text: options?.outputFormat ? JSON.stringify(output) : prompt,
      };
      yield {
        type: 'result',
        sessionId: prompt === 'source' ? 'S' : isOwner ? `O${ownerPass}` : `R${reviews}`,
        ...(options?.outputFormat ? { structuredOutput: output } : {}),
        ...(session ? { resumed: true } : {}),
      };
    });
    const store = await fixture.runAddressableWorkflow(nodes);
    expect(store.failWorkflowRun).not.toHaveBeenCalled();
    expect(
      mockSendQueryDag.mock.calls
        .filter(c => c[0].startsWith('owner'))
        .map(c => [c[2], c[3]?.forkSession])
    ).toEqual([
      ['S', true],
      ['S', true],
      // The rejected pass O3 is never continued: the reask forks O2 again (#6470).
      ['O2', true],
      ['O2', true],
      ['O4', true],
    ]);
  });

  for (const failure of ['cold', 'missing', 'reuse']) {
    it(`fails an owner turn on ${failure} rather than replaying the source`, async () => {
      let owners = 0;
      function ownerSessionId(): string | undefined {
        if (owners === 2 && failure === 'missing') return undefined;
        // A provider that hands back the session it was asked to fork did not fork it.
        return owners === 2 && failure !== 'reuse' ? 'O2' : 'O1';
      }
      mockSendQueryDag.mockImplementation(async function* (prompt, _cwd, session, options) {
        if (prompt === 'owner') owners++;
        yield {
          type: 'agent_message_chunk',
          text: prompt === 'review' ? '{"done":false}' : prompt,
        };
        yield {
          type: 'result',
          sessionId: prompt === 'source' ? 'S' : prompt === 'owner' ? ownerSessionId() : 'R',
          ...(options?.outputFormat ? { structuredOutput: { done: false } } : {}),
          ...(session ? { resumed: !(owners === 2 && failure === 'cold') } : {}),
        };
      });
      const store = await fixture.runAddressableWorkflow(fixture.ownerWorkflow());
      expect(store.failWorkflowRun).toHaveBeenCalled();
      expect(mockSendQueryDag.mock.calls.filter(c => c[0] === 'owner').map(c => c[2])).toEqual([
        'S',
        'O1',
      ]);
    });
  }
}
