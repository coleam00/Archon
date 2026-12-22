import { expect, it } from 'bun:test';
import { expandWorkflowIncludes } from '../../../../include-expander';
import { mapOf, wf } from '../../../../include-expander.fixtures';
import { createMockStore, mockSendQueryDag, persistedEvents } from '../../../test-utils';
import type { setupAddressableTests } from './sessions-owner-branches';

export function registerComposedSessionInputTests(
  fixture: ReturnType<typeof setupAddressableTests>
) {
  it('CHECK-11 INTEG-2 matches a hand-inlined session graph across loops and resume', async () => {
    const inputs = { implementor: { session: true } };
    const inherited = '$INPUTS.implementor';
    const audit = { id: 'audit', prompt: 'audit' };
    const fix = (id: string, from = inherited, depends_on: string[] = []) => ({
      id,
      prompt: 'fix',
      context: { resume: from },
      depends_on,
    });
    const staticInclude = (
      id: string,
      target: string,
      from: string,
      depends_on: string[] = []
    ) => ({ id, include: target, with: { implementor: from }, depends_on });
    // Each round starts a process and nested rounds multiply, so only the groups that prove
    // which session a later iteration continues run twice.
    const group = (
      id: string,
      nodes: unknown[],
      depends_on: string[] = [],
      until_bash = 'true'
    ) => ({ id, depends_on, loop_group: { max_iterations: 2, until_bash, nodes } });
    const twoRounds = (id: string, nodes: unknown[], depends_on: string[] = []) =>
      group(id, nodes, depends_on, 'test "$LOOP_PREV_OUTPUT" = continue');
    const leaf = wf('leaf', [fix('fix')], { inputs });
    const forward = wf('forward', [staticInclude('leaf', 'leaf', inherited)], { inputs });
    const nested = wf('nested', [group('inner', [staticInclude('deep', 'forward', inherited)])], {
      inputs,
    });
    const two = wf('two', [group('middle', [staticInclude('inner', 'nested', inherited)])], {
      inputs,
    });
    const ownLoop = wf('own', [twoRounds('own-loop', [fix('fix')])], { inputs });
    const local = { id: 'local', prompt: 'local' };
    const common = [audit];
    const composed = wf('composed', [
      ...common,
      staticInclude('review', 'forward', 'audit', ['audit']),
      staticInclude('draft', 'leaf', 'audit', ['review']),
      twoRounds(
        'outer',
        [
          local,
          staticInclude('local-fix', 'leaf', 'local', ['local']),
          staticInclude('nested', 'nested', 'audit', ['local-fix']),
        ],
        ['draft']
      ),
      group('outer-two', [staticInclude('two', 'two', 'audit')], ['outer']),
      staticInclude('own', 'own', 'audit', ['outer-two']),
    ]);
    const twin = wf('inline', [
      ...common,
      fix('review__leaf__fix', 'audit', ['audit']),
      fix('draft__fix', 'audit', ['review__leaf__fix']),
      twoRounds(
        'outer',
        [
          local,
          fix('local-fix__fix', 'local', ['local']),
          group('nested__inner', [fix('deep__leaf__fix', 'audit')], ['local-fix__fix']),
        ],
        ['draft__fix']
      ),
      group(
        'outer-two',
        [group('two__middle', [group('inner__inner', [fix('deep__leaf__fix', 'audit')])])],
        ['outer']
      ),
      twoRounds('own__own-loop', [fix('fix', 'audit')], ['outer-two']),
    ]);
    const { workflows, errors } = expandWorkflowIncludes(
      mapOf(composed, twin, forward, leaf, nested, two, ownLoop)
    );
    expect(errors).toEqual([]);
    const first = [...workflows.get('composed')!.nodes];
    const second = [...workflows.get('inline')!.nodes];

    let turn = 0;
    let interrupt = false;
    // Like a real provider: a resume that does not fork keeps its session id, and a fresh
    // or forked session gets a new one.
    mockSendQueryDag.mockImplementation(async function* (prompt, _cwd, session, options) {
      if (interrupt && turn === 2) throw new Error('fixture interruption');
      const n = ++turn;
      yield { type: 'agent_message_chunk', text: 'continue' };
      yield {
        type: 'result',
        sessionId: session && options?.forkSession !== true ? session : `${prompt}-${n}`,
        ...(session ? { resumed: true } : {}),
      };
    });
    const calls = () =>
      mockSendQueryDag.mock.calls.map(call => [call[0], call[2], call[3]?.forkSession]);
    const ancestry = (store: ReturnType<typeof createMockStore>) =>
      persistedEvents(store)
        .filter(event => event.event_type === 'node_completed')
        .map(event => [
          event.step_name,
          event.data?.session_id,
          event.data?.session_source_node_id,
          event.data?.session_forked,
        ]);

    const uninterrupted = await fixture.runAddressableWorkflow(second);
    expect(uninterrupted.failWorkflowRun.mock.calls).toEqual([]);
    expect(uninterrupted.completeWorkflowRun).toHaveBeenCalled();
    const expectedCalls = calls();
    const expectedAncestry = ancestry(uninterrupted);
    expect(expectedCalls.length).toBeGreaterThan(10);

    turn = 0;
    mockSendQueryDag.mockClear();
    const full = await fixture.runAddressableWorkflow(first);
    expect(full.failWorkflowRun).not.toHaveBeenCalled();
    expect(calls()).toEqual(expectedCalls);
    expect(ancestry(full)).toEqual(expectedAncestry);

    turn = 0;
    interrupt = true;
    mockSendQueryDag.mockClear();
    const interrupted = await fixture.runAddressableWorkflow(first);
    expect(interrupted.failWorkflowRun).toHaveBeenCalled();
    const completed = ancestry(interrupted);
    expect(completed.map(row => row[0])).toEqual(['audit', 'review__leaf__fix']);
    const recorded = interrupted.upsertWorkflowRunNodeSession.mock.calls.map(([row]) => ({
      ...row,
      model: null,
      created_at: '2026-11-01T00:00:00Z',
      updated_at: '2026-11-01T00:00:00Z',
    }));
    expect(recorded.map(row => row.node_id)).toContain('audit');
    interrupt = false;
    mockSendQueryDag.mockClear();
    const resumed = await fixture.runAddressableWorkflow(
      first,
      createMockStore(),
      new Map([
        ['audit', { output: 'continue', sessionId: 'audit-1' }],
        ['review__leaf__fix', { output: 'continue', sessionId: 'fix-2' }],
      ]),
      recorded
    );
    expect(resumed.failWorkflowRun).not.toHaveBeenCalled();
    expect(resumed.completeWorkflowRun).toHaveBeenCalled();
    expect(calls()).toEqual(expectedCalls.slice(2));
    expect([...completed, ...ancestry(resumed)]).toEqual(expectedAncestry);
  });
}
