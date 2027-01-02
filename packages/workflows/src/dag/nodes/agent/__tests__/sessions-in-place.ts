import { beforeEach, describe, expect, it } from 'bun:test';
import type { ProviderRegistry } from '@archon/provider-contract';
import {
  createMockStore,
  mockClaudeCapabilities,
  mockProviderRegistry,
  mockSendQueryDag,
  persistedEvents,
  withProviderCapabilities,
} from '../../../test-utils';
import type { DagNode } from '../../../../schemas';
import type { setupAddressableTests } from './sessions-owner-branches';

/** What one provider call asked for: its prompt, the session it resumes, and how. */
type Call = [prompt: string, resume?: string, fork?: boolean, atTurn?: string];
type Reply = 'ok' | 'fail' | 'invalid';

const agent = (id: string, depends_on: string[] = [], resume?: string): DagNode => ({
  id,
  kind: 'agent',
  source: { kind: 'inline', prompt: id },
  depends_on,
  ...(resume !== undefined ? { context: { resume } } : {}),
});

const CHAIN = [
  agent('implement'),
  agent('fix', ['implement'], 'implement'),
  agent('report', ['fix'], 'implement'),
];

const NO_DELAY_RETRY = { max_attempts: 1, delay_ms: 1000 };

/** Named resumes on a provider whose forks lose the prompt cache (#6471). */
export function registerInPlaceTests(fixture: ReturnType<typeof setupAddressableTests>) {
  describe('continuing a session in place', () => {
    let calls: Call[];
    /** Replies per prompt, in call order; `ok` once they run out. */
    let replies: Record<string, Reply[]>;
    const providers: ProviderRegistry = withProviderCapabilities(mockProviderRegistry, 'claude', {
      ...mockClaudeCapabilities(),
      forkLosesPromptCache: true,
      structuredOutputCorrection: 'same-session',
    });

    beforeEach(() => {
      calls = [];
      replies = {};
      // Every call is turn t<n>. A fork or a new session is s<n>; an in-place turn keeps its id.
      mockSendQueryDag.mockImplementation(async function* (prompt, _cwd, resume, options) {
        const id = prompt.split('\n')[0] ?? '';
        calls.push([id, resume, options?.forkSession, options?.forkAtTurnId]);
        const n = String(calls.length);
        const reply = replies[id]?.shift() ?? 'ok';
        const session = {
          sessionId: resume !== undefined && options?.forkSession === false ? resume : `s${n}`,
          turnId: `t${n}`,
          ...(resume !== undefined ? { resumed: true } : {}),
        };
        yield { type: 'agent_message_chunk', text: id };
        yield reply === 'fail'
          ? {
              type: 'result',
              ...session,
              isError: true,
              failure: { class: 'transient', evidence: 'provider failed' },
            }
          : {
              type: 'result',
              ...session,
              structuredOutput: reply === 'invalid' ? { wrong: true } : { done: true },
            };
      });
    });

    const run = (nodes: DagNode[], registry = providers) =>
      fixture.runAddressableWorkflow(nodes, createMockStore(), undefined, undefined, registry);

    it('keeps a chain of resumers on one session and records that nothing was forked', async () => {
      const store = await run(CHAIN);

      expect(calls).toEqual([
        ['implement', undefined, undefined, undefined],
        ['fix', 's1', false, undefined],
        ['report', 's1', false, undefined],
      ]);
      const completed = persistedEvents(store).filter(e => e.event_type === 'node_completed');
      expect(completed.map(e => [e.data?.session_id, e.data?.session_forked])).toEqual([
        ['s1', undefined],
        ['s1', false],
        ['s1', false],
      ]);
    });

    it('forks a retry at the turn the node started from', async () => {
      replies = { fix: ['fail'] };
      const [implement, fix, report] = CHAIN;
      await run([implement, { ...fix, retry: NO_DELAY_RETRY } as DagNode, report]);

      expect(calls.slice(1)).toEqual([
        ['fix', 's1', false, undefined],
        ['fix', 's1', true, 't1'],
        // The fork is a session of its own, which the next node can continue in place.
        ['report', 's3', false, undefined],
      ]);
    }, 15_000);

    it('forks a structured-output reask at the turn the node started from', async () => {
      replies = { fix: ['invalid'] };
      const [implement, fix] = CHAIN;
      const store = await run([
        implement,
        {
          ...fix,
          output_format: {
            type: 'object',
            properties: { done: { type: 'boolean' } },
            required: ['done'],
          },
        } as DagNode,
      ]);

      expect(calls.slice(1)).toEqual([
        ['fix', 's1', false, undefined],
        ['fix', 's1', true, 't1'],
      ]);
      const completed = persistedEvents(store).filter(e => e.event_type === 'node_completed');
      expect(completed.at(-1)?.data).toMatchObject({ session_id: 's3', session_forked: true });
    });

    it('forks a node that starts where a failed resumer started', async () => {
      replies = { fix: ['fail'] };
      const [implement, fix, report] = CHAIN;
      await run([
        implement,
        { ...fix, retry: { max_attempts: 0 } } as DagNode,
        { ...report, trigger_rule: 'all_done' } as DagNode,
      ]);

      expect(calls.slice(1)).toEqual([
        ['fix', 's1', false, undefined],
        ['report', 's1', true, 't1'],
      ]);
    });

    it('forks parallel resumers', async () => {
      await run([
        agent('implement'),
        agent('a', ['implement'], 'implement'),
        agent('b', ['implement'], 'implement'),
      ]);

      expect(calls.slice(1).sort()).toEqual([
        ['a', 's1', true, 't1'],
        ['b', 's1', true, 't1'],
      ]);
    });

    it('forks every round of a resumer inside a loop', async () => {
      await run([
        agent('implement'),
        {
          id: 'rounds',
          kind: 'loop_group',
          depends_on: ['implement'],
          loop_group: {
            max_iterations: 2,
            fresh_context: false,
            until_bash: 'test "$LOOP_ITERATION" = 2',
            nodes: [agent('owner', [], 'implement')],
          },
        },
      ]);

      expect(calls.slice(1)).toEqual([
        ['owner', 's1', true, 't1'],
        ['owner', 's2', true, 't2'],
      ]);
    });

    it('continues in place after a skipped loop that resumes the same source', async () => {
      await run([
        agent('implement'),
        {
          id: 'repair',
          kind: 'loop_group',
          depends_on: ['implement'],
          when: "$implement.output == 'broken'",
          loop_group: {
            max_iterations: 2,
            fresh_context: false,
            until_bash: 'true',
            nodes: [agent('owner', [], 'implement')],
          },
        },
        { ...agent('fix', ['repair'], 'implement'), trigger_rule: 'all_done' } as DagNode,
      ]);

      expect(calls.slice(1)).toEqual([['fix', 's1', false, undefined]]);
    });

    it('forks at the recorded turn after a run resume', async () => {
      const first = createMockStore();
      replies = { fix: ['fail'] };
      const [implement, fix] = CHAIN;
      const nodes = [implement, { ...fix, retry: { max_attempts: 0 } } as DagNode];
      await fixture.runAddressableWorkflow(nodes, first, undefined, undefined, providers);
      const rows = first.upsertWorkflowRunNodeSession.mock.calls.map(([row]) => ({
        ...row,
        created_at: '2027-01-01T00:00:00Z',
        updated_at: '2027-01-01T00:00:00Z',
      }));
      calls = [];
      await fixture.runAddressableWorkflow(
        nodes,
        createMockStore(),
        new Map([['implement', { output: 'implement' }]]),
        rows,
        providers
      );

      expect(calls).toEqual([['fix', 's1', true, 't1']]);
    });

    it('always forks on a provider whose forks keep the cache', async () => {
      await run(CHAIN, mockProviderRegistry);

      expect(calls.slice(1).map(([id, resume, fork]) => [id, resume, fork])).toEqual([
        ['fix', 's1', true],
        ['report', 's2', true],
      ]);
    });
  });
}
