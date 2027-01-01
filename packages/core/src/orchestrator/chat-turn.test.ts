// @archon-test-isolated
/** Covers chat-turn.ts, mostly through `handleMessage`; shared mocks live in `../test/orchestrator-agent-harness`. */
import { unusedOperatorDeps } from '../test/operator-deps';
import { mock, describe, test, expect, beforeEach } from 'bun:test';
import { makeTestWorkflowWithSource } from '@archon/workflows/test-utils';
import type { IPlatformAdapter } from '../types';
import {
  makeConfig,
  makeCodebase,
  makeConversation,
  makeMessage,
  makeNamedCodebase,
  makePlatform,
  makeSession,
  mockAddMessage,
  mockCaptureChatTurn,
  mockDiscoverWorkflowsWithConfig,
  mockGetActiveSession,
  mockGetCodebase,
  mockGetCodebaseEnvVars,
  mockGetOrCreateConversation,
  mockGetPausedWorkflowRun,
  mockGetRecentWorkflowResultMessages,
  mockHandleCommand,
  mockListCodebaseClaims,
  mockLoadConfig,
  mockLogger,
  mockSelectConversationProject,
  mockSendQuery,
  mockTouchConversation,
  mockTransitionSession,
  mockUpdateConversation,
  mockUpdateSession,
  operator,
} from '../test/orchestrator-agent-harness';
import { startOperatorDeps } from '../test/start-operator-deps';
import { reportChatTurn, type ChatTurn } from './chat-turn';
import { addResultUsage, type ProviderChunk, type TokenUsage } from '@archon/provider-contract';
import { chatTurnEventProperties } from '@archon/paths/telemetry-events';
import { handleMessage } from './orchestrator-agent';

// ─── Stale session ID clearing on error_during_execution ────────────────────

/** Reset the mocks a plain, unscoped chat turn touches. */
function resetPlainTurnMocks(): void {
  mockCaptureChatTurn.mockClear();
  mockUpdateSession.mockClear();
  mockTransitionSession.mockClear();
  mockGetOrCreateConversation.mockReset();
  mockGetCodebase.mockReset();
  mockSendQuery.mockReset();
  mockLogger.warn.mockClear();
  mockGetRecentWorkflowResultMessages.mockReset();
  mockGetRecentWorkflowResultMessages.mockImplementation(() => Promise.resolve([]));
  mockDiscoverWorkflowsWithConfig.mockReset();
  mockDiscoverWorkflowsWithConfig.mockImplementation(() =>
    Promise.resolve({ workflows: [], errors: [] })
  );
  mockGetOrCreateConversation.mockImplementation(() => Promise.resolve(makeConversation()));
  mockGetCodebase.mockImplementation(() => Promise.resolve(null));
  mockListCodebaseClaims.mockReset();
  mockListCodebaseClaims.mockImplementation(() => Promise.resolve([]));
}

describe('stale session ID clearing on error_during_execution', () => {
  beforeEach(resetPlainTurnMocks);

  for (const mode of ['stream', 'batch'] as const) {
    for (const status of ['failed', 'cancelled'] as const) {
      test(`${mode}: reports an unanswered ${status} tool without leaking output`, async () => {
        mockCaptureChatTurn.mockClear();
        mockSendQuery.mockImplementationOnce(async function* () {
          yield { type: 'agent_message_chunk', text: 'Starting the action.' };
          yield {
            type: 'tool_call_update',
            toolCallId: 'shell',
            status,
            output: 'private tool output',
          };
          yield { type: 'result', cost: 0.1, tokens: { input: 100, output: 10 } };
          yield { type: 'result', cost: 0.2, tokens: { input: 200, output: 20 } };
        });
        const platform = {
          ...makePlatform(),
          sendResultFooter: mock<NonNullable<IPlatformAdapter['sendResultFooter']>>(() =>
            Promise.resolve()
          ),
        };
        (platform.getStreamingMode as ReturnType<typeof mock>).mockReturnValue(mode);
        await handleMessage(platform, 'conv-1', 'launch the workflow', {
          operatorDeps: unusedOperatorDeps,
          actor: operator,
        });
        expect(platform.sendMessage).toHaveBeenCalledWith(
          'conv-1',
          expect.stringContaining('A tool failed or was cancelled')
        );
        expect(
          JSON.stringify((platform.sendMessage as ReturnType<typeof mock>).mock.calls)
        ).not.toContain('private tool output');
        expect(mockCaptureChatTurn).toHaveBeenCalledWith(
          expect.objectContaining({ outcome: 'failed', tokensIn: 300, tokensOut: 30 })
        );
        expect(mockCaptureChatTurn).toHaveBeenCalledTimes(1);
        expect(mockCaptureChatTurn.mock.calls[0]?.[0]?.costUsd).toBeCloseTo(0.3);
        const footer = platform.sendResultFooter.mock.calls[0]?.[1];
        expect(footer?.cost).toBeCloseTo(0.3);
        expect(footer?.tokens).toMatchObject({ input: 300, output: 30 });
      });

      test(`${mode}: assistant recovery takes precedence over a ${status} tool`, async () => {
        mockCaptureChatTurn.mockClear();
        mockSendQuery.mockImplementationOnce(async function* () {
          yield { type: 'tool_call_update', toolCallId: 'shell', status };
          yield {
            type: 'agent_message_chunk',
            text: 'The launch failed; please correct the workflow input.',
          };
        });
        const platform = makePlatform();
        (platform.getStreamingMode as ReturnType<typeof mock>).mockReturnValue(mode);
        await handleMessage(platform, 'conv-1', 'launch the workflow', {
          operatorDeps: unusedOperatorDeps,
          actor: operator,
        });
        expect(platform.sendMessage).toHaveBeenCalledWith(
          'conv-1',
          'The launch failed; please correct the workflow input.'
        );
        expect(mockCaptureChatTurn).toHaveBeenCalledWith(
          expect.objectContaining({ outcome: 'completed' })
        );
      });
    }
  }

  test.each(['stream', 'batch'] as const)(
    '%s mode: clears session ID on error_during_execution without a retry',
    async mode => {
      mockSendQuery.mockImplementationOnce(async function* () {
        yield {
          type: 'result',
          isError: true,
          errorSubtype: 'error_during_execution',
          sessionId: 'stale-session-id',
        };
      });
      mockTransitionSession.mockResolvedValueOnce(
        makeSession({ id: 'session-1', assistant_session_id: 'stale-session-id' })
      );
      const platform = makePlatform();
      (platform.getStreamingMode as ReturnType<typeof mock>).mockReturnValue(mode);
      await handleMessage(platform, 'conv-1', 'hello', {
        operatorDeps: unusedOperatorDeps,
        actor: operator,
      });

      expect(mockUpdateSession).toHaveBeenCalledWith('session-1', null);
      // An error the provider did not confirm as a missing session is not retried.
      expect(mockSendQuery).toHaveBeenCalledTimes(1);
    }
  );

  const staleRejection = {
    type: 'result',
    isError: true,
    errorSubtype: 'error_during_execution',
    failure: { class: 'unknown', evidence: 'error_during_execution: evidence' },
    sessionId: 'stale-session-id',
    sessionNotFound: true,
  } as const;
  async function staleTurn(
    mode: 'stream' | 'batch',
    setup?: (platform: IPlatformAdapter) => void
  ): Promise<IPlatformAdapter> {
    mockCaptureChatTurn.mockClear();
    mockTransitionSession.mockResolvedValueOnce(
      makeSession({ id: 'session-1', assistant_session_id: 'stale-session-id' })
    );
    const platform = makePlatform();
    (platform.getStreamingMode as ReturnType<typeof mock>).mockReturnValue(mode);
    setup?.(platform);
    await handleMessage(platform, 'conv-1', 'hello', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });
    return platform;
  }
  const resumeArgs = (): unknown[] => mockSendQuery.mock.calls.map(call => call[2]);
  const errorReported = (): boolean =>
    mockLogger.warn.mock.calls.some(call => call[1] === 'ai_result_error');

  test.each(['stream', 'batch'] as const)(
    '%s mode: a stale resume completes the turn on a fresh session',
    async mode => {
      mockSendQuery
        .mockImplementationOnce(async function* () {
          yield staleRejection;
        })
        .mockImplementationOnce(async function* () {
          yield { type: 'agent_message_chunk', text: 'Fresh reply.' };
          yield { type: 'result', sessionId: 'fresh-id' };
        });
      const platform = await staleTurn(mode);

      expect(resumeArgs()).toEqual(['stale-session-id', undefined]);
      const updates = mockUpdateSession.mock.calls.map(call => call[1]);
      expect(updates.indexOf(null)).toBeGreaterThanOrEqual(0);
      expect(updates.indexOf(null)).toBeLessThan(updates.indexOf('fresh-id'));
      expect(platform.sendMessage).toHaveBeenCalledWith(
        'conv-1',
        expect.stringContaining('could not be resumed')
      );
      expect(platform.sendMessage).toHaveBeenCalledWith('conv-1', 'Fresh reply.');
      expect(mockCaptureChatTurn).toHaveBeenCalledWith(
        expect.objectContaining({ outcome: 'completed' })
      );
      expect(errorReported()).toBe(false);
    }
  );

  test('a failed fresh-session notice does not stop the retry', async () => {
    mockSendQuery
      .mockImplementationOnce(async function* () {
        yield staleRejection;
      })
      .mockImplementationOnce(async function* () {
        yield { type: 'agent_message_chunk', text: 'Fresh reply.' };
        yield { type: 'result', sessionId: 'fresh-id' };
      });
    const platform = await staleTurn('stream', p => {
      (p.sendMessage as ReturnType<typeof mock>).mockRejectedValueOnce(new Error('transport down'));
    });

    expect(resumeArgs()).toEqual(['stale-session-id', undefined]);
    expect(platform.sendMessage).toHaveBeenCalledWith('conv-1', 'Fresh reply.');
    expect(mockCaptureChatTurn).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: 'completed' })
    );
  });

  test.each(['stream', 'batch'] as const)(
    '%s mode: a stale rejection after output fails without a retry',
    async mode => {
      mockSendQuery.mockImplementationOnce(async function* () {
        yield { type: 'agent_message_chunk', text: 'Partial.' };
        yield staleRejection;
      });
      await staleTurn(mode);
      expect(resumeArgs()).toEqual(['stale-session-id']);
      expect(mockCaptureChatTurn).toHaveBeenCalledWith(
        expect.objectContaining({ outcome: 'failed' })
      );
    }
  );

  test.each(['stream', 'batch'] as const)(
    '%s mode: a second stale rejection fails without another retry',
    async mode => {
      mockSendQuery.mockImplementation(async function* () {
        yield staleRejection;
      });
      await staleTurn(mode);
      expect(resumeArgs()).toEqual(['stale-session-id', undefined]);
      expect(mockCaptureChatTurn).toHaveBeenCalledWith(
        expect.objectContaining({ outcome: 'failed' })
      );
      expect(errorReported()).toBe(true);
    }
  );

  test.each(['stream', 'batch'] as const)(
    '%s mode: a typed failure picks the advice from its class, not its words',
    async mode => {
      // The evidence reads like a usage limit; the provider classified an auth failure.
      mockSendQuery.mockImplementationOnce(async function* () {
        yield {
          type: 'result',
          isError: true,
          errors: ['usage limit reached · resets 4pm'],
          failure: { class: 'auth', evidence: 'usage limit reached · resets 4pm' },
        };
      });
      mockTransitionSession.mockResolvedValueOnce(
        makeSession({ id: 'session-1', assistant_session_id: null })
      );

      const platform = makePlatform();
      (platform.getStreamingMode as ReturnType<typeof mock>).mockReturnValue(mode);
      await handleMessage(platform, 'conv-1', 'hello', {
        operatorDeps: unusedOperatorDeps,
        actor: operator,
      });

      const sentMessages = (platform.sendMessage as ReturnType<typeof mock>).mock.calls.map(
        (c: unknown[]) => c[1] as string
      );
      expect(
        sentMessages.some(m => m.startsWith('⚠️ The AI provider rejected its credentials'))
      ).toBe(true);
      expect(sentMessages.some(m => m.includes('AI usage limit reached'))).toBe(false);
    }
  );

  test("a failed turn shows the vendor's words, whatever they are", async () => {
    mockSendQuery.mockImplementationOnce(async function* () {
      yield {
        type: 'result',
        isError: true,
        failure: { class: 'unknown', evidence: 'max output tokens exceeded' },
      };
    });
    const platform = makePlatform();
    await handleMessage(platform, 'conv-1', 'hello', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });
    expect(platform.sendMessage).toHaveBeenCalledTimes(1);
    expect(platform.sendMessage.mock.calls[0]?.[1]).toStartWith(
      '⚠️ AI error: max output tokens exceeded. '
    );
  });

  // A provider names its session before its result, so a turn stopped before any result
  // still leaves the conversation resumable.
  async function announcedTurn(
    mode: 'stream' | 'batch',
    stream: () => AsyncGenerator<ProviderChunk>
  ): Promise<unknown[]> {
    mockSendQuery.mockImplementationOnce(stream);
    mockTransitionSession.mockResolvedValueOnce(
      makeSession({ id: 'session-1', assistant_session_id: null })
    );
    const platform = makePlatform();
    (platform.getStreamingMode as ReturnType<typeof mock>).mockReturnValue(mode);
    await handleMessage(platform, 'conv-1', 'hello', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    }).catch(() => undefined);
    return mockUpdateSession.mock.calls.map(call => call[1]);
  }

  test.each(['stream', 'batch'] as const)(
    '%s mode: a turn stopped before its result keeps the announced session',
    async mode => {
      const thrown = await announcedTurn(mode, async function* () {
        yield { type: 'session', sessionId: 'early-id' };
        yield { type: 'agent_message_chunk', text: 'Partial.' };
        throw new Error('Query aborted');
      });
      expect(thrown).toEqual(['early-id']);
      mockUpdateSession.mockClear();
      const ended = await announcedTurn(mode, async function* () {
        yield { type: 'session', sessionId: 'early-id' };
        yield { type: 'agent_message_chunk', text: 'Partial.' };
      });
      expect(ended.at(-1)).toBe('early-id');
    }
  );

  test.each(['stream', 'batch'] as const)(
    "%s mode: the result's session wins over the announced one",
    async mode => {
      const updates = await announcedTurn(mode, async function* () {
        yield { type: 'session', sessionId: 'early-id' };
        yield { type: 'agent_message_chunk', text: 'Reply.' };
        yield { type: 'result', sessionId: 'result-id' };
      });
      expect(updates.at(-1)).toBe('result-id');
      mockUpdateSession.mockClear();
      const cleared = await announcedTurn(mode, async function* () {
        yield { type: 'session', sessionId: 'early-id' };
        yield { type: 'result', isError: true, errorSubtype: 'error_during_execution' };
      });
      expect(cleared.at(-1)).toBeNull();
    }
  );

  test('a stale resume that announces its session first is still retried fresh', async () => {
    mockSendQuery
      .mockImplementationOnce(async function* () {
        yield { type: 'session', sessionId: 'stale-session-id' };
        yield staleRejection;
      })
      .mockImplementationOnce(async function* () {
        yield { type: 'session', sessionId: 'fresh-id' };
        yield { type: 'agent_message_chunk', text: 'Fresh reply.' };
        yield { type: 'result', sessionId: 'fresh-id' };
      });
    await staleTurn('stream');

    expect(resumeArgs()).toEqual(['stale-session-id', undefined]);
    const updates = mockUpdateSession.mock.calls.map(call => call[1]);
    expect(updates.lastIndexOf('stale-session-id')).toBeLessThan(updates.indexOf(null));
    expect(updates.at(-1)).toBe('fresh-id');
  });

  test('does NOT surface error when a provider forwards raw SDK pair (defense-in-depth)', async () => {
    // Defense-in-depth: a third-party IAgentProvider that does not normalise
    // the SDK's stop_sequence-success pattern would yield isError: true +
    // errorSubtype: 'success'. The orchestrator guard must skip the error
    // path on subtype === 'success' so a non-Claude provider can't surface a
    // spurious error to the user via direct chat.
    mockSendQuery.mockImplementationOnce(async function* () {
      yield { type: 'agent_message_chunk', text: 'classified' };
      yield {
        type: 'result',
        sessionId: 'sid-ok',
        isError: true,
        errorSubtype: 'success',
        stopReason: 'end_turn',
      };
    });
    mockTransitionSession.mockResolvedValueOnce(
      makeSession({
        id: 'session-1',
        assistant_session_id: null,
      })
    );

    const platform = makePlatform();
    (platform.getStreamingMode as ReturnType<typeof mock>).mockReturnValue('stream');
    await handleMessage(platform, 'conv-1', 'hello', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });

    expect(mockUpdateSession).toHaveBeenCalledWith('session-1', 'sid-ok');
    const sentMessages = (platform.sendMessage as ReturnType<typeof mock>).mock.calls.map(
      (c: unknown[]) => c[1] as string
    );
    expect(sentMessages.some((m: string) => m.toLowerCase().includes('error'))).toBe(false);
  });
});

// ─── A refusal for a call the turn never started ──────────────────────────────

describe('a refusal for a call the turn never started', () => {
  beforeEach(resetPlainTurnMocks);

  for (const mode of ['stream', 'batch'] as const) {
    test(`${mode}: a late refusal after a successful answer still sends the answer`, async () => {
      mockSendQuery.mockImplementationOnce(async function* () {
        yield { type: 'agent_message_chunk', text: 'The background command was declined.' };
        yield { type: 'result', cost: 0.1, tokens: { input: 100, output: 10 } };
        yield {
          type: 'tool_call_update',
          toolCallId: 'background-shell',
          status: 'failed',
          refused: true,
          output: 'declined by the operator',
        };
      });
      const platform = makePlatform();
      (platform.getStreamingMode as ReturnType<typeof mock>).mockReturnValue(mode);
      await handleMessage(platform, 'conv-1', 'launch the workflow', {
        operatorDeps: unusedOperatorDeps,
        actor: operator,
      });

      expect(platform.sendMessage).toHaveBeenCalledWith(
        'conv-1',
        expect.stringContaining('The background command was declined.')
      );
      expect(platform.sendMessage).not.toHaveBeenCalledWith(
        'conv-1',
        expect.stringContaining('A tool failed or was cancelled')
      );
      expect(mockCaptureChatTurn).toHaveBeenCalledWith(
        expect.objectContaining({ outcome: 'completed' })
      );
    });

    test(`${mode}: a refusal for a call the turn started still reports the tool failure`, async () => {
      mockSendQuery.mockImplementationOnce(async function* () {
        yield { type: 'tool_call', toolCallId: 'shell', name: 'Bash', rawInput: { command: 'ls' } };
        yield {
          type: 'tool_call_update',
          toolCallId: 'shell',
          status: 'failed',
          refused: true,
          output: 'denied',
        };
      });
      const platform = makePlatform();
      (platform.getStreamingMode as ReturnType<typeof mock>).mockReturnValue(mode);
      await handleMessage(platform, 'conv-1', 'launch the workflow', {
        operatorDeps: unusedOperatorDeps,
        actor: operator,
      });

      expect(platform.sendMessage).toHaveBeenCalledWith(
        'conv-1',
        expect.stringContaining('A tool failed or was cancelled')
      );
    });
  }
});

// ─── Assistant prose has no side effects ───────────────────────────────────────

describe('assistant command examples are ordinary text', () => {
  beforeEach(() => {
    mockSendQuery.mockReset();
    mockGetOrCreateConversation.mockReset();
    mockGetOrCreateConversation.mockImplementation(() => Promise.resolve(makeConversation()));
    mockGetCodebase.mockReset();
    mockListCodebaseClaims.mockReset();
    mockListCodebaseClaims.mockImplementation(() => Promise.resolve([]));
    mockDiscoverWorkflowsWithConfig.mockReset();
    mockDiscoverWorkflowsWithConfig.mockImplementation(() =>
      Promise.resolve({ workflows: [], errors: [] })
    );
    mockTransitionSession.mockClear();
    mockGetRecentWorkflowResultMessages.mockReset();
    mockGetRecentWorkflowResultMessages.mockImplementation(() => Promise.resolve([]));
    mockLoadConfig.mockReset();
    mockLoadConfig.mockImplementation(() => Promise.resolve(makeConfig()));
    mockGetPausedWorkflowRun.mockReset();
    mockGetPausedWorkflowRun.mockImplementation(() => Promise.resolve(null));
  });

  for (const nativeTools of [false, true]) {
    for (const mode of ['stream', 'batch'] as const) {
      test(`harmless command prose: ${mode}, nativeTools=${nativeTools}`, async () => {
        const providers = await import('@archon/providers');
        const caps = providers.getProviderCapabilities as ReturnType<typeof mock>;
        const baseline = caps();
        caps.mockReturnValue({ ...baseline, nativeTools });
        const codebase = makeNamedCodebase('my-project');
        mockListCodebaseClaims.mockResolvedValue([codebase]);
        mockDiscoverWorkflowsWithConfig.mockResolvedValue({
          workflows: [makeTestWorkflowWithSource({ name: 'assist' })],
          errors: [],
        });
        mockCaptureChatTurn.mockClear();
        mockSelectConversationProject.mockClear();
        mockUpdateSession.mockClear();
        const chunks = [
          'Example:\n/invoke-work',
          String.raw`flow assist --project my-project --prompt "Fix the \"login\" bug"` + '\n',
          '/setproject "demo project"\n',
          'Following answer.',
        ];
        mockSendQuery.mockImplementationOnce(async function* () {
          for (const text of chunks)
            yield { type: 'agent_message_chunk', text, continuesPreviousBlock: true };
          yield {
            type: 'tool_call',
            toolCallId: 'example',
            name: 'Bash',
            rawInput: { command: 'pwd' },
          };
          yield {
            type: 'tool_call_update',
            toolCallId: 'example',
            status: 'completed',
            output: 'done',
          };
          yield { type: 'warning', code: 'test_warning', message: 'Provider warning' };
          yield { type: 'result', sessionId: 'example-session' };
        });
        const platform = {
          ...makePlatform(),
          sendStructuredEvent: mock<NonNullable<IPlatformAdapter['sendStructuredEvent']>>(
            async () => {}
          ),
        };
        platform.getStreamingMode.mockReturnValue(mode);
        const start = startOperatorDeps(makeCodebase(), makeConversation());
        try {
          await handleMessage(platform, 'conv-1', 'Explain these commands', {
            operatorDeps: start.deps,
            actor: operator,
          });
          const output = (platform.sendMessage as ReturnType<typeof mock>).mock.calls
            .map(c => c[1])
            .join('');
          expect(output).toContain(chunks.join(''));
          expect(output).toContain('Provider warning');
          expect(start.written).toHaveLength(0);
          expect(mockSelectConversationProject).not.toHaveBeenCalled();
          if (mode === 'stream') {
            expect(output).toContain('Bash');
            expect(platform.sendStructuredEvent.mock.calls.map(c => c[1].type)).toEqual([
              'tool_call',
              'tool_call_update',
              'result',
            ]);
          }
          expect(mockUpdateSession).toHaveBeenCalledWith('session-1', 'example-session');
          expect(mockCaptureChatTurn).toHaveBeenCalledWith(
            expect.objectContaining({ outcome: 'completed' })
          );
        } finally {
          caps.mockReturnValue(baseline);
        }
      });
    }
  }
});

// ─── Chat turn telemetry (PR #1944 review T2) ────────────────────────────────

describe('chat turn telemetry', () => {
  beforeEach(() => {
    mockCaptureChatTurn.mockClear();
    mockGetOrCreateConversation.mockReset();
    mockGetOrCreateConversation.mockImplementation(() => Promise.resolve(makeConversation()));
    mockGetPausedWorkflowRun.mockReset();
    mockGetPausedWorkflowRun.mockImplementation(() => Promise.resolve(null));
    mockGetCodebase.mockReset();
    mockGetCodebase.mockImplementation(() => Promise.resolve(null));
    mockListCodebaseClaims.mockReset();
    mockListCodebaseClaims.mockImplementation(() => Promise.resolve([]));
    mockDiscoverWorkflowsWithConfig.mockReset();
    mockDiscoverWorkflowsWithConfig.mockImplementation(() =>
      Promise.resolve({ workflows: [], errors: [] })
    );
    mockSendQuery.mockClear();
    mockUpdateConversation.mockClear();
    // Restore the default plain-chat AI response
    mockSendQuery.mockImplementation(async function* () {
      yield { type: 'agent_message_chunk', text: 'test response' };
      yield { type: 'result', sessionId: 'session-1' };
    });
  });

  test.each([
    [19, 1],
    [20, 1],
    [19, 25],
  ])(
    'batch truncation keeps or drops a warning-split block whole with %i later blocks and %i fragments',
    async (count, fragments) => {
      const answers = Array.from({ length: count }, (_, i) => `Answer ${i + 1}`);
      mockSendQuery.mockImplementationOnce(async function* () {
        yield { type: 'agent_message_chunk', text: '🔍 Findings' };
        yield { type: 'warning', code: 'pi.extension_notify', message: 'Waiting' };
        for (let i = 0; i < fragments; i++) {
          yield { type: 'agent_message_chunk', text: ' and notes', continuesPreviousBlock: true };
        }
        for (const text of answers) yield { type: 'agent_message_chunk', text };
      });
      const platform = makePlatform();
      (platform.getStreamingMode as ReturnType<typeof mock>).mockReturnValue('batch');
      await handleMessage(platform, 'conv-1', 'hello', {
        operatorDeps: unusedOperatorDeps,
        actor: operator,
      });
      expect(platform.sendMessage).toHaveBeenNthCalledWith(1, 'conv-1', '⚠️ Waiting');
      // The block stays while fewer than 20 answers follow it; its fragments never stand alone.
      const block = '🔍 Findings' + ' and notes'.repeat(fragments);
      expect(platform.sendMessage).toHaveBeenLastCalledWith(
        'conv-1',
        (count < 20 ? [block, ...answers] : answers.slice(-20)).join('\n\n---\n\n')
      );
    }
  );

  test('captures exactly one completed chat turn for a plain conversation', async () => {
    mockGetOrCreateConversation.mockReturnValueOnce(
      Promise.resolve(makeConversation({ codebase_id: null }))
    );
    const platform = makePlatform();
    await handleMessage(platform, 'conv-1', 'hello there', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });

    expect(mockCaptureChatTurn).toHaveBeenCalledTimes(1);
    expect(mockCaptureChatTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        platform: 'web',
        provider: 'claude',
        outcome: 'completed',
        durationMs: expect.any(Number),
      })
    );
  });

  test.each(['batch', 'stream'] as const)(
    'sums cost and tokens over every result of a %s turn',
    async mode => {
      mockGetOrCreateConversation.mockReturnValueOnce(
        Promise.resolve(makeConversation({ codebase_id: null }))
      );
      mockSendQuery.mockImplementation(async function* () {
        yield { type: 'agent_message_chunk', text: 'answer' };
        yield { type: 'result', cost: 0.1, tokens: { input: 100, output: 10 } };
        yield { type: 'result', cost: 0.2, tokens: { input: 200, output: 20 } };
      });
      const platform = {
        ...makePlatform(),
        getStreamingMode: mock<IPlatformAdapter['getStreamingMode']>(() => mode),
        sendResultFooter: mock<NonNullable<IPlatformAdapter['sendResultFooter']>>(() =>
          Promise.resolve()
        ),
      };
      await handleMessage(platform, 'conv-1', 'hello', {
        operatorDeps: unusedOperatorDeps,
        actor: operator,
      });

      expect(mockCaptureChatTurn).toHaveBeenCalledTimes(1);
      const footer = platform.sendResultFooter.mock.calls[0]?.[1];
      expect(footer?.cost).toBeCloseTo(0.3);
      expect(footer?.tokens).toMatchObject({ input: 300, output: 30 });
      expect(mockCaptureChatTurn.mock.calls[0]?.[0]).toMatchObject({
        tokensIn: 300,
        tokensOut: 30,
      });
      expect(mockCaptureChatTurn.mock.calls[0]?.[0]?.costUsd).toBeCloseTo(0.3);
    }
  );

  test.each([
    { cost: 0, counted: 0 },
    { cost: -0.5, counted: undefined },
  ])(
    'a cost-only result of $cost reaches telemetry and the footer as $counted',
    async ({ cost, counted }) => {
      mockGetOrCreateConversation.mockReturnValueOnce(
        Promise.resolve(makeConversation({ codebase_id: null }))
      );
      mockSendQuery.mockImplementation(async function* () {
        yield { type: 'agent_message_chunk', text: 'answer' };
        yield { type: 'result', cost };
      });
      const platform = {
        ...makePlatform(),
        sendResultFooter: mock<NonNullable<IPlatformAdapter['sendResultFooter']>>(() =>
          Promise.resolve()
        ),
      };
      await handleMessage(platform, 'conv-1', 'hello', {
        operatorDeps: unusedOperatorDeps,
        actor: operator,
      });

      expect(mockCaptureChatTurn.mock.calls[0]?.[0]?.costUsd).toBe(counted);
      expect(platform.sendResultFooter.mock.calls[0]?.[1]?.cost).toBe(counted);
      expect(platform.sendResultFooter).toHaveBeenCalledTimes(counted === undefined ? 0 : 1);
    }
  );

  test('omits usage on the chat turn capture when the provider reports none', async () => {
    mockGetOrCreateConversation.mockReturnValueOnce(
      Promise.resolve(makeConversation({ codebase_id: null }))
    );
    const platform = makePlatform();
    await handleMessage(platform, 'conv-1', 'hello again', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });

    expect(mockCaptureChatTurn).toHaveBeenCalledTimes(1);
    const arg = mockCaptureChatTurn.mock.calls[0]?.[0];
    expect(arg?.costUsd).toBeUndefined();
    expect(arg?.tokensIn).toBeUndefined();
    expect(arg?.tokensOut).toBeUndefined();
  });

  for (const mode of ['stream', 'batch'] as const) {
    for (const exit of ['result', 'throw'] as const) {
      test.each(['known', 'unknown', 'none'] as const)(
        `${mode}: retains %s usage on a provider ${exit} failure`,
        async usage => {
          mockSendQuery.mockImplementation(async function* () {
            yield { type: 'agent_message_chunk', text: 'partial' };
            if (usage !== 'none') {
              yield { type: 'result', cost: 0.125, tokens: { input: 100, output: 10 } };
            }
            if (usage === 'unknown') yield { type: 'result', tokensUnknown: true };
            if (exit === 'throw') throw new Error('provider subprocess exited');
            yield { type: 'result', isError: true, errorSubtype: 'error_max_turns' };
          });
          const platform = makePlatform();
          platform.getStreamingMode.mockReturnValue(mode);
          await handleMessage(platform, 'conv-1', 'hello', {
            operatorDeps: unusedOperatorDeps,
            actor: operator,
          });

          expect(mockCaptureChatTurn).toHaveBeenCalledTimes(1);
          expect(mockCaptureChatTurn).toHaveBeenCalledWith(
            expect.objectContaining({
              platform: 'web',
              provider: 'claude',
              outcome: 'failed',
              durationMs: expect.any(Number),
              costUsd: usage === 'none' ? undefined : 0.125,
              tokensIn: usage === 'known' ? 100 : undefined,
              tokensOut: usage === 'known' ? 10 : undefined,
            })
          );
          expect(platform.sendMessage).toHaveBeenCalledWith(
            'conv-1',
            expect.stringContaining(
              exit === 'throw' ? 'provider subprocess exited' : 'error_max_turns'
            )
          );
        }
      );
    }
    test.each([false, true])(
      `${mode}: includes error-result usage once (tokensUnknown=%s)`,
      async tokensUnknown => {
        mockSendQuery.mockImplementation(async function* () {
          yield { type: 'result', cost: 0.125, tokens: { input: 100, output: 10 } };
          yield {
            type: 'result',
            isError: true,
            errorSubtype: 'error_max_turns',
            cost: 0.25,
            tokens: { input: 200, output: 20 },
            ...(tokensUnknown ? { tokensUnknown: true as const } : {}),
          };
        });
        const platform = makePlatform();
        platform.getStreamingMode.mockReturnValue(mode);
        await handleMessage(platform, 'conv-1', 'hello', {
          operatorDeps: unusedOperatorDeps,
          actor: operator,
        });

        expect(mockCaptureChatTurn).toHaveBeenCalledTimes(1);
        expect(mockCaptureChatTurn).toHaveBeenCalledWith(
          expect.objectContaining({
            outcome: 'failed',
            costUsd: 0.375,
            tokensIn: tokensUnknown ? undefined : 300,
            tokensOut: tokensUnknown ? undefined : 30,
          })
        );
      }
    );
  }
});

// ─── Message persistence for non-web platforms (regression for #1182) ────────

describe('message persistence for non-web platforms', () => {
  beforeEach(() => {
    mockAddMessage.mockReset();
    mockAddMessage.mockImplementation((conversationId, role, content) =>
      Promise.resolve(makeMessage({ conversation_id: conversationId, role, content }))
    );
    mockGetOrCreateConversation.mockReset();
    mockGetCodebase.mockReset();
    mockGetCodebaseEnvVars.mockReset();
    mockLoadConfig.mockReset();
    mockSendQuery.mockClear();

    mockGetOrCreateConversation.mockImplementation(() =>
      Promise.resolve(makeConversation({ id: 'conv-db-id', platform_conversation_id: 'conv-1' }))
    );
    mockGetCodebase.mockImplementation(() => Promise.resolve(null));
    mockGetCodebaseEnvVars.mockImplementation(() => Promise.resolve({}));
    mockLoadConfig.mockImplementation(() => Promise.resolve(makeConfig()));
    mockSendQuery.mockImplementation(async function* () {
      yield { type: 'agent_message_chunk', text: 'hello back' };
      yield { type: 'result', sessionId: 'sess-1' };
    });
  });

  test('persists user + assistant messages for non-web platform (stream mode)', async () => {
    mockSendQuery.mockImplementationOnce(async function* () {
      yield { type: 'agent_message_chunk', text: 'hello ' };
      yield { type: 'agent_message_chunk', text: 'back' };
      yield { type: 'result', sessionId: 'sess-1' };
    });
    const platform = {
      ...makePlatform(),
      capabilities: { messagePersistence: 'core' } as const,
      getPlatformType: mock(() => 'telegram'),
      getStreamingMode: mock(() => 'stream' as const),
    };

    await handleMessage(platform, 'conv-1', 'what is this repo?', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });

    expect(platform.sendMessage.mock.calls).toEqual([
      ['conv-1', 'hello '],
      ['conv-1', 'back'],
    ]);
    expect(mockAddMessage).toHaveBeenCalledWith(
      'conv-db-id',
      'user',
      'what is this repo?',
      undefined,
      undefined
    );
    expect(mockAddMessage).toHaveBeenCalledWith('conv-db-id', 'assistant', 'hello back');
    expect(mockAddMessage).toHaveBeenCalledTimes(2);
  });

  for (const mode of ['stream', 'batch'] as const) {
    for (const owner of ['core', 'adapter'] as const) {
      test(`new adapter ${owner} persistence in ${mode} mode`, async () => {
        const platform: IPlatformAdapter = {
          ...makePlatform(),
          capabilities: { messagePersistence: owner },
          getPlatformType: () => 'matrix-chat',
          getStreamingMode: () => mode,
        };
        await handleMessage(platform, 'conv-1', 'what is this repo?', {
          operatorDeps: unusedOperatorDeps,
          actor: operator,
        });
        expect(mockAddMessage).toHaveBeenCalledTimes(owner === 'core' ? 2 : 0);
        expect(platform.sendMessage).toHaveBeenCalled();
      });
    }
  }

  test.each([
    ['batch', 'github'],
    ['stream', 'telegram'],
  ] as const)('%s delivery is not blocked when persistence rejects', async (mode, type) => {
    const platform: IPlatformAdapter = {
      ...makePlatform(),
      capabilities: { messagePersistence: 'core' } as const,
      getPlatformType: mock(() => type),
      getStreamingMode: mock(() => mode),
    };
    mockAddMessage.mockImplementation(() => Promise.reject(new Error('db down')));

    await handleMessage(platform, 'conv-1', 'what is this repo?', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });
    // The reply itself arrives, not an error reply.
    expect((platform.sendMessage as ReturnType<typeof mock>).mock.calls).toEqual([
      ['conv-1', 'hello back'],
    ]);
  });

  test('passes userId to addMessage when context provides it', async () => {
    const platform: IPlatformAdapter = {
      ...makePlatform(),
      capabilities: { messagePersistence: 'core' } as const,
      getPlatformType: mock(() => 'github'),
      getStreamingMode: mock(() => 'batch' as const),
    };

    await handleMessage(platform, 'conv-1', 'what is this repo?', {
      operatorDeps: unusedOperatorDeps,
      actor: { kind: 'user', userId: 'user-abc' },
    });

    expect(mockAddMessage).toHaveBeenCalledWith(
      'conv-db-id',
      'user',
      'what is this repo?',
      undefined,
      'user-abc'
    );
    // The assistant row is NULL-attributed by design — it must NOT carry userId.
    expect(mockAddMessage).toHaveBeenCalledWith(
      'conv-db-id',
      'assistant',
      expect.stringContaining('hello back')
    );
    expect(mockAddMessage).toHaveBeenCalledTimes(2);
  });

  test('does NOT persist a user row for a deterministic slash command (no orphan)', async () => {
    const platform: IPlatformAdapter = {
      ...makePlatform(),
      capabilities: { messagePersistence: 'core' } as const,
      getPlatformType: mock(() => 'github'),
      getStreamingMode: mock(() => 'batch' as const),
    };
    mockHandleCommand.mockReturnValueOnce(
      Promise.resolve({ success: true, message: 'status ok', workflow: undefined })
    );

    await handleMessage(platform, 'conv-1', '/status', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });

    // Deterministic slash commands return before the AI dispatch, so persisting a
    // user row here would orphan it (no paired assistant row in the Web UI history).
    expect(mockAddMessage).not.toHaveBeenCalled();
  });
});

describe('TokenUsage axis seam guard', () => {
  const specimen: Required<TokenUsage> = {
    calls: [{ input: 5000, output: 1200 }],
    callsPartial: true,
    input: 5000,
    output: 1200,
    cacheRead: 4000,
    cacheWrite: 250,
    cachePartial: true,
    total: 6400,
    cost: 0.25,
  };
  const wireKeys: Record<keyof TokenUsage, string | null> = {
    calls: null,
    callsPartial: null,
    input: 'tokens_in',
    output: 'tokens_out',
    cacheRead: 'cache_read_tokens',
    cacheWrite: 'cache_write_tokens',
    cachePartial: 'cache_partial',
    total: null, // Telemetry carries gross axes, not the optional combined total.
    cost: null, // cost_usd comes from the separate result/run scalar.
  };
  beforeEach(() => mockCaptureChatTurn.mockClear());

  function report(result: ChatTurn['result'], outcome: 'completed' | 'failed' = 'completed') {
    const turn: ChatTurn = { startedAt: 0, reported: false, failed: false, result };
    reportChatTurn(turn, { outcome, platform: 'web', provider: 'claude', durationMs: 123 });
    expect(mockCaptureChatTurn).toHaveBeenCalledTimes(1);
    expect(turn.reported).toBe(true);
    expect(turn.failed).toBe(outcome === 'failed');
    const props = mockCaptureChatTurn.mock.calls[0]?.[0];
    if (!props) throw new Error('Missing chat telemetry');
    return { props, wire: chatTurnEventProperties(props) };
  }

  for (const outcome of ['completed', 'failed'] as const) {
    test(`${outcome}: carries every declared axis through the chat wire serializer`, () => {
      const { props, wire } = report({ cost: 0.75, tokens: specimen }, outcome);
      for (const axis of Object.keys(wireKeys) as (keyof TokenUsage)[]) {
        const key = wireKeys[axis];
        if (key !== null) expect(wire[key], `${axis} -> ${key}`).toBe(specimen[axis]);
        else {
          expect(props).not.toHaveProperty(axis);
          expect(wire).not.toHaveProperty(axis);
        }
      }
      expect(wire.cost_usd).toBe(0.75);
    });
  }

  test.each([
    undefined,
    {},
    { cost: 0.75 },
    { tokens: { input: 10, output: 2 } },
    { tokens: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0 } },
    { tokens: { input: 10, output: 2, cacheRead: 0, cachePartial: true as const } },
  ])('preserves absent usage, reported zero, and partial flags: %j', result => {
    const { wire } = report(result);
    for (const [key, value] of Object.entries({
      cost_usd: result?.cost,
      tokens_in: result?.tokens?.input,
      tokens_out: result?.tokens?.output,
      cache_read_tokens: result?.tokens?.cacheRead,
      cache_write_tokens: result?.tokens?.cacheWrite,
      cache_partial: result?.tokens?.cachePartial,
    })) {
      if (value === undefined) expect(wire).not.toHaveProperty(key);
      else expect(wire[key]).toBe(value);
    }
  });

  test('reports floor totals from mixed cache reporting across results', () => {
    const result = addResultUsage(
      addResultUsage({}, { tokens: { input: 10, output: 2, cacheRead: 4, cacheWrite: 0 } }),
      { tokens: { input: 20, output: 3 } }
    );
    expect(report(result).wire).toMatchObject({
      tokens_in: 30,
      tokens_out: 5,
      cache_read_tokens: 4,
      cache_write_tokens: 0,
      cache_partial: true,
    });
  });
});

// ─── Operator stop ──────────────────────────────────────────────────────────

describe('a turn the operator stops', () => {
  beforeEach(() => {
    mockCaptureChatTurn.mockClear();
    mockUpdateSession.mockClear();
    mockSendQuery.mockReset();
    mockGetOrCreateConversation.mockReset();
    mockGetOrCreateConversation.mockImplementation(() => Promise.resolve(makeConversation()));
    mockGetCodebase.mockReset();
    mockGetCodebase.mockImplementation(() => Promise.resolve(null));
    mockListCodebaseClaims.mockReset();
    mockListCodebaseClaims.mockImplementation(() => Promise.resolve([]));
    mockDiscoverWorkflowsWithConfig.mockReset();
    mockDiscoverWorkflowsWithConfig.mockImplementation(() =>
      Promise.resolve({ workflows: [], errors: [] })
    );
    mockTransitionSession.mockResolvedValueOnce(
      makeSession({ id: 'session-1', assistant_session_id: 'earlier-session' })
    );
  });

  /**
   * A provider that streams part of a reply, then sees the stop and ends the way real
   * providers do: by throwing. `stop` aborts the signal the turn was given.
   */
  function stoppedMidReply(controller: AbortController): AbortSignal[] {
    const received: AbortSignal[] = [];
    mockSendQuery.mockImplementationOnce(async function* (
      _prompt: string,
      _cwd: string,
      _resume: string | undefined,
      options: { abortSignal?: AbortSignal }
    ) {
      if (options.abortSignal) received.push(options.abortSignal);
      yield { type: 'agent_message_chunk', text: 'Partial answer' };
      controller.abort();
      if (options.abortSignal?.aborted) throw new Error('Query aborted');
      yield { type: 'agent_message_chunk', text: ' that should never arrive' };
    });
    return received;
  }

  for (const mode of ['stream', 'batch'] as const) {
    test(`${mode}: keeps the partial reply, marks it stopped and reports no error`, async () => {
      const controller = new AbortController();
      const received = stoppedMidReply(controller);
      const platform = makePlatform();
      (platform.getStreamingMode as ReturnType<typeof mock>).mockReturnValue(mode);

      await handleMessage(platform, 'conv-1', 'write a long essay', {
        operatorDeps: unusedOperatorDeps,
        actor: operator,
        abortSignal: controller.signal,
      });

      // The provider was handed the operator's signal, and it is aborted.
      expect(received).toEqual([controller.signal]);
      expect(controller.signal.aborted).toBe(true);
      expect((platform.sendMessage as ReturnType<typeof mock>).mock.calls).toEqual([
        ['conv-1', 'Partial answer'],
        ['conv-1', 'Response stopped.', { category: 'chat_interrupted', segment: 'new' }],
      ]);
      expect(mockCaptureChatTurn).toHaveBeenCalledTimes(1);
      expect(mockCaptureChatTurn).toHaveBeenCalledWith(
        expect.objectContaining({ outcome: 'cancelled' })
      );
      // The stored session stays, so the next message resumes the same context.
      expect(mockUpdateSession).not.toHaveBeenCalled();
    });
  }

  test('a failure result reported after the stop is not shown as an error', async () => {
    const controller = new AbortController();
    mockSendQuery.mockImplementationOnce(async function* () {
      yield { type: 'agent_message_chunk', text: 'Partial answer' };
      controller.abort();
      yield { type: 'result', isError: true, errorSubtype: 'error_during_execution' };
    });
    const platform = makePlatform();
    (platform.getStreamingMode as ReturnType<typeof mock>).mockReturnValue('stream');

    await handleMessage(platform, 'conv-1', 'write a long essay', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
      abortSignal: controller.signal,
    });

    const sent = (platform.sendMessage as ReturnType<typeof mock>).mock.calls.map(c => c[1]);
    expect(sent).toEqual(['Partial answer', 'Response stopped.']);
    expect(mockUpdateSession).not.toHaveBeenCalled();
  });

  test('a stream that just ends after the stop counts as stopped', async () => {
    const controller = new AbortController();
    mockSendQuery.mockImplementationOnce(async function* () {
      controller.abort();
      yield* [];
    });
    const platform = makePlatform();
    (platform.getStreamingMode as ReturnType<typeof mock>).mockReturnValue('stream');

    await handleMessage(platform, 'conv-1', 'write a long essay', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
      abortSignal: controller.signal,
    });

    const sent = (platform.sendMessage as ReturnType<typeof mock>).mock.calls.map(c => c[1]);
    expect(sent).toEqual(['Response stopped.']);
  });

  test('a stop while the provider holds the turn open after its result stops the reply', async () => {
    const controller = new AbortController();
    mockSendQuery.mockImplementationOnce(async function* () {
      yield { type: 'agent_message_chunk', text: 'Started a background task.' };
      yield { type: 'result', sessionId: 'session-2' };
      // Claude keeps the turn open while a background task runs; the stop lands here.
      controller.abort();
    });
    const platform = makePlatform();
    (platform.getStreamingMode as ReturnType<typeof mock>).mockReturnValue('stream');

    await handleMessage(platform, 'conv-1', 'run it in the background', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
      abortSignal: controller.signal,
    });

    const sent = (platform.sendMessage as ReturnType<typeof mock>).mock.calls.map(c => c[1]);
    expect(sent).toEqual(['Started a background task.', 'Response stopped.']);
    // The session the provider reported is still stored for the next message.
    expect(mockUpdateSession).toHaveBeenCalledWith('session-1', 'session-2');
  });

  test('a provider throw without a stop still fails the turn', async () => {
    const controller = new AbortController();
    mockSendQuery.mockImplementationOnce(async function* () {
      yield { type: 'agent_message_chunk', text: 'Partial answer' };
      throw new Error('Query aborted');
    });
    const platform = makePlatform();
    (platform.getStreamingMode as ReturnType<typeof mock>).mockReturnValue('stream');

    await handleMessage(platform, 'conv-1', 'write a long essay', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
      abortSignal: controller.signal,
    });

    const sent = (platform.sendMessage as ReturnType<typeof mock>).mock.calls.map(c => c[1]);
    expect(sent).not.toContain('Response stopped.');
    expect(sent.length).toBe(2);
    expect(mockCaptureChatTurn).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: 'failed' })
    );
  });
});

// ─── A reply and its session ────────────────────────────────────────────────

describe('a chat reply and its session', () => {
  beforeEach(() => {
    resetPlainTurnMocks();
    mockGetActiveSession.mockReset();
    mockGetActiveSession.mockResolvedValue(null);
    mockTouchConversation.mockClear();
    mockLoadConfig.mockReset();
    mockLoadConfig.mockImplementation(() => Promise.resolve(makeConfig()));
    mockSendQuery.mockImplementation(async function* () {
      yield { type: 'result', sessionId: 'provider-session' };
    });
  });

  const send = (platform: IPlatformAdapter) =>
    handleMessage(platform, 'conv-1', 'hello', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });

  test('the first message opens a session and records activity', async () => {
    await send(makePlatform());

    expect(mockTransitionSession).toHaveBeenCalledWith('conv-1-db', 'first-message', {
      ai_assistant_type: 'claude',
    });
    expect(mockTouchConversation).toHaveBeenCalledWith('conv-1-db');
  });

  test('a later message continues the stored provider session and keeps the new id', async () => {
    mockGetActiveSession.mockResolvedValue(
      makeSession({ id: 'open-session', assistant_session_id: 'stored-provider-session' })
    );

    await send(makePlatform());

    expect(mockTransitionSession).not.toHaveBeenCalled();
    expect(mockSendQuery.mock.calls[0]?.[2]).toBe('stored-provider-session');
    expect(mockUpdateSession).toHaveBeenCalledWith('open-session', 'provider-session');
  });

  test('stream mode sends each chunk before the next one arrives', async () => {
    const platform = makePlatform();
    platform.getStreamingMode.mockReturnValue('stream');
    const sentAfterChunk: number[] = [];
    mockSendQuery.mockImplementation(async function* () {
      yield { type: 'agent_message_chunk', text: 'First chunk' };
      sentAfterChunk.push(platform.sendMessage.mock.calls.length);
      yield { type: 'agent_message_chunk', text: 'Second chunk' };
      sentAfterChunk.push(platform.sendMessage.mock.calls.length);
      yield { type: 'result', sessionId: 'provider-session' };
    });

    await send(platform);

    expect(sentAfterChunk).toEqual([1, 2]);
    expect(platform.sendMessage.mock.calls).toEqual([
      ['conv-1', 'First chunk'],
      ['conv-1', 'Second chunk'],
    ]);
  });

  test('stream mode shows a titled tool call by its name', async () => {
    const platform = makePlatform();
    platform.getStreamingMode.mockReturnValue('stream');
    mockSendQuery.mockImplementation(async function* () {
      yield {
        type: 'tool_call',
        toolCallId: 'call-1',
        name: 'Bash',
        title: 'ls -la',
        rawInput: { command: 'ls -la' },
      };
      yield { type: 'result', sessionId: 'provider-session' };
    });

    await send(platform);

    expect(platform.sendMessage.mock.calls).toEqual([
      ['conv-1', '🔧 Bash', { category: 'tool_call_formatted' }],
    ]);
  });

  test('batch mode sends one message with all text and no tool call', async () => {
    const platform = makePlatform();
    mockSendQuery.mockImplementation(async function* () {
      yield {
        type: 'tool_call',
        toolCallId: 'call-1',
        name: 'Bash',
        rawInput: { command: 'npm test' },
      };
      yield { type: 'agent_message_chunk', text: '🔍 Findings' };
      yield { type: 'agent_message_chunk', text: 'Final summary' };
      yield { type: 'result', sessionId: 'provider-session' };
    });

    await send(platform);

    expect(platform.sendMessage).toHaveBeenCalledTimes(1);
    const sent = platform.sendMessage.mock.calls[0]?.[1];
    expect(sent).toContain('🔍 Findings');
    expect(sent).toContain('Final summary');
    expect(sent).not.toContain('Bash');
    expect(sent).not.toContain('npm test');
  });

  test('batch mode sends nothing for an empty reply', async () => {
    const platform = makePlatform();

    await send(platform);

    expect(mockSendQuery).toHaveBeenCalled();
    expect(platform.sendMessage).not.toHaveBeenCalled();
  });
});
