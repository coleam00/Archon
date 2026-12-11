import { afterEach, beforeEach, describe, expect, it, type Mock } from 'bun:test';
import { mkdir } from 'fs/promises';
import { removeTempTree } from '@archon/paths/test-utils';
import { join } from 'path';
import { tmpdir } from 'os';
import {
  createMockDeps,
  createMockPlatform,
  dagOptions,
  makeWorkflowRun,
  mockClaudeCapabilities,
  mockGetAgentProviderDag,
  mockSendQueryDag,
  minimalConfig,
  createMockStore,
  type MockWorkflowStore,
} from '../../../test-utils';
import type { ExecuteDagWorkflowOptions } from '../../../../dag-executor';
import { buildAiProfile } from '../../../../model-validation';
import { namedResumeProblem } from '../../../../schemas';
import { executeDagWorkflow } from '../../../../dag-executor';
import type { DagNode, WorkflowRun } from '../../../../schemas';
import type { WorkflowDeps } from '../../../../deps';
import type { IWorkflowStore } from '../../../../store';

export function registerProviderThreadingTests() {
  describe('executeDagWorkflow -- provider-boundary session threading (#1992)', () => {
    let testDir: string;

    beforeEach(async () => {
      testDir = join(
        tmpdir(),
        `dag-provbound-${Date.now()}-${Math.random().toString(36).slice(2)}`
      );
      await mkdir(join(testDir, '.archon', 'commands'), { recursive: true });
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
    });

    async function runWorkflow(
      conversationId: string,
      workflow: { name: string; nodes: DagNode[] },
      workflowRun: WorkflowRun
    ): Promise<WorkflowDeps> {
      const mockDeps = createMockDeps();
      const platform = createMockPlatform();
      await executeDagWorkflow(
        dagOptions({
          deps: mockDeps,
          platform,
          conversationId,
          cwd: testDir,
          workflow,
          workflowRun,
        })
      );
      return mockDeps;
    }

    async function runTwoNodeWorkflow(secondNode: DagNode): Promise<void> {
      await runWorkflow(
        'conv-prov-bound',
        {
          name: 'dag-provider-boundary',
          nodes: [
            { id: 'a', kind: 'agent', source: { kind: 'inline', prompt: 'First step' } },
            secondNode,
          ],
        },
        makeWorkflowRun('provider-boundary-run')
      );
    }

    it('sequential node on a DIFFERENT provider gets a fresh session (no cross-provider resume)', async () => {
      mockSendQueryDag.mockImplementation(async function* () {
        yield { type: 'agent_message_chunk', text: 'step done' };
        yield { type: 'result', sessionId: 'sess-a' };
      });

      await runTwoNodeWorkflow({
        id: 'b',
        kind: 'agent',
        source: { kind: 'inline', prompt: 'Second step' },
        depends_on: ['a'],
        provider: 'codex',
      });

      expect(mockSendQueryDag.mock.calls.length).toBe(2);
      // Node a (claude) ran fresh; node b (codex) must NOT inherit a's claude session id.
      expect(mockSendQueryDag.mock.calls[0][2]).toBeUndefined();
      expect(mockSendQueryDag.mock.calls[1][2]).toBeUndefined();
    });

    it('sequential node on the SAME provider still threads the session', async () => {
      mockSendQueryDag.mockImplementation(async function* () {
        yield { type: 'agent_message_chunk', text: 'step done' };
        yield { type: 'result', sessionId: 'sess-a' };
      });

      await runTwoNodeWorkflow({
        id: 'b',
        kind: 'agent',
        source: { kind: 'inline', prompt: 'Second step' },
        depends_on: ['a'],
      });

      expect(mockSendQueryDag.mock.calls.length).toBe(2);
      expect(mockSendQueryDag.mock.calls[0][2]).toBeUndefined();
      expect(mockSendQueryDag.mock.calls[1][2]).toBe('sess-a');
    });

    it('node after a loop node on a DIFFERENT provider gets a fresh session', async () => {
      mockSendQueryDag.mockImplementation(async function* (prompt: string) {
        if (prompt.includes('Iterate')) {
          yield { type: 'agent_message_chunk', text: 'all done' };
          yield { type: 'result', sessionId: 'loop-sess' };
        } else {
          yield { type: 'agent_message_chunk', text: 'downstream done' };
          yield { type: 'result', sessionId: 'sess-after' };
        }
      });

      await runWorkflow(
        'conv-prov-bound-loop',
        {
          name: 'dag-provider-boundary-loop',
          nodes: [
            {
              id: 'work',
              kind: 'loop',
              loop: {
                fresh_context: false,
                prompt: 'Iterate until done.',
                until_bash: 'true',
                max_iterations: 3,
              },
            },
            {
              id: 'after',
              kind: 'agent',
              source: { kind: 'inline', prompt: 'Summarize' },
              depends_on: ['work'],
              provider: 'codex',
            },
          ],
        },
        makeWorkflowRun('provider-boundary-loop-run')
      );

      // 1 loop iteration + 1 downstream call.
      expect(mockSendQueryDag.mock.calls.length).toBe(2);
      // Downstream codex node must NOT resume the loop's claude session.
      expect(mockSendQueryDag.mock.calls[1][2]).toBeUndefined();
    });

    it('node after a loop node on the SAME provider still threads the loop session', async () => {
      mockSendQueryDag.mockImplementation(async function* (prompt: string) {
        if (prompt.includes('Iterate')) {
          yield { type: 'agent_message_chunk', text: 'all done' };
          yield { type: 'result', sessionId: 'loop-sess' };
        } else {
          yield { type: 'agent_message_chunk', text: 'downstream done' };
          yield { type: 'result', sessionId: 'sess-after' };
        }
      });

      await runWorkflow(
        'conv-same-prov-loop',
        {
          name: 'dag-same-provider-loop',
          nodes: [
            {
              id: 'work',
              kind: 'loop',
              loop: {
                fresh_context: false,
                prompt: 'Iterate until done.',
                until_bash: 'true',
                max_iterations: 3,
              },
            },
            {
              id: 'after',
              kind: 'agent',
              source: { kind: 'inline', prompt: 'Summarize' },
              depends_on: ['work'],
            },
          ],
        },
        makeWorkflowRun('same-provider-loop-run')
      );

      expect(mockSendQueryDag.mock.calls.length).toBe(2);
      expect(mockSendQueryDag.mock.calls[1][2]).toBe('loop-sess');
    });

    it('loop_group body: provider boundaries stay fresh within and across iterations', async () => {
      // Body: x (claude) -> y (codex), fresh_context: false. y emits DONE on iteration 2.
      // No call may ever receive a resume id: x->y is a provider boundary within the
      // iteration, and each cross-iteration handoff (y's codex cursor into x, x's claude
      // cursor into y) is a provider boundary too.
      let yCalls = 0;
      mockSendQueryDag.mockImplementation(async function* (prompt: string) {
        if (prompt.includes('analyze')) {
          yield { type: 'agent_message_chunk', text: 'analysis output' };
          yield { type: 'result', sessionId: 'sess-x' };
        } else {
          yCalls++;
          const content = yCalls === 1 ? 'not finished yet' : 'finished\nDONE';
          yield { type: 'agent_message_chunk', text: content };
          yield { type: 'result', sessionId: `sess-y-${yCalls}` };
        }
      });

      await runWorkflow(
        'conv-lg-prov',
        {
          name: 'lg-provider-boundary',
          nodes: [
            {
              id: 'fixer',
              kind: 'loop_group',
              loop_group: {
                until_bash: 'echo $y.output | grep -q DONE',
                max_iterations: 3,
                fresh_context: false,
                nodes: [
                  {
                    id: 'x',
                    kind: 'agent',
                    source: { kind: 'inline', prompt: 'analyze the failure' },
                    depends_on: [],
                  },
                  {
                    id: 'y',
                    kind: 'agent',
                    source: { kind: 'inline', prompt: 'apply the fix, emit DONE when green' },
                    depends_on: ['x'],
                    provider: 'codex',
                  },
                ],
              },
              depends_on: [],
            },
          ],
        },
        makeWorkflowRun('lg-provider-boundary')
      );

      // 2 iterations x 2 body nodes = 4 calls, every one fresh.
      expect(mockSendQueryDag.mock.calls.length).toBe(4);
      for (const call of mockSendQueryDag.mock.calls) {
        expect(call[2]).toBeUndefined();
      }
    });

    it('loop_group body: same-provider chain still threads within and across iterations', async () => {
      // Body: x -> y, both claude, fresh_context: false. Threading expectations:
      // iter1: x fresh, y resumes x's session; iter2 seeds y's iter-1 session into x,
      // then y resumes x's iter-2 session.
      let yCalls = 0;
      mockSendQueryDag.mockImplementation(async function* (prompt: string) {
        if (prompt.includes('analyze')) {
          yield { type: 'agent_message_chunk', text: 'analysis output' };
          yield { type: 'result', sessionId: `sess-x-${String(yCalls + 1)}` };
        } else {
          yCalls++;
          const content = yCalls === 1 ? 'not finished yet' : 'finished\nDONE';
          yield { type: 'agent_message_chunk', text: content };
          yield { type: 'result', sessionId: `sess-y-${yCalls}` };
        }
      });

      await runWorkflow(
        'conv-lg-same',
        {
          name: 'lg-same-provider',
          nodes: [
            {
              id: 'fixer',
              kind: 'loop_group',
              loop_group: {
                until_bash: 'echo $y.output | grep -q DONE',
                max_iterations: 3,
                fresh_context: false,
                nodes: [
                  {
                    id: 'x',
                    kind: 'agent',
                    source: { kind: 'inline', prompt: 'analyze the failure' },
                    depends_on: [],
                  },
                  {
                    id: 'y',
                    kind: 'agent',
                    source: { kind: 'inline', prompt: 'apply the fix, emit DONE when green' },
                    depends_on: ['x'],
                  },
                ],
              },
              depends_on: [],
            },
          ],
        },
        makeWorkflowRun('lg-same-provider')
      );

      expect(mockSendQueryDag.mock.calls.length).toBe(4);
      const resumeIds = mockSendQueryDag.mock.calls.map(call => call[2]);
      // iter1: x fresh, y resumes x. iter2: x resumes y's iter-1 session, y resumes x's.
      expect(resumeIds[0]).toBeUndefined();
      expect(resumeIds[1]).toBe('sess-x-1');
      expect(resumeIds[2]).toBe('sess-y-1');
      expect(resumeIds[3]).toBe('sess-x-2');
    });

    it('interactive loop_group resume without a provider tag (legacy pause) restores fresh', async () => {
      // A run paused BEFORE the provider tag existed has approval metadata with a bare
      // sessionId. Restoring it untagged could thread the session into a different
      // provider, so the resume starts fresh instead (safe degradation).
      mockSendQueryDag.mockImplementation(async function* () {
        yield { type: 'agent_message_chunk', text: 'resumed and finished\nDONE' };
        yield { type: 'result', sessionId: 'legacy-resume-sess' };
      });

      await runWorkflow(
        'conv-lg-legacy',
        {
          name: 'lg-legacy-resume',
          nodes: [
            {
              id: 'refine',
              kind: 'loop_group',
              loop_group: {
                until_bash: 'true',
                max_iterations: 5,
                fresh_context: false,
                interactive: true,
                gate_message: 'Review.',
                nodes: [
                  {
                    id: 'work',
                    kind: 'agent',
                    source: { kind: 'inline', prompt: 'Refine the draft.' },
                    depends_on: [],
                  },
                ],
              },
              depends_on: [],
            },
          ],
        },
        makeWorkflowRun('lg-legacy-resume', {
          metadata: {
            approval: {
              type: 'interactive_loop',
              nodeId: 'refine',
              iteration: 1,
              sessionId: 'pre-tag-sess-1', // no sessionProvider — legacy pause
              message: 'Review.',
            },
            loop_user_input: 'continue',
          },
        })
      );

      expect(mockSendQueryDag.mock.calls.length).toBe(1);
      // The untagged pre-pause session is NOT restored.
      expect(mockSendQueryDag.mock.calls[0][2]).toBeUndefined();
    });

    it('interactive loop_group gate with no live cursor pauses with EXPLICIT null session fields', async () => {
      // Body tail is a PARALLEL layer (two sibling nodes, nothing downstream), which
      // resets the sequential cursor before the gate. The pause payload states
      // sessionId/sessionProvider as explicit nulls rather than omitting them, so the
      // stored gate record says outright that this gate had no cursor. Readers accept
      // either shape (dag-executor restores only on `typeof … === 'string'`); this
      // pins the payload the gate writes, not a distinction the resume path makes.
      mockSendQueryDag.mockImplementation(async function* () {
        yield { type: 'agent_message_chunk', text: 'checked, not done yet' };
        yield { type: 'result', sessionId: 'parallel-tail-sess' };
      });

      const mockDeps = await runWorkflow(
        'conv-lg-nullpause',
        {
          name: 'lg-null-pause',
          nodes: [
            {
              id: 'refine',
              kind: 'loop_group',
              loop_group: {
                until_bash: 'false',
                max_iterations: 5,
                fresh_context: false,
                interactive: true,
                gate_message: 'Review.',
                nodes: [
                  {
                    id: 'lint',
                    kind: 'agent',
                    source: { kind: 'inline', prompt: 'run lint checks' },
                    depends_on: [],
                  },
                  {
                    id: 'test',
                    kind: 'agent',
                    source: { kind: 'inline', prompt: 'run test checks' },
                    depends_on: [],
                  },
                ],
              },
              depends_on: [],
            },
          ],
        },
        makeWorkflowRun('lg-null-pause')
      );

      const pauseCalls = (
        mockDeps.store.pauseWorkflowRun as Mock<IWorkflowStore['pauseWorkflowRun']>
      ).mock.calls;
      expect(pauseCalls.length).toBe(1);
      const pauseCtx = pauseCalls[0][1];
      // Keys present with explicit null — NOT omitted, NOT a live session pair.
      expect('sessionId' in pauseCtx).toBe(true);
      expect('sessionProvider' in pauseCtx).toBe(true);
      expect(pauseCtx.sessionId).toBeNull();
      expect(pauseCtx.sessionProvider).toBeNull();
    });
  });
  describe('executeDagWorkflow -- a named resume across resolved providers', () => {
    let testDir: string;

    beforeEach(async () => {
      testDir = join(
        tmpdir(),
        `dag-resume-pair-${Date.now()}-${Math.random().toString(36).slice(2)}`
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
      mockSendQueryDag.mockImplementation(async function* (prompt, _cwd, resumeSessionId) {
        yield { type: 'agent_message_chunk', text: `done ${prompt}` };
        yield {
          type: 'result',
          sessionId: `session-${prompt}`,
          ...(resumeSessionId !== undefined ? { resumed: true } : {}),
        };
      });
    });

    afterEach(async () => {
      await removeTempTree(testDir);
    });

    /**
     * Run `a` then `b`, which resumes `a`, under an install whose `large` tier names
     * `largeProvider`, and return the run's store.
     */
    async function runPair(
      a: Partial<DagNode>,
      b: Partial<DagNode>,
      largeProvider: string,
      extra: Pick<
        ExecuteDagWorkflowOptions,
        'config' | 'priorCompletedNodes' | 'priorNodeSessions'
      > = { config: minimalConfig }
    ): Promise<MockWorkflowStore> {
      const largeModel = largeProvider === 'codex' ? 'gpt-5.1' : 'sonnet';
      const store = createMockStore();
      await executeDagWorkflow(
        dagOptions({
          deps: createMockDeps(store),
          cwd: testDir,
          aiProfile: buildAiProfile('claude', {
            repoTiers: { large: { provider: largeProvider, model: largeModel } },
          }),
          ...extra,
          workflow: {
            name: 'resume-pair',
            nodes: [
              { id: 'a', kind: 'agent', source: { kind: 'inline', prompt: 'a' }, ...a } as DagNode,
              {
                id: 'b',
                kind: 'agent',
                source: { kind: 'inline', prompt: 'b' },
                depends_on: ['a'],
                context: { resume: 'a' },
                ...b,
              } as DagNode,
            ],
          },
          workflowRun: makeWorkflowRun('resume-pair-run'),
        })
      );
      return store;
    }

    /** Each provider call by prompt: the session it resumed, and whether it forked it. */
    function providerCalls(): Record<string, { resumed?: string; fork?: boolean }> {
      return Object.fromEntries(
        mockSendQueryDag.mock.calls.map(([prompt, , resumeSessionId, options]) => [
          prompt,
          resumeSessionId === undefined
            ? {}
            : { resumed: resumeSessionId, fork: options?.forkSession },
        ])
      );
    }

    it('refuses the run before the source runs when a tier moves the source to another provider', async () => {
      await expect(runPair({ model: 'large' }, {}, 'codex')).rejects.toThrow(
        namedResumeProblem('b', "'a'", 'codex', 'claude', mockClaudeCapabilities())
      );
      expect(mockSendQueryDag).not.toHaveBeenCalled();
    });

    it('runs a declared mismatch the tier resolves to one provider, and the consumer forks the source', async () => {
      const store = await runPair(
        { provider: 'codex', model: 'large' },
        { provider: 'claude' },
        'claude'
      );

      expect(providerCalls()).toEqual({ a: {}, b: { resumed: 'session-a', fork: true } });
      expect(store.failWorkflowRun).not.toHaveBeenCalled();
    });

    it("runs a pair an assistant's default model resolves to one provider", async () => {
      const store = await runPair({ provider: 'codex' }, {}, 'claude', {
        config: { ...minimalConfig, assistants: { claude: {}, codex: { model: 'large' } } },
      });

      expect(providerCalls()).toEqual({ a: {}, b: { resumed: 'session-a', fork: true } });
      expect(store.failWorkflowRun).not.toHaveBeenCalled();
    });

    /** An earlier pass that completed each node on the provider its session was recorded on. */
    function priorPass(
      sessions: Record<string, string>
    ): Pick<ExecuteDagWorkflowOptions, 'config' | 'priorCompletedNodes' | 'priorNodeSessions'> {
      return {
        config: minimalConfig,
        priorCompletedNodes: new Map(
          Object.keys(sessions).map(id => [id, { output: `prior ${id}` }])
        ),
        priorNodeSessions: Object.entries(sessions).map(([id, provider]) => ({
          workflow_run_id: 'resume-pair-run',
          node_id: id,
          provider,
          provider_session_id: `session-${id}-prior`,
          created_at: '2026-12-08T00:00:00Z',
          updated_at: '2026-12-08T00:00:00Z',
        })),
      };
    }

    it('continues a run whose completed source ran on the consumer provider, though config now moves it', async () => {
      const store = await runPair({ model: 'large' }, {}, 'codex', priorPass({ a: 'claude' }));

      expect(providerCalls()).toEqual({ b: { resumed: 'session-a-prior', fork: true } });
      expect(store.failWorkflowRun).not.toHaveBeenCalled();
    });

    it('continues a run whose completed Claude source names skills, though config now moves it to Codex', async () => {
      const store = await runPair(
        { model: 'large', skills: ['review'] },
        {},
        'codex',
        priorPass({ a: 'claude' })
      );

      expect(providerCalls()).toEqual({ b: { resumed: 'session-a-prior', fork: true } });
      expect(store.failWorkflowRun).not.toHaveBeenCalled();
    });

    it('continues a run whose recorded source may run again behind an always_run node that repeats its value', async () => {
      const prior = priorPass({ a: 'claude' });
      const store = createMockStore();
      await executeDagWorkflow(
        dagOptions({
          deps: createMockDeps(store),
          cwd: testDir,
          aiProfile: buildAiProfile('claude', {
            repoTiers: { large: { provider: 'codex', model: 'gpt-5.1' } },
          }),
          config: minimalConfig,
          priorCompletedNodes: new Map([
            ...(prior.priorCompletedNodes ?? []),
            ['up', { output: 'same' }],
          ]),
          priorNodeSessions: prior.priorNodeSessions,
          workflow: {
            name: 'resume-pair',
            nodes: [
              { id: 'up', kind: 'exec', runtime: 'sh', script: 'printf same', always_run: true },
              {
                id: 'a',
                kind: 'agent',
                source: { kind: 'inline', prompt: 'a' },
                depends_on: ['up'],
                model: 'large',
              },
              {
                id: 'b',
                kind: 'agent',
                source: { kind: 'inline', prompt: 'b' },
                depends_on: ['a'],
                context: { resume: 'a' },
              },
            ] as DagNode[],
          },
          workflowRun: makeWorkflowRun('resume-pair-run'),
        })
      );

      expect(providerCalls()).toEqual({ b: { resumed: 'session-a-prior', fork: true } });
      expect(store.failWorkflowRun).not.toHaveBeenCalled();
    });

    it.each([
      ['a pending consumer', {}, { a: 'codex' }],
      ['a completed always_run consumer', { always_run: true }, { a: 'codex', b: 'codex' }],
    ] as const)(
      'refuses a continued run before any node runs when %s cannot fork the recorded source',
      async (_case, b, sessions) => {
        await expect(runPair({ model: 'large' }, b, 'codex', priorPass(sessions))).rejects.toThrow(
          namedResumeProblem('b', "'a'", 'codex', 'claude', mockClaudeCapabilities())
        );
        expect(mockSendQueryDag).not.toHaveBeenCalled();
      }
    );
  });
}
