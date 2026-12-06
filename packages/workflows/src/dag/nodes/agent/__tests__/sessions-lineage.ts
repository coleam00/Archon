import { expect, it } from 'bun:test';
import { createMockStore, mockSendQueryDag, persistedEvents } from '../../../test-utils';
import { dagNodeSchema, type DagNode, type WorkflowRunNodeSession } from '../../../../schemas';
import type { setupAddressableTests } from './sessions-owner-branches';

/** Each prompt's session is `<prompt>-session`; a resumed call reports it resumed. */
/** A node as authored YAML parses it; these fixtures never use `include:`. */
function parsed(raw: unknown): DagNode {
  const node = dagNodeSchema.parse(raw);
  if (node.kind === 'include') throw new Error('fixture nodes never include');
  return node;
}

function mockSessionPerPrompt(): void {
  mockSendQueryDag.mockImplementation(async function* (prompt, _cwd, resumeSessionId) {
    yield { type: 'agent_message_chunk', text: String(prompt) };
    yield {
      type: 'result',
      sessionId: `${String(prompt)}-session`,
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
    expect(resumedBy('owner')).toEqual([
      ['fix-session', true],
      ['owner-session', false],
    ]);
    expect(resumedBy('report')).toEqual([['owner-session', true]]);
    const reportStarted = persistedEvents(store).find(
      event => event.event_type === 'node_started' && event.step_name === 'report'
    );
    expect(reportStarted?.data).toMatchObject({ session_forked_node_id: 'corrections.owner' });
    expect(store.upsertWorkflowRunNodeSession).toHaveBeenCalledWith(
      expect.objectContaining({
        node_id: 'corrections.owner',
        provider_session_id: 'owner-session',
      })
    );
  });

  it('exports nothing from a loop group that failed at max_iterations', async () => {
    mockSessionPerPrompt();
    await fixture.runAddressableWorkflow(chainThroughGroup(1));

    expect(resumedBy('owner')).toEqual([['fix-session', true]]);
    expect(resumedBy('report')).toEqual([['fix-session', true]]);
  });

  it('restores the middle resumer on run resume and continues it', async () => {
    mockSessionPerPrompt();
    await fixture.runAddressableWorkflow(
      implementFixReport,
      createMockStore(),
      new Map([
        ['implement', { output: 'implement' }],
        ['fix', { output: 'fix' }],
      ]),
      [sessionRow('implement', 'prior-implement'), sessionRow('fix', 'prior-fix')]
    );

    expect(mockSendQueryDag).toHaveBeenCalledTimes(1);
    expect(resumedBy('report')).toEqual([['prior-fix', true]]);
  });

  it("restores a completed group's exported owner session on run resume", async () => {
    mockSessionPerPrompt();
    await fixture.runAddressableWorkflow(
      chainThroughGroup(2),
      createMockStore(),
      new Map([
        ['implement', { output: 'implement' }],
        ['fix', { output: 'fix' }],
        ['corrections', { output: 'owner' }],
        ['corrections.owner', { output: 'owner' }],
      ]),
      [
        sessionRow('implement', 'prior-implement'),
        sessionRow('fix', 'prior-fix'),
        sessionRow('corrections.owner', 'prior-owner'),
      ]
    );

    expect(mockSendQueryDag).toHaveBeenCalledTimes(1);
    expect(resumedBy('report')).toEqual([['prior-owner', true]]);
  });
}
