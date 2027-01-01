import { describe, expect, test } from 'bun:test';
import { ownerLostMovesText, type OwnerLostRun } from './owner-lost-text';
import type { RunAttentionUnreadableReason } from './schemas/run-attention';
import type { WorkflowRun } from './schemas/workflow-run';
import { ownerLostAnswer, unreadableAnswer } from './stuck-run';

const CONTAINER = { isolation: 'container' };
const row = (metadata: Record<string, unknown> = {}) =>
  ({
    id: 'r1',
    status: 'paused',
    parent_run_id: null,
    user_id: 'ana',
    working_path: '/runs/r1',
    metadata,
  }) as unknown as WorkflowRun;

const RESUME = 'server resume: archon workflow resume --run r1';
const RESUME_ON_ITS_MACHINE = 'terminal resume: archon workflow resume --run r1';
const ABANDON = 'server abandon: archon workflow abandon --run r1';
const shown = ({ moves }: ReturnType<typeof unreadableAnswer>): string[] =>
  moves.map(({ action, via, command }) => `${via} ${action}: ${command}`);

/** A give-up's cause needs its record: `attention-queue.test.ts` covers both of its forms. */
const REASONS: Record<
  Exclude<RunAttentionUnreadableReason, 'continuation_given_up'>,
  { moves: string[]; cause?: string; detail?: string; metadata?: Record<string, unknown> }
> = {
  malformed_tool_call_attention: { moves: [ABANDON] },
  workflow_not_loadable: { moves: [ABANDON] },
  removed_approval_gate: { moves: [ABANDON], cause: 'detail; this version cannot continue it' },
  wait_without_pause_id: { moves: [ABANDON], cause: 'detail; this version cannot continue it' },
  paused_without_wait: { moves: [RESUME, ABANDON] },
  // Only a container run gives this reason: a host continues any other released run.
  source_release_not_continued: { moves: [RESUME_ON_ITS_MACHINE, ABANDON], metadata: CONTAINER },
  child_run_missing: { moves: [RESUME, ABANDON] },
  child_chain_too_deep: { moves: [RESUME, ABANDON] },
  checkout_unlinked: { moves: [RESUME, ABANDON] },
  ai_not_ready: { moves: [RESUME, ABANDON] },
  checkout_missing: { moves: [ABANDON], cause: expect.stringContaining('(/runs/r1)') },
  source_home_unknown: {
    moves: [ABANDON],
    // The refusal the run records names commands, which a cause must not.
    detail:
      'Resume it with `archon workflow resume --run r1`, or `archon workflow abandon --run r1`.',
    cause: expect.any(String),
  },
  requirement_unmet: {
    moves: [RESUME, ABANDON],
    cause:
      "its workflow requires a GitHub connection, and the user it runs as ('ana') has no usable one. That user must connect GitHub (the Web UI Settings page); then the run can be resumed",
  },
};

describe('an unreadable run', () => {
  test.each(Object.entries(REASONS))('%s: its cause and its moves', (key, want) => {
    const reason = key as keyof typeof REASONS;
    const detail = want.detail ?? 'detail';
    const attention = { kind: 'unreadable', runId: 'r1', reason, detail } as const;
    const answer = unreadableAnswer(row(want.metadata), attention, undefined);
    expect(shown(answer)).toEqual(want.moves);
    expect(answer.cause).toEqual(want.cause ?? 'detail');
    expect(answer.cause).not.toContain('archon workflow');
  });

  test('in a container is resumed on its machine whatever stopped it', () => {
    const reason = 'paused_without_wait';
    const attention = { kind: 'unreadable', runId: 'r1', reason, detail: 'detail' } as const;
    const answer = unreadableAnswer(row(CONTAINER), attention, undefined);
    expect(shown(answer)).toEqual([RESUME_ON_ITS_MACHINE, ABANDON]);
  });
});

const stopRequested = { at: '2026-12-01T10:00:00.000Z', by: null };

describe('a run whose owner is gone', () => {
  test.each<[string, Omit<OwnerLostRun, 'id'>, string, string[]]>([
    ['began', { status: 'running' }, 'running but its owner is gone', [RESUME, ABANDON]],
    [
      'was asked to stop',
      { status: 'running', stopRequested },
      'stop requested at 2026-12-01T10:00:00.000Z, but no live owner carries it out; it can be ended once its processes are gone',
      [ABANDON],
    ],
    [
      'never began',
      { status: 'pending' },
      'never started, and the process that made it is gone',
      [ABANDON],
    ],
    [
      'is an admitted start',
      { status: 'pending', start: { requestId: 's1', hostId: 'h1' } },
      'admitted but not started, and no process runs it',
      ['terminal execute: archon start execute s1 --host h1', ABANDON],
    ],
  ])('and that %s: its cause, its moves and the text agree', (_, lost, cause, moves) => {
    const answer = ownerLostAnswer(row(), lost);
    expect(answer.cause).toBe(cause);
    expect(shown(answer)).toEqual(moves);
    const text = ownerLostMovesText({ ...lost, id: 'r1' });
    expect(text.split(', or ').map(way => way.slice(way.indexOf(': ') + 2))).toEqual(
      answer.moves.map(({ command }) => command)
    );
  });

  test('in a container is resumed on its machine', () => {
    expect(shown(ownerLostAnswer(row(CONTAINER), { status: 'running' }))).toEqual([
      RESUME_ON_ITS_MACHINE,
      ABANDON,
    ]);
  });
});
