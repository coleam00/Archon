import { expect, it } from 'bun:test';
import {
  createMockStore,
  mockSendQueryDag,
  persistedEvents,
  type MockWorkflowStore,
} from '../../../test-utils';
import { dagNodeSchema, type DagNode, type WorkflowRunNodeSession } from '../../../../schemas';
import { foldDagResumeSnapshot } from '../../../../dag-resume-snapshot';
import { exportedSessionKey } from '../../../resume-lineage';
import type { setupAddressableTests } from './sessions-owner-branches';
import { createEscalationStore } from '../../../pause-test-utils';
import { createMockDeps, dagOptions, makeWorkflowRun } from '../../../test-utils';
import { executeDagWorkflow } from '../../../../dag-executor';

/** A node as authored YAML parses it; these fixtures never use `include:`. */
function parsed(raw: unknown): DagNode {
  const node = dagNodeSchema.parse(raw);
  if (node.kind === 'include') throw new Error('fixture nodes never include');
  return node;
}

/**
 * A prompt's first call ends in `<prompt>-session`, its n-th in `<prompt>-session-<n>`; a
 * resumed call reports it resumed. `fail` names prompts whose first call throws.
 */
function mockSessionPerPrompt(fail: readonly string[] = []): void {
  const calls = new Map<string, number>();
  mockSendQueryDag.mockImplementation(async function* (prompt, _cwd, resumeSessionId) {
    const n = (calls.get(prompt) ?? 0) + 1;
    calls.set(prompt, n);
    if (n === 1 && fail.includes(prompt)) throw new Error(`${prompt} failed`);
    yield { type: 'agent_message_chunk', text: prompt };
    yield {
      type: 'result',
      sessionId: n === 1 ? `${prompt}-session` : `${prompt}-session-${String(n)}`,
      ...(resumeSessionId !== undefined ? { resumed: true } : {}),
    };
  });
}

/** The session each prompt's calls resumed, with whether they forked it. */
function resumedBy(prompt: string): unknown[][] {
  return mockSendQueryDag.mock.calls
    .filter(call => call[0] === prompt)
    .map(call => [call[2], call[3]?.forkSession]);
}

function prompt(id: string, depends_on: string[] = [], resume?: string): DagNode {
  return parsed({
    id,
    prompt: id,
    ...(depends_on.length > 0 ? { depends_on } : {}),
    ...(resume !== undefined ? { context: { resume } } : {}),
  });
}

function sessionRow(node_id: string, provider_session_id: string): WorkflowRunNodeSession {
  return {
    workflow_run_id: 'addressable-run',
    node_id,
    provider: 'claude',
    provider_session_id,
    created_at: '2026-12-06T00:00:00Z',
    updated_at: '2026-12-06T00:00:00Z',
  };
}

const implementFixReport = [
  prompt('implement'),
  prompt('fix', ['implement'], 'implement'),
  prompt('report', ['fix'], 'implement'),
];

/** `implement`, `fix`, then a group whose owner resumes `implement`, then `report`. */
function chainThroughGroup(maxIterations: number): DagNode[] {
  return [
    prompt('implement'),
    prompt('fix', ['implement'], 'implement'),
    parsed({
      id: 'corrections',
      depends_on: ['fix'],
      loop_group: {
        max_iterations: maxIterations,
        until_bash: 'exit 1',
        on_exhausted: maxIterations === 2 ? 'complete' : 'fail',
        nodes: [{ id: 'owner', prompt: 'owner', context: { resume: 'implement' } }],
      },
    }),
    parsed({
      id: 'report',
      prompt: 'report',
      context: { resume: 'implement' },
      depends_on: ['corrections'],
      trigger_rule: 'all_done',
    }),
  ];
}

export function registerLineageTests(fixture: ReturnType<typeof setupAddressableTests>) {
  it('continues the middle resumer of a named-resume chain (#6470)', async () => {
    mockSessionPerPrompt();
    const store = await fixture.runAddressableWorkflow(implementFixReport);

    expect(store.failWorkflowRun).not.toHaveBeenCalled();
    expect(resumedBy('fix')).toEqual([['implement-session', true]]);
    expect(resumedBy('report')).toEqual([['fix-session', true]]);
    const reportStarted = persistedEvents(store).find(
      event => event.event_type === 'node_started' && event.step_name === 'report'
    );
    expect(reportStarted?.data).toMatchObject({
      session_source_node_id: 'implement',
      session_forked_node_id: 'fix',
    });
    const fixStarted = persistedEvents(store).find(
      event => event.event_type === 'node_started' && event.step_name === 'fix'
    );
    expect(fixStarted?.data).not.toHaveProperty('session_forked_node_id');
    // The middle resumer's session is durable, so run resume can continue it.
    expect(store.upsertWorkflowRunNodeSession).toHaveBeenCalledWith(
      expect.objectContaining({ node_id: 'fix', provider_session_id: 'fix-session' })
    );
  });

  it('keeps a parallel resumer on a longer path off its completed sibling', async () => {
    mockSessionPerPrompt();
    await fixture.runAddressableWorkflow([
      prompt('s'),
      prompt('a', ['s'], 's'),
      prompt('x', ['s']),
      prompt('b', ['x'], 's'),
    ]);

    expect(resumedBy('a')).toEqual([['s-session', true]]);
    expect(resumedBy('b')).toEqual([['s-session', true]]);
  });

  it('forks the last shared point of parallel resumers and names the dropped branches', async () => {
    mockSessionPerPrompt();
    const store = await fixture.runAddressableWorkflow([
      prompt('s'),
      prompt('a', ['s'], 's'),
      prompt('b', ['s'], 's'),
      prompt('join', ['a', 'b'], 's'),
      prompt('after', ['join'], 's'),
    ]);

    expect(store.failWorkflowRun).not.toHaveBeenCalled();
    // Parallel resumers each fork the source; neither is handed the other's session.
    expect(resumedBy('a')).toEqual([['s-session', true]]);
    expect(resumedBy('b')).toEqual([['s-session', true]]);
    expect(resumedBy('join')).toEqual([['s-session', true]]);
    expect(resumedBy('after')).toEqual([['join-session', true]]);
    const joinStarted = persistedEvents(store).find(
      event => event.event_type === 'node_started' && event.step_name === 'join'
    );
    expect(joinStarted?.data).toMatchObject({ session_dropped_branches: ['a', 'b'] });
    expect(joinStarted?.data).not.toHaveProperty('session_forked_node_id');
  });

  it("retries from the first attempt's fork point and never continues a failed attempt", async () => {
    let reportAttempts = 0;
    mockSendQueryDag.mockImplementation(async function* (p, _cwd, resumeSessionId) {
      if (p === 'report' && ++reportAttempts === 1) {
        yield {
          type: 'result',
          sessionId: 'failed-report-session',
          isError: true,
          errors: ['upstream overloaded'],
          failure: { class: 'transient', evidence: 'upstream overloaded' },
        };
        return;
      }
      yield { type: 'agent_message_chunk', text: String(p) };
      yield {
        type: 'result',
        sessionId: `${String(p)}-session`,
        ...(resumeSessionId !== undefined ? { resumed: true } : {}),
      };
    });
    const store = await fixture.runAddressableWorkflow([
      ...implementFixReport.slice(0, 2),
      {
        id: 'report',
        kind: 'agent',
        source: { kind: 'inline', prompt: 'report' },
        context: { resume: 'implement' },
        depends_on: ['fix'],
        // A literal node: the schema's delay floor would slow the test, not change it.
        retry: { max_attempts: 1, delay_ms: 1 },
      },
      prompt('final', ['report'], 'implement'),
    ]);

    expect(store.failWorkflowRun).not.toHaveBeenCalled();
    expect(resumedBy('report')).toEqual([
      ['fix-session', true],
      ['fix-session', true],
    ]);
    expect(resumedBy('final')).toEqual([['report-session', true]]);
  });

  it('starts a loop owner from the newest upstream resumer and exports its final session', async () => {
    mockSessionPerPrompt();
    const store = await fixture.runAddressableWorkflow(chainThroughGroup(2));

    expect(store.failWorkflowRun).not.toHaveBeenCalled();
    // The second turn forks the first, so its session is new and the first stays intact.
    expect(resumedBy('owner')).toEqual([
      ['fix-session', true],
      ['owner-session', true],
    ]);
    expect(resumedBy('report')).toEqual([['owner-session-2', true]]);
    const reportStarted = persistedEvents(store).find(
      event => event.event_type === 'node_started' && event.step_name === 'report'
    );
    const exportKey = exportedSessionKey('corrections', 'implement');
    expect(reportStarted?.data).toMatchObject({ session_forked_node_id: exportKey });
    // The export is durable under its key and the invocation that published it.
    expect(store.upsertWorkflowRunNodeSession).toHaveBeenCalledWith(
      expect.objectContaining({
        node_id: expect.stringMatching(new RegExp(`^${exportKey}#.+`)),
        provider_session_id: 'owner-session-2',
      })
    );
  });

  /** `implement`, `fix`, a group whose nested group's owner resumes `implement`, `report`. */
  function nestedOwner(withOuterApproval: boolean): DagNode[] {
    const loop = (nodes: unknown[]) => ({
      max_iterations: 1,
      until_bash: 'exit 1',
      on_exhausted: 'complete',
      nodes,
    });
    return [
      prompt('implement'),
      prompt('fix', ['implement'], 'implement'),
      parsed({
        id: 'outer',
        depends_on: ['fix'],
        loop_group: loop([
          {
            id: 'inner',
            loop_group: loop([{ id: 'owner', prompt: 'owner', context: { resume: 'implement' } }]),
          },
          ...(withOuterApproval
            ? [{ id: 'pause', depends_on: ['inner'], approval: { message: 'Continue?' } }]
            : []),
        ]),
      }),
      prompt('report', ['outer'], 'implement'),
    ];
  }

  it("carries a nested owner's session past its groups, starting from the middle resumer", async () => {
    mockSessionPerPrompt();
    await fixture.runAddressableWorkflow(nestedOwner(false));

    expect(resumedBy('owner')).toEqual([['fix-session', true]]);
    expect(resumedBy('report')).toEqual([['owner-session', true]]);
  });

  it("carries a nested owner's session past an outer approval without rerunning it", async () => {
    mockSessionPerPrompt();
    await approveAndResume(nestedOwner(true));

    // The same session the uninterrupted run continues.
    expect(resumedBy('owner')).toEqual([]);
    expect(resumedBy('report')).toEqual([['owner-session', true]]);
  });

  /** `s`, a one-round group with `body`, then `report` resuming `s` after it. */
  function aroundGroup(body: unknown[], maxIterations = 1): DagNode[] {
    return [
      prompt('s'),
      parsed({
        id: 'g',
        depends_on: ['s'],
        loop_group: {
          max_iterations: maxIterations,
          until_bash: 'exit 1',
          on_exhausted: 'complete',
          nodes: body,
        },
      }),
      prompt('report', ['g'], 's'),
    ];
  }

  it('passes on the session of the owner that joined parallel owners in the group', async () => {
    mockSessionPerPrompt();
    await fixture.runAddressableWorkflow(
      aroundGroup([
        { id: 'a', prompt: 'a', context: { resume: 's' } },
        { id: 'b', prompt: 'b', context: { resume: 's' } },
        { id: 'join', prompt: 'join', context: { resume: 's' }, depends_on: ['a', 'b'] },
      ])
    );

    expect(resumedBy('join')).toEqual([['s-session', true]]);
    expect(resumedBy('report')).toEqual([['join-session', true]]);
  });

  it('keeps a joining owner as the export when a branch it joined has two steps', async () => {
    mockSessionPerPrompt();
    await fixture.runAddressableWorkflow(
      aroundGroup([
        { id: 'a1', prompt: 'a1', context: { resume: 's' } },
        { id: 'a2', prompt: 'a2', context: { resume: 's' }, depends_on: ['a1'] },
        { id: 'b', prompt: 'b', context: { resume: 's' } },
        { id: 'join', prompt: 'join', context: { resume: 's' }, depends_on: ['a2', 'b'] },
      ])
    );

    expect(resumedBy('a2')).toEqual([['a1-session', true]]);
    expect(resumedBy('join')).toEqual([['s-session', true]]);
    // `a1` is a step of the branch `join` gave up, so it does not compete with `join`.
    expect(resumedBy('report')).toEqual([['join-session', true]]);
  });

  it('keeps a joining owner as the export across later rounds', async () => {
    mockSessionPerPrompt();
    await fixture.runAddressableWorkflow(
      aroundGroup(
        [
          { id: 'a', prompt: 'a', context: { resume: 's' } },
          { id: 'b', prompt: 'b', context: { resume: 's' } },
          { id: 'join', prompt: 'join', context: { resume: 's' }, depends_on: ['a', 'b'] },
        ],
        2
      )
    );

    // Round two: each owner forks its own last turn, and `join` again gives up `a` and `b`.
    expect(resumedBy('join')).toEqual([
      ['s-session', true],
      ['join-session', true],
    ]);
    expect(resumedBy('report')).toEqual([['join-session-2', true]]);
  });

  it("hands a nested group's export to a consumer in the same iteration of the enclosing body", async () => {
    mockSessionPerPrompt();
    const loop = (nodes: unknown[]) => ({
      max_iterations: 1,
      until_bash: 'exit 1',
      on_exhausted: 'complete',
      nodes,
    });
    await fixture.runAddressableWorkflow([
      parsed({
        id: 'outer',
        loop_group: loop([
          { id: 'source', prompt: 'source' },
          {
            id: 'inner',
            depends_on: ['source'],
            loop_group: loop([{ id: 'owner', prompt: 'owner', context: { resume: 'source' } }]),
          },
          { id: 'report', prompt: 'report', context: { resume: 'source' }, depends_on: ['inner'] },
        ]),
      }),
    ]);

    expect(resumedBy('owner')).toEqual([['source-session', true]]);
    expect(resumedBy('report')).toEqual([['owner-session', true]]);
  });

  it('forks the source after owners that ran in different rounds without joining', async () => {
    mockSessionPerPrompt();
    const store = await fixture.runAddressableWorkflow(
      aroundGroup(
        [
          { id: 'a', prompt: 'a', context: { resume: 's' }, when: "$LOOP_PREV.c.output != 'c'" },
          { id: 'c', prompt: 'c', context: { resume: 's' }, depends_on: ['a'] },
          {
            id: 'b',
            prompt: 'b',
            context: { resume: 's' },
            when: "$LOOP_PREV.c.output == 'c'",
          },
        ],
        2
      )
    );

    expect(resumedBy('c')).toEqual([['a-session', true]]);
    expect(resumedBy('b')).toEqual([['s-session', true]]);
    // `b` never saw `a`'s turns, so `a` is no shared point.
    expect(resumedBy('report')).toEqual([['s-session', true]]);
    const groupCompleted = persistedEvents(store).find(
      event => event.event_type === 'node_completed' && event.step_name === 'g'
    );
    expect(groupCompleted?.data).toMatchObject({ session_dropped_branches: ['c', 'b'] });
  });

  /**
   * Run `nodes` until its body approval pauses, approve it, and resume in a new executor
   * from what the first pass recorded: its metadata, folded event log and session rows.
   */
  async function approveAndResume(nodes: DagNode[]): Promise<void> {
    const first = createEscalationStore('addressable-run');
    await fixture.runAddressableWorkflow(nodes, first);
    const metadata = JSON.parse(JSON.stringify(first.getState().metadata));
    expect(metadata.approval).toBeDefined();
    metadata.approval.resolved = 'approved';
    const snapshot = await foldDagResumeSnapshot(persistedEvents(first), 'addressable-run');
    const rows = first.upsertWorkflowRunNodeSession.mock.calls.map(([row]) =>
      sessionRow(row.node_id, row.provider_session_id)
    );
    mockSendQueryDag.mockClear();
    const second = createEscalationStore('addressable-run');
    await executeDagWorkflow(
      dagOptions({
        deps: createMockDeps(second),
        cwd: fixture.testDir,
        workflow: { name: 'addressable', nodes },
        workflowRun: makeWorkflowRun('addressable-run', { metadata }),
        priorCompletedNodes: snapshot.completedNodeOutputs,
        priorNodeSessions: rows,
      })
    );
    expect(second.failWorkflowRun).not.toHaveBeenCalled();
  }

  it("exports an owner's session when its group completes after an approval resumed it", async () => {
    mockSessionPerPrompt();
    await approveAndResume(
      aroundGroup([
        { id: 'owner', prompt: 'owner', context: { resume: 's' } },
        { id: 'pause', depends_on: ['owner'], approval: { message: 'Continue?' } },
      ])
    );

    expect(resumedBy('owner')).toEqual([]);
    expect(resumedBy('report')).toEqual([['owner-session', true]]);
  });

  it('passes on the session two owners forked from a third, and drops both', async () => {
    mockSessionPerPrompt();
    const store = await fixture.runAddressableWorkflow(
      aroundGroup([
        { id: 'a', prompt: 'a', context: { resume: 's' } },
        { id: 'b', prompt: 'b', context: { resume: 's' }, depends_on: ['a'] },
        { id: 'c', prompt: 'c', context: { resume: 's' }, depends_on: ['a'] },
      ])
    );

    expect(resumedBy('b')).toEqual([['a-session', true]]);
    expect(resumedBy('c')).toEqual([['a-session', true]]);
    expect(resumedBy('report')).toEqual([['a-session', true]]);
    const groupCompleted = persistedEvents(store).find(
      event => event.event_type === 'node_completed' && event.step_name === 'g'
    );
    expect(groupCompleted?.data).toMatchObject({ session_dropped_branches: ['b', 'c'] });
  });

  it('exports nothing from a loop group that failed at max_iterations', async () => {
    mockSessionPerPrompt();
    await fixture.runAddressableWorkflow(chainThroughGroup(1));

    expect(resumedBy('owner')).toEqual([['fix-session', true]]);
    expect(resumedBy('report')).toEqual([['fix-session', true]]);
  });

  it("forks a loop owner's last completed turn on a retry, never the failed attempt", async () => {
    let ownerCalls = 0;
    mockSendQueryDag.mockImplementation(async function* (p, _cwd, resumeSessionId) {
      if (p === 'owner' && ++ownerCalls === 2) {
        yield {
          type: 'result',
          sessionId: 'owner-failed',
          isError: true,
          errors: ['upstream overloaded'],
          failure: { class: 'transient', evidence: 'upstream overloaded' },
        };
        return;
      }
      yield { type: 'agent_message_chunk', text: p };
      yield {
        type: 'result',
        sessionId: p === 'owner' ? `owner-${String(ownerCalls)}` : `${p}-session`,
        ...(resumeSessionId !== undefined ? { resumed: true } : {}),
      };
    });
    const nodes = chainThroughGroup(2);
    const group = nodes[2];
    const owner = group?.kind === 'loop_group' ? group.loop_group.nodes[0] : undefined;
    if (owner === undefined || owner.kind !== 'agent') throw new Error('missing owner');
    // Set after parsing: the schema's delay floor would slow the test, not change it.
    owner.retry = { max_attempts: 1, delay_ms: 1 };
    const store = await fixture.runAddressableWorkflow(nodes);

    expect(store.failWorkflowRun).not.toHaveBeenCalled();
    expect(resumedBy('owner')).toEqual([
      ['fix-session', true],
      ['owner-1', true],
      ['owner-1', true],
    ]);
    expect(resumedBy('report')).toEqual([['owner-3', true]]);
  });

  for (const provider of ['pi', 'codex']) {
    it(`reasks a ${provider} named fork from the same middle session, not the rejected pass`, async () => {
      let reportPasses = 0;
      mockSendQueryDag.mockImplementation(async function* (p, _cwd, resumeSessionId) {
        const isReport = p.startsWith('report');
        if (isReport) reportPasses++;
        yield { type: 'agent_message_chunk', text: isReport ? '{}' : p };
        yield {
          type: 'result',
          sessionId: isReport ? `report-pass-${String(reportPasses)}` : `${p}-session`,
          ...(resumeSessionId !== undefined ? { resumed: true } : {}),
          ...(isReport
            ? { structuredOutput: reportPasses === 1 ? { wrong: true } : { summary: 'done' } }
            : {}),
        };
      });
      const nodes: DagNode[] = [
        prompt('implement'),
        prompt('fix', ['implement'], 'implement'),
        parsed({
          id: 'report',
          prompt: 'report',
          context: { resume: 'implement' },
          depends_on: ['fix'],
          output_format: {
            type: 'object',
            properties: { summary: { type: 'string' } },
            required: ['summary'],
          },
        }),
        prompt('final', ['report'], 'implement'),
      ].map(node => ({ ...node, provider }));
      const store = await fixture.runAddressableWorkflow(nodes);

      expect(store.failWorkflowRun).not.toHaveBeenCalled();
      const reportCalls = mockSendQueryDag.mock.calls.filter(call => call[0].startsWith('report'));
      expect(reportCalls.map(call => [call[2], call[3]?.forkSession])).toEqual([
        ['fix-session', true],
        ['fix-session', true],
      ]);
      // The re-fork carries the task itself, since the rejected pass is not in it.
      expect(reportCalls[1]?.[0]).toStartWith('report');
      expect(resumedBy('final')).toEqual([['report-pass-2', true]]);
    });
  }

  /**
   * Run `nodes` with `fail`'s first call throwing, then resume the run from what the first
   * pass recorded: its folded event log and its checkpointed session rows.
   */
  async function runThenResume(
    nodes: DagNode[],
    fail: string,
    extraRows: WorkflowRunNodeSession[] = []
  ): Promise<void> {
    mockSessionPerPrompt([fail]);
    const first = await fixture.runAddressableWorkflow(nodes);
    expect(first.failWorkflowRun).toHaveBeenCalled();
    const snapshot = await foldDagResumeSnapshot(persistedEvents(first), 'addressable-run');
    const rows = (first as MockWorkflowStore).upsertWorkflowRunNodeSession.mock.calls.map(([row]) =>
      sessionRow(row.node_id, row.provider_session_id)
    );
    mockSendQueryDag.mockClear();
    await fixture.runAddressableWorkflow(nodes, createMockStore(), snapshot.completedNodeOutputs, [
      ...rows,
      ...extraRows,
    ]);
  }

  it("never restores a group's export row while the group itself has not completed", async () => {
    // The group runs again and fails, so it publishes no export of its own; the report
    // runs anyway (all_done) and must not find the stale row.
    mockSessionPerPrompt(['owner']);
    await fixture.runAddressableWorkflow(
      chainThroughGroup(2),
      createMockStore(),
      new Map([
        ['implement', { output: 'implement' }],
        ['fix', { output: 'fix' }],
      ]),
      [
        sessionRow('implement', 'prior-implement'),
        sessionRow('fix', 'prior-fix'),
        sessionRow(exportedSessionKey('corrections', 'implement'), 'stale-export'),
      ]
    );

    expect(resumedBy('owner')).toEqual([['prior-fix', true]]);
    expect(resumedBy('report')).toEqual([['prior-fix', true]]);
  });

  it("replaces a nested group's earlier export when a later invocation exports nothing", async () => {
    // `flag` prints `one` in the outer group's first round and `two` in its second. The
    // inner group exports `a` in round one; in round two `a` and `b` diverge, so it
    // exports nothing, and round one's export must not outlive that.
    const calls = new Map<string, number>();
    mockSendQueryDag.mockImplementation(async function* (p, _cwd, resumeSessionId) {
      const n = (calls.get(p) ?? 0) + 1;
      calls.set(p, n);
      yield { type: 'agent_message_chunk', text: p === 'flag' ? (n === 1 ? 'one' : 'two') : p };
      yield {
        type: 'result',
        sessionId: `${p}-session-${String(n)}`,
        ...(resumeSessionId !== undefined ? { resumed: true } : {}),
      };
    });
    const loop = (maxIterations: number, nodes: unknown[]) => ({
      max_iterations: maxIterations,
      until_bash: 'exit 1',
      on_exhausted: 'complete',
      nodes,
    });
    await fixture.runAddressableWorkflow([
      prompt('s'),
      parsed({
        id: 'outer',
        depends_on: ['s'],
        loop_group: loop(2, [
          { id: 'flag', prompt: 'flag' },
          {
            id: 'inner',
            depends_on: ['flag'],
            loop_group: loop(1, [
              { id: 'a', prompt: 'a', context: { resume: 's' } },
              {
                id: 'b',
                prompt: 'b',
                context: { resume: 's' },
                when: "$flag.output == 'two'",
              },
            ]),
          },
        ]),
      }),
      prompt('report', ['outer'], 's'),
    ]);

    expect(resumedBy('a').map(call => call[0])).toEqual(['s-session-1', 's-session-1']);
    expect(resumedBy('report')).toEqual([['s-session-1', true]]);
  });

  it('discards a restored session when its cached success is invalidated and the rerun fails', async () => {
    mockSessionPerPrompt(['fix']);
    await fixture.runAddressableWorkflow(
      [
        parsed({ id: 'implement', prompt: 'implement', always_run: true }),
        prompt('fix', ['implement'], 'implement'),
        parsed({
          id: 'report',
          prompt: 'report',
          context: { resume: 'implement' },
          depends_on: ['fix'],
          trigger_rule: 'all_done',
        }),
      ],
      createMockStore(),
      new Map([
        ['implement', { output: 'an older implement' }],
        ['fix', { output: 'fix' }],
      ]),
      [sessionRow('implement', 'prior-implement'), sessionRow('fix', 'prior-fix')]
    );

    // `implement` ran again, so `fix`'s cached success went stale and its rerun failed.
    expect(resumedBy('fix')).toEqual([['implement-session', true]]);
    expect(resumedBy('report')).toEqual([['implement-session', true]]);
  });

  it("never restores an earlier invocation's export after a later one exported nothing", async () => {
    // `s` re-runs on every pass (`always_run`) and prints `s-1`, then `s-2` from then on, so
    // only pass two invalidates `g`. Pass one's owner exports; pass two skips it, so `g`
    // completes without an export; pass three replays `g` from its pass-two completion.
    const calls = new Map<string, number>();
    mockSendQueryDag.mockImplementation(async function* (p, _cwd, resumeSessionId) {
      const n = (calls.get(p) ?? 0) + 1;
      calls.set(p, n);
      if (p === 'report' && n < 3) throw new Error('report failed');
      yield { type: 'agent_message_chunk', text: p === 's' ? `s-${String(Math.min(n, 2))}` : p };
      yield {
        type: 'result',
        sessionId: `${p}-session-${String(n)}`,
        ...(resumeSessionId !== undefined ? { resumed: true } : {}),
      };
    });
    const nodes = [
      parsed({ id: 's', prompt: 's', always_run: true }),
      parsed({
        id: 'g',
        depends_on: ['s'],
        loop_group: {
          max_iterations: 1,
          until_bash: 'exit 1',
          on_exhausted: 'complete',
          nodes: [
            { id: 'owner', prompt: 'owner', context: { resume: 's' }, when: "$s.output == 's-1'" },
          ],
        },
      }),
      prompt('report', ['g'], 's'),
    ];
    const events: ReturnType<typeof persistedEvents> = [];
    const rows = new Map<string, WorkflowRunNodeSession>();
    for (let pass = 1; pass <= 3; pass++) {
      const snapshot =
        pass === 1 ? undefined : await foldDagResumeSnapshot(events, 'addressable-run');
      const store = await fixture.runAddressableWorkflow(
        nodes,
        createMockStore(),
        snapshot?.completedNodeOutputs,
        [...rows.values()]
      );
      events.push(...persistedEvents(store));
      for (const [row] of store.upsertWorkflowRunNodeSession.mock.calls) {
        rows.set(row.node_id, sessionRow(row.node_id, row.provider_session_id));
      }
    }

    expect(resumedBy('owner')).toEqual([['s-session-1', true]]);
    expect(resumedBy('report')).toEqual([
      ['owner-session-1', true],
      ['s-session-2', true],
      ['s-session-3', true],
    ]);
  });

  it('restores the middle resumer the first pass recorded and continues it', async () => {
    // An interrupted attempt of `report` itself left a checkpoint; resume never forks it.
    await runThenResume(implementFixReport, 'report', [
      sessionRow('report', 'interrupted-report-session'),
    ]);

    expect(mockSendQueryDag.mock.calls.map(call => call[0])).toEqual(['report']);
    expect(resumedBy('report')).toEqual([['fix-session', true]]);
  });

  it("restores a completed group's owner session when the owner skipped its last round", async () => {
    const nodes: DagNode[] = [
      prompt('implement'),
      parsed({
        id: 'corrections',
        depends_on: ['implement'],
        loop_group: {
          max_iterations: 2,
          until_bash: 'exit 1',
          on_exhausted: 'complete',
          nodes: [
            {
              id: 'owner',
              prompt: 'owner',
              context: { resume: 'implement' },
              when: "$LOOP_PREV.check.output != 'check'",
            },
            { id: 'check', prompt: 'check', depends_on: ['owner'], trigger_rule: 'all_done' },
          ],
        },
      }),
      prompt('report', ['corrections'], 'implement'),
    ];
    await runThenResume(nodes, 'report');

    expect(mockSendQueryDag.mock.calls.map(call => call[0])).toEqual(['report']);
    expect(resumedBy('report')).toEqual([['owner-session', true]]);
  });

  it('clears a nested loop_group export when the nested group is skipped in a later outer round (#6808)', async () => {
    const nodes: DagNode[] = [
      prompt('s'),
      parsed({
        id: 'outer',
        depends_on: ['s'],
        loop_group: {
          max_iterations: 2,
          until_bash: 'exit 1',
          on_exhausted: 'complete',
          nodes: [
            {
              id: 'inner',
              when: "$LOOP_PREV.marker.output != 'marker'",
              loop_group: {
                max_iterations: 1,
                until_bash: 'exit 0',
                nodes: [{ id: 'owner', prompt: 'owner', context: { resume: 's' } }],
              },
            },
            { id: 'marker', prompt: 'marker', depends_on: ['inner'], trigger_rule: 'all_done' },
            {
              id: 'report',
              prompt: 'report',
              depends_on: ['inner'],
              trigger_rule: 'all_done',
              when: "$LOOP_PREV.marker.output == 'marker'",
              context: { resume: 's' },
            },
          ],
        },
      }),
    ];

    mockSessionPerPrompt();
    const store = await fixture.runAddressableWorkflow(nodes);

    expect(store.failWorkflowRun).not.toHaveBeenCalled();
    expect(resumedBy('owner')).toEqual([['s-session', true]]);
    // Round 2 skipped `inner`, so `report` must fork `s-session`, not round 1's `owner-session`.
    expect(resumedBy('report')).toEqual([['s-session', true]]);
  });

  it('clears a nested loop_group export when the nested group fails in a later outer round (#6808)', async () => {
    const nodes: DagNode[] = [
      prompt('s'),
      parsed({
        id: 'outer',
        depends_on: ['s'],
        loop_group: {
          max_iterations: 2,
          until_bash: 'exit 1',
          on_exhausted: 'complete',
          nodes: [
            {
              id: 'inner',
              loop_group: {
                max_iterations: 1,
                until_bash: 'exit 0',
                nodes: [{ id: 'owner', prompt: 'owner', context: { resume: 's' } }],
              },
            },
            { id: 'marker', prompt: 'marker', depends_on: ['inner'], trigger_rule: 'all_done' },
            {
              id: 'report',
              prompt: 'report',
              depends_on: ['inner'],
              trigger_rule: 'all_done',
              when: "$LOOP_PREV.marker.output == 'marker'",
              context: { resume: 's' },
            },
          ],
        },
      }),
    ];

    const calls = new Map<string, number>();
    mockSendQueryDag.mockImplementation(async function* (text, _cwd, resumeSessionId) {
      const n = (calls.get(text) ?? 0) + 1;
      calls.set(text, n);
      if (text === 'owner' && n === 2) throw new Error('round-two inner failure');
      yield { type: 'agent_message_chunk', text };
      yield {
        type: 'result',
        sessionId: n === 1 ? `${text}-session` : `${text}-session-${String(n)}`,
        ...(resumeSessionId !== undefined ? { resumed: true } : {}),
      };
    });

    await fixture.runAddressableWorkflow(nodes);

    expect(resumedBy('owner')).toEqual([
      ['s-session', true],
      ['s-session', true],
    ]);
    // Round 2 failed `inner`, so `report` must fork `s-session`, not round 1's `owner-session`.
    expect(resumedBy('report')).toEqual([['s-session', true]]);
  });
}
