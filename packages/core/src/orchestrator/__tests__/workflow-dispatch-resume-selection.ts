import { unusedOperatorDeps } from '../../test/operator-deps';
import { expect, mock, spyOn, test } from 'bun:test';
import {
  DEFAULT_PROVIDER_CAPS,
  makeCodebase,
  makeDispatchConversation,
  makePlatform,
  makeResumableRun,
  mockListResumableRunsByParentConversation,
  mockGetCodebase,
  mockGetOrCreateConversation,
  mockHandleCommand,
  mockListCodebaseClaims,
  mockSendQuery,
  operator,
} from '../../test/orchestrator-agent-harness';
import { resumeOperatorDeps } from '../../test/resume-operator-deps';
import { startOperatorDeps, withStartDeps } from '../../test/start-operator-deps';
import { handleMessage } from '../orchestrator-agent';
import type { setupRoutingTests } from './workflow-dispatch-routing';

/** Deps that record the fresh starts a dispatch in the routing conversation writes. */
function freshStarts() {
  return startOperatorDeps(makeCodebase(), makeDispatchConversation());
}

export function registerResumeSelectionTests(fixture: ReturnType<typeof setupRoutingTests>) {
  test('failed_resume_user_prompted: failed runs are not auto-resumed', async () => {
    mockGetOrCreateConversation.mockReturnValueOnce(Promise.resolve(makeDispatchConversation()));
    mockGetCodebase.mockReturnValueOnce(Promise.resolve(makeCodebase()));
    mockHandleCommand.mockReturnValueOnce(Promise.resolve(fixture.makeWorkflowResult()));
    mockListResumableRunsByParentConversation.mockReturnValueOnce(
      Promise.resolve([makeResumableRun()])
    );

    const start = freshStarts();
    const platform = makePlatform();
    await handleMessage(platform, 'conv-1', '/workflow run test-workflow', {
      operatorDeps: start.deps,
      actor: operator,
    });

    expect(start.written).toHaveLength(0);
    expect(platform.sendMessage).toHaveBeenCalledWith(
      'conv-1',
      expect.stringContaining('Found a prior failed run of **test-workflow**')
    );
    expect(platform.sendMessage).toHaveBeenCalledWith(
      'conv-1',
      expect.stringContaining('archon workflow resume --run resumable-run-1')
    );
    expect(platform.sendMessage).toHaveBeenCalledWith(
      'conv-1',
      expect.stringContaining('archon workflow abandon --run resumable-run-1')
    );
    expect(platform.sendMessage).toHaveBeenCalledWith(
      'conv-1',
      expect.stringContaining('/workflow run test-workflow --force "test message"')
    );
  });

  test('failed_resume_user_prompted: stale running orphan gates with status-accurate copy', async () => {
    mockGetOrCreateConversation.mockReturnValueOnce(Promise.resolve(makeDispatchConversation()));
    mockGetCodebase.mockReturnValueOnce(Promise.resolve(makeCodebase()));
    mockHandleCommand.mockReturnValueOnce(Promise.resolve(fixture.makeWorkflowResult()));
    // listResumableRunsByParentConversation also surfaces stale 'running' orphans,
    // not just 'failed' runs — the prompt must not mislabel them as "failed".
    mockListResumableRunsByParentConversation.mockReturnValueOnce(
      Promise.resolve([makeResumableRun({ status: 'running' })])
    );

    const start = freshStarts();
    const platform = makePlatform();
    await handleMessage(platform, 'conv-1', '/workflow run test-workflow', {
      operatorDeps: start.deps,
      actor: operator,
    });

    // Gate still fires (no silent auto-resume) ...
    expect(start.written).toHaveLength(0);
    expect(platform.sendMessage).toHaveBeenCalledWith(
      'conv-1',
      expect.stringContaining('archon workflow resume --run resumable-run-1')
    );
    // ... but the copy reflects the real status, not "failed".
    expect(platform.sendMessage).toHaveBeenCalledWith(
      'conv-1',
      expect.stringContaining('Found a prior interrupted run of **test-workflow**')
    );
    expect(platform.sendMessage).toHaveBeenCalledWith(
      'conv-1',
      expect.stringContaining('Discard the interrupted run')
    );
    expect(platform.sendMessage).toHaveBeenCalledWith(
      'conv-1',
      expect.stringContaining('leave the interrupted run as-is')
    );
    expect(platform.sendMessage).not.toHaveBeenCalledWith(
      'conv-1',
      expect.stringContaining('failed run')
    );
  });

  test('failed_resume_user_prompted: prompt includes normalized truncated prior prompt preview', async () => {
    const priorMessage = `line one\n${'x'.repeat(220)}`;
    mockGetOrCreateConversation.mockReturnValueOnce(Promise.resolve(makeDispatchConversation()));
    mockGetCodebase.mockReturnValueOnce(Promise.resolve(makeCodebase()));
    mockHandleCommand.mockReturnValueOnce(Promise.resolve(fixture.makeWorkflowResult()));
    mockListResumableRunsByParentConversation.mockReturnValueOnce(
      Promise.resolve([
        makeResumableRun({
          id: 'resumable-run-preview',
          user_message: priorMessage,
        }),
      ])
    );

    const platform = makePlatform();
    await handleMessage(platform, 'conv-1', '/workflow run test-workflow', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });

    const prompt = (platform.sendMessage as ReturnType<typeof mock>).mock.calls.at(-1)?.[1] as
      | string
      | undefined;
    expect(prompt).toContain(`> line one ${'x'.repeat(151)}…`);
    expect(prompt).not.toContain('\nline one\n');
  });

  test('failed_resume_user_prompted: escapes backslash, double quote, and backtick in suggested commands', async () => {
    mockGetOrCreateConversation.mockReturnValueOnce(Promise.resolve(makeDispatchConversation()));
    mockGetCodebase.mockReturnValueOnce(Promise.resolve(makeCodebase()));
    mockHandleCommand.mockReturnValueOnce(
      Promise.resolve(fixture.makeWorkflowResult({ args: 'fix \\ path "quoted" `tick`' }))
    );
    mockListResumableRunsByParentConversation.mockReturnValueOnce(
      Promise.resolve([
        makeResumableRun({
          id: 'resumable-run-escape',
        }),
      ])
    );

    const platform = makePlatform();
    await handleMessage(platform, 'conv-1', '/workflow run test-workflow', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });

    const prompt = (platform.sendMessage as ReturnType<typeof mock>).mock.calls.at(-1)?.[1] as
      | string
      | undefined;
    expect(prompt).toContain('/workflow run test-workflow "fix \\\\ path \\"quoted\\" \\`tick\\`"');
    expect(prompt).toContain(
      '/workflow run test-workflow --force "fix \\\\ path \\"quoted\\" \\`tick\\`"'
    );
  });

  test('--force flag: skips resume detection and dispatches a fresh run', async () => {
    mockGetOrCreateConversation.mockReturnValueOnce(Promise.resolve(makeDispatchConversation()));
    mockGetCodebase.mockReturnValueOnce(Promise.resolve(makeCodebase()));
    mockHandleCommand.mockReturnValueOnce(
      Promise.resolve(fixture.makeWorkflowResult({ force: true }))
    );

    const start = freshStarts();
    const platform = makePlatform();
    await handleMessage(platform, 'conv-1', '/workflow run test-workflow --force', {
      operatorDeps: start.deps,
      actor: operator,
    });

    expect(mockListResumableRunsByParentConversation).not.toHaveBeenCalled();
    expect(start.written).toHaveLength(1);
  });

  for (const [label, actor, starter, role, allowed] of [
    ['other member', { kind: 'user', userId: 'member-b' }, 'starter-a', 'member', false],
    ['unidentified', { kind: 'unidentified' }, 'starter-a', undefined, false],
    ['null starter', { kind: 'user', userId: 'member-b' }, null, 'member', false],
    ['starter', { kind: 'user', userId: 'starter-a' }, 'starter-a', 'member', true],
    ['admin', { kind: 'user', userId: 'admin-b' }, 'starter-a', 'admin', true],
    ['operator', { kind: 'operator' }, null, undefined, true],
  ] as const) {
    test(`implicit continuation authorization: ${label}`, async () => {
      const users = await import('../../db/users');
      const lookup = spyOn(users, 'getUserById').mockResolvedValue(
        role
          ? {
              id: actor.kind === 'user' ? actor.userId : 'unused',
              role,
              display_name: null,
              email: null,
              created_at: new Date(),
              updated_at: new Date(),
            }
          : null
      );
      const run = makeResumableRun({ status: 'paused', user_id: starter });
      const resume = resumeOperatorDeps(run);
      const start = freshStarts();
      mockGetOrCreateConversation.mockResolvedValueOnce(makeDispatchConversation());
      mockGetCodebase.mockResolvedValueOnce(makeCodebase());
      mockListResumableRunsByParentConversation.mockResolvedValueOnce([run]);
      mockHandleCommand.mockResolvedValueOnce(fixture.makeWorkflowResult());
      const platform = makePlatform();
      try {
        await handleMessage(platform, 'conv-1', '/workflow run test-workflow', {
          operatorDeps: withStartDeps(resume.deps, start.deps),
          actor,
        });
        if (allowed) {
          expect(resume.continueRun).toHaveBeenCalledWith(run, actor);
        } else {
          expect(platform.sendMessage).toHaveBeenCalledWith(
            'conv-1',
            expect.stringContaining(
              starter
                ? 'Only the user who started this run or an admin'
                : 'This run has no recorded starter'
            )
          );
          expect(resume.continueRun).not.toHaveBeenCalled();
          expect(start.written).toHaveLength(0);
        }
      } finally {
        lookup.mockRestore();
      }
    });
  }

  test.each(['paused', 'failed'] as const)(
    "the assistant's runStart starts a new run beside a %s one and posts no menu",
    async status => {
      const run = makeResumableRun({ status });
      const resume = resumeOperatorDeps(run);
      const start = freshStarts();
      mockGetOrCreateConversation.mockResolvedValueOnce(makeDispatchConversation());
      mockGetCodebase.mockResolvedValue(makeCodebase());
      mockListCodebaseClaims.mockResolvedValue([makeCodebase()]);
      mockListResumableRunsByParentConversation.mockResolvedValueOnce([run]);
      const providers = await import('@archon/providers');
      const caps = providers.getProviderCapabilities as ReturnType<typeof mock>;
      caps.mockReturnValue({ ...DEFAULT_PROVIDER_CAPS, nativeTools: true });
      mockSendQuery.mockImplementationOnce(async function* (_prompt, _cwd, _session, options) {
        const tool = options?.nativeTools?.find(t => t.name === 'runStart');
        if (!tool) throw new Error('Missing runStart tool');
        await tool.handler({
          workflow: 'test-workflow',
          project: 'test-repo',
          message: 'fix something else',
        });
        yield { type: 'agent_message_chunk', text: 'Started.' };
        yield { type: 'result', sessionId: 'session-1' };
      });
      const platform = makePlatform();
      try {
        await handleMessage(platform, 'conv-1', 'fix something else', {
          operatorDeps: withStartDeps(resume.deps, start.deps),
          actor: operator,
        });
      } finally {
        caps.mockReturnValue({ ...DEFAULT_PROVIDER_CAPS });
        mockListResumableRunsByParentConversation.mockReset();
        mockListResumableRunsByParentConversation.mockResolvedValue([]);
      }
      expect(start.written).toHaveLength(1);
      expect(start.written[0]?.bindings[0]?.startOverrides?.message).toBe('fix something else');
      expect(resume.continueRun).not.toHaveBeenCalled();
      expect(platform.sendMessage.mock.calls.map(call => call[1])).toEqual(['Started.']);
    }
  );

  test.each([
    {
      why: 'an operator-paused run',
      metadata: {
        pause_cause: 'operator',
        operator_pause: {
          requested: { by: null, via: 'cli', at: '2026-10-05T12:00:00.000Z' },
          pausedAt: '2026-10-05T12:01:00.000Z',
        },
      },
    },
    {
      why: 'a paused run asked to stop',
      metadata: {
        stop_requested: { at: '2026-10-05T12:00:00.000Z', by: null },
        wait: {
          owner: 'node',
          nodeId: 'later',
          kind: 'time',
          waitingSince: '2026-10-05T11:00:00.000Z',
          resumeAt: '2026-10-05T13:00:00.000Z',
        },
      },
    },
  ])('a plain workflow run offers $why instead of continuing it', async ({ metadata }) => {
    mockGetOrCreateConversation.mockReturnValueOnce(Promise.resolve(makeDispatchConversation()));
    mockGetCodebase.mockReturnValueOnce(Promise.resolve(makeCodebase()));
    mockHandleCommand.mockReturnValueOnce(Promise.resolve(fixture.makeWorkflowResult()));
    mockListResumableRunsByParentConversation.mockReturnValueOnce(
      Promise.resolve([
        makeResumableRun({
          status: 'paused',
          metadata,
        }),
      ])
    );

    const start = freshStarts();
    const platform = makePlatform();
    await handleMessage(platform, 'conv-1', '/workflow run test-workflow', {
      operatorDeps: start.deps,
      actor: operator,
    });

    expect(start.written).toHaveLength(0);
    expect(platform.sendMessage).toHaveBeenCalledWith(
      'conv-1',
      expect.stringContaining('archon workflow resume --run resumable-run-1')
    );
  });

  test('a plain workflow run does not consume an attention pause', async () => {
    mockGetOrCreateConversation.mockReturnValueOnce(Promise.resolve(makeDispatchConversation()));
    mockGetCodebase.mockReturnValueOnce(Promise.resolve(makeCodebase()));
    mockHandleCommand.mockReturnValueOnce(Promise.resolve(fixture.makeWorkflowResult()));
    mockListResumableRunsByParentConversation.mockReturnValueOnce(
      Promise.resolve([
        makeResumableRun({
          status: 'paused',
          metadata: {
            wait: {
              owner: 'node',
              nodeId: 'rerun-ci',
              kind: 'attention',
              waitingSince: '2026-09-01T10:00:00.000Z',
              message: 'Re-run the failing check, then resume.',
            },
          },
        }),
      ])
    );

    const start = freshStarts();
    await handleMessage(makePlatform(), 'conv-1', '/workflow run test-workflow', {
      operatorDeps: start.deps,
      actor: operator,
    });

    // The start runs fresh and leaves the wait to be answered.
    expect(mockListResumableRunsByParentConversation).toHaveBeenCalled();
    expect(start.written).toHaveLength(1);
  });

  test.each([
    { label: 'two paused runs', second: 'paused' as const },
    { label: 'a paused and a failed run', second: 'failed' as const },
  ])('a plain workflow run with $label continues neither and lists both', async ({ second }) => {
    mockGetOrCreateConversation.mockResolvedValueOnce(makeDispatchConversation());
    mockGetCodebase.mockResolvedValueOnce(makeCodebase());
    mockHandleCommand.mockResolvedValueOnce(fixture.makeWorkflowResult());
    mockListResumableRunsByParentConversation.mockResolvedValueOnce([
      makeResumableRun({ id: 'run-a', status: 'paused' }),
      makeResumableRun({ id: 'run-b', status: second }),
    ]);

    const start = freshStarts();
    const platform = makePlatform();
    await handleMessage(platform, 'conv-1', '/workflow run test-workflow', {
      operatorDeps: start.deps,
      actor: operator,
    });

    expect(start.written).toHaveLength(0);
    const replies = (platform.sendMessage as ReturnType<typeof mock>).mock.calls.map(
      call => call[1] as string
    );
    const listing = replies.find(reply => reply.includes('Found 2 open runs of **test-workflow**'));
    expect(listing).toContain('archon workflow resume --run run-a');
    expect(listing).toContain('archon workflow resume --run run-b');
    expect(listing).toContain('/workflow run test-workflow --force "test message"');
    expect(replies.some(reply => reply.includes('Found a prior'))).toBe(false);
  });

  test.each([
    {
      label: 'an attention pause',
      excluded: makeResumableRun({
        id: 'attention-run',
        status: 'paused',
        metadata: {
          wait: {
            owner: 'node',
            nodeId: 'rerun-ci',
            kind: 'attention',
            waitingSince: '2026-09-01T10:00:00.000Z',
            message: 'Re-run the failing check, then resume.',
          },
        },
      }),
    },
    {
      label: 'a run with no working path',
      excluded: makeResumableRun({ id: 'pathless-run', status: 'failed', working_path: null }),
    },
  ])('$label does not make a single continuable run ambiguous', async ({ excluded }) => {
    mockGetOrCreateConversation.mockResolvedValueOnce(makeDispatchConversation());
    mockGetCodebase.mockResolvedValueOnce(makeCodebase());
    mockHandleCommand.mockResolvedValueOnce(fixture.makeWorkflowResult());
    const gateRun = makeResumableRun({ id: 'gate-run', status: 'paused' });
    mockListResumableRunsByParentConversation.mockResolvedValueOnce([excluded, gateRun]);
    const resume = resumeOperatorDeps(gateRun);

    await handleMessage(makePlatform(), 'conv-1', '/workflow run test-workflow', {
      operatorDeps: resume.deps,
      actor: operator,
    });

    expect(resume.continueRun).toHaveBeenCalledWith(gateRun, operator);
  });
}
