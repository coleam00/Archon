// @archon-test-isolated
import { describe, test, expect } from 'bun:test';
import { continuablePause } from './schemas/workflow-run';
import { runAttention, isRunBlockedOnChild, isChildBlockReleased, readChildBlock } from './schemas';
import type { RunAttentionInput, WorkflowRunStatus } from './schemas';

describe('runAttention', () => {
  const pausedOn = (approval: unknown, overrides: Partial<RunAttentionInput> = {}) =>
    ({
      id: 'run-1',
      status: 'paused',
      metadata: { approval },
      completed_at: null,
      ...overrides,
    }) satisfies RunAttentionInput;

  const gate = (over: Record<string, unknown> = {}) => ({
    nodeId: 'review',
    message: 'Approve the plan.',
    ...over,
  });

  describe('still progressing under its own power', () => {
    test.each(['pending', 'running'] as const)('returns null for a %s run', status => {
      expect(runAttention({ id: 'run-1', status, metadata: {} })).toBeNull();
    });

    test('returns null for a `wait:` pause — the clock owns it, not a person', () => {
      const run = {
        id: 'run-1',
        status: 'paused' as const,
        metadata: {
          wait: {
            owner: 'node',
            nodeId: 'hold',
            kind: 'time',
            waitingSince: '2026-08-28T10:00:00.000Z',
            resumeAt: '2026-08-28T11:00:00.000Z',
          },
        },
      };
      expect(runAttention(run)).toBeNull();
    });

    test('a recorded refusal shows until a resume renews the claim it names', () => {
      const refused = (claim: string | null, now: string | undefined) =>
        runAttention({
          id: 'run-1',
          status: 'paused',
          metadata: {
            execution_claim: now,
            continuation_refused: {
              reason: 'requirement_unmet',
              message: 'connect first',
              executionClaim: claim,
            },
            wait: {
              owner: 'node',
              nodeId: 'hold',
              kind: 'time',
              waitingSince: '2026-08-28T10:00:00.000Z',
              resumeAt: '2026-08-28T11:00:00.000Z',
            },
          },
        });
      const shown = { kind: 'unreadable', reason: 'requirement_unmet', detail: 'connect first' };
      expect(refused('claim-1', 'claim-1')).toMatchObject(shown);
      expect(refused(null, undefined)).toMatchObject(shown);
      expect(refused('claim-1', 'claim-2')).toBeNull();
    });

    test('reports an attention wait with its form, options and pause occurrence', () => {
      const wait = {
        owner: 'node' as const,
        nodeId: 'ask',
        kind: 'attention' as const,
        waitingSince: '2026-08-28T10:00:00.000Z',
        message: 'Which base?',
        pauseId: 'pause-1',
      };
      const attentionOf = (extra: Record<string, unknown>) =>
        runAttention({ id: 'run-1', status: 'paused', metadata: { wait: { ...wait, ...extra } } });
      expect(attentionOf({ form: 'select', options: [{ id: 'use-main', label: 'Main' }] })).toEqual(
        {
          kind: 'attention',
          runId: 'run-1',
          nodeId: 'ask',
          occurrence: 'pause-1',
          ref: 'run-1:pause-1',
          message: 'Which base?',
          form: 'select',
          options: [{ id: 'use-main', label: 'Main' }],
        }
      );
      expect(attentionOf({ form: 'approval' })).toMatchObject({
        form: 'approval',
        options: [{ id: 'approve' }, { id: 'reject' }],
      });
      // Answered, it waits on the continuation host, not on anyone.
      expect(
        attentionOf({
          form: 'approval',
          answer: { decision: 'reject', text: '' },
          answeredVia: 'cli',
          answeredAt: '2026-08-28T10:05:00.000Z',
        })
      ).toBeNull();
    });
  });

  describe('terminal', () => {
    test.each(['completed', 'failed', 'cancelled'] as const)('reports %s with its time', status => {
      const at = new Date('2026-08-28T12:00:00.000Z');
      expect(runAttention({ id: 'run-1', status, metadata: {}, completed_at: at })).toEqual({
        kind: 'terminal',
        runId: 'run-1',
        status,
        at,
      });
    });

    test('carries a null time when the row has none', () => {
      const attention = runAttention({ id: 'run-1', status: 'failed', metadata: {} });
      expect(attention).toEqual({ kind: 'terminal', runId: 'run-1', status: 'failed', at: null });
    });

    test('a terminal status wins over leftover gate metadata', () => {
      const attention = runAttention({
        id: 'run-1',
        status: 'cancelled',
        metadata: { approval: gate() },
      });
      expect(attention?.kind).toBe('terminal');
    });
  });

  describe('blocked on sub-runs', () => {
    const childrenWait = (childRunIds: string[]) => ({
      owner: 'node',
      nodeId: 'sub',
      kind: 'children',
      pauseId: 'p1',
      waitingSince: '2026-08-28T10:00:00.000Z',
      childRunIds,
    });

    test('a children wait reports the block and never claims a human is needed', () => {
      // The parent row cannot tell "child at its own pause" from "child still running",
      // so claiming an answer is owed here would wake a host for normal progress.
      const attention = runAttention({
        id: 'run-1',
        status: 'paused',
        metadata: { wait: childrenWait(['kid']), pause_cause: 'child' },
      });
      expect(attention).toEqual({
        kind: 'blocked_on_children',
        runId: 'run-1',
        nodeId: 'sub',
        childRunIds: ['kid'],
      });
    });

    test('an operator pause or a source release beside a children wait is no block', () => {
      const operatorPaused = {
        id: 'run-1',
        status: 'paused' as const,
        metadata: { wait: childrenWait(['kid']), pause_cause: 'operator' },
      };
      expect(runAttention(operatorPaused)).toBeNull();
      expect(readChildBlock(operatorPaused)).toBeUndefined();
      const released = {
        id: 'run-1',
        status: 'paused' as const,
        metadata: {
          wait: childrenWait(['kid']),
          source_release: { nodeId: 'sub', releasedAt: '2026-08-28T10:00:00.000Z' },
        },
      };
      expect(readChildBlock(released)).toBeUndefined();
    });
  });

  describe('paused by an older version at a shape 0.20 does not read', () => {
    // Reported for the operator, never interpreted: no answer, resume or block is derived.
    test.each([
      ['an open approval gate', gate({ type: 'approval', pauseId: 'first' })],
      ['a legacy plain gate', gate()],
      ['a child_workflow gate', gate({ type: 'child_workflow', childRunId: 'kid' })],
      ['a resolved gate', gate({ resolved: 'approved' })],
      ['unreadable gate metadata', 'garbage'],
    ])('%s is unreadable as a removed approval gate', (_, approval) => {
      expect(runAttention(pausedOn(approval))).toEqual({
        kind: 'unreadable',
        runId: 'run-1',
        reason: 'removed_approval_gate',
        detail: 'paused by an older version at an approval gate, which 0.20 removed',
      });
    });

    const withoutPauseId = {
      attention: {
        owner: 'node',
        nodeId: 'ask',
        kind: 'attention',
        waitingSince: '2026-08-28T10:00:00.000Z',
        message: 'Which base?',
      },
      event: {
        owner: 'node',
        nodeId: 'ready',
        kind: 'event',
        event: 'ready',
        waitingSince: '2026-08-28T10:00:00.000Z',
        resumeAt: '2026-08-28T11:00:00.000Z',
      },
    };
    test.each(['attention', 'event'] as const)(
      'an %s wait without a pause id is unreadable, not answerable',
      kind => {
        expect(
          runAttention({ id: 'run-1', status: 'paused', metadata: { wait: withoutPauseId[kind] } })
        ).toMatchObject({ kind: 'unreadable', reason: 'wait_without_pause_id' });
      }
    );

    test('a time wait without a pause id continues on its deadline', () => {
      const wait = {
        owner: 'node',
        nodeId: 'hold',
        kind: 'time',
        waitingSince: '2026-08-28T10:00:00.000Z',
        resumeAt: '2026-08-28T11:00:00.000Z',
      };
      expect(runAttention({ id: 'run-1', status: 'paused', metadata: { wait } })).toBeNull();
    });

    test('a current wait beside a stale approval reads as that wait', () => {
      const attention = runAttention({
        id: 'run-1',
        status: 'paused',
        metadata: {
          approval: gate(),
          wait: { ...withoutPauseId.attention, pauseId: 'ask-1' },
        },
      });
      expect(attention).toMatchObject({ kind: 'attention', occurrence: 'ask-1' });
    });

    test('a paused run with nothing recorded is a malformed pause', () => {
      expect(runAttention({ id: 'run-1', status: 'paused', metadata: {} })).toMatchObject({
        kind: 'unreadable',
        reason: 'paused_without_wait',
      });
    });
  });

  test('an absent metadata bag on a paused run is unreadable, not silence', () => {
    const attention = runAttention({ id: 'run-1', status: 'paused' as WorkflowRunStatus });
    expect(attention).toMatchObject({ kind: 'unreadable', reason: 'paused_without_wait' });
  });
});

describe('child block predicates', () => {
  const blockOf = (childRunIds: string[], unspawnedItems = 0) => {
    const block = readChildBlock({
      status: 'paused',
      metadata: {
        wait: {
          owner: 'node',
          nodeId: 'work',
          kind: 'children',
          pauseId: 'p1',
          waitingSince: '2026-08-28T10:00:00.000Z',
          childRunIds,
          unspawnedItems,
        },
      },
    });
    if (block === undefined) throw new Error('Expected a child block');
    return block;
  };
  const statuses =
    (map: Record<string, WorkflowRunStatus>) =>
    (id: string): WorkflowRunStatus | undefined =>
      map[id];

  test('isRunBlockedOnChild is true only for a listed child of a paused parent', () => {
    const wait = { owner: 'node', nodeId: 'work', kind: 'children', pauseId: 'p1' };
    const parent = {
      status: 'paused' as const,
      metadata: {
        wait: { ...wait, waitingSince: '2026-08-28T10:00:00.000Z', childRunIds: ['a', 'b'] },
      },
    };
    expect(isRunBlockedOnChild(parent, 'b')).toBe(true);
    expect(isRunBlockedOnChild(parent, 'c')).toBe(false);
    expect(isRunBlockedOnChild({ ...parent, status: 'running' }, 'b')).toBe(false);
  });

  test('a single child releases its parent only once it is terminal', () => {
    expect(isChildBlockReleased(blockOf(['a']), statuses({ a: 'paused' }))).toBe(false);
    expect(isChildBlockReleased(blockOf(['a']), statuses({ a: 'completed' }))).toBe(true);
  });

  test('released once every listed child is terminal', () => {
    const block = blockOf(['a', 'b']);
    expect(isChildBlockReleased(block, statuses({ a: 'completed', b: 'failed' }))).toBe(true);
    expect(isChildBlockReleased(block, statuses({ a: 'completed', b: 'paused' }))).toBe(false);
  });

  test('a missing child row counts as finished', () => {
    expect(isChildBlockReleased(blockOf(['a', 'b']), statuses({ a: 'cancelled' }))).toBe(true);
  });

  test('with unspawned items, one finished child frees a slot', () => {
    const block = blockOf(['a', 'b'], 3);
    expect(isChildBlockReleased(block, statuses({ a: 'completed', b: 'paused' }))).toBe(true);
    expect(isChildBlockReleased(block, statuses({ a: 'running', b: 'paused' }))).toBe(false);
  });
});

describe('continuablePause', () => {
  const attentionWait = {
    owner: 'node' as const,
    nodeId: 'ask',
    kind: 'attention' as const,
    waitingSince: '2026-08-28T10:00:00.000Z',
    message: 'Which base?',
  };
  const paused = (metadata: Record<string, unknown>) => ({
    status: 'paused' as const,
    metadata,
  });

  test('covers attention waits, answered or not', () => {
    expect(continuablePause(paused({ wait: { ...attentionWait, pauseId: 'wait-1' } }))).toEqual({
      nodeId: 'ask',
      pauseId: 'wait-1',
      answered: false,
    });
    expect(
      continuablePause(
        paused({
          wait: {
            ...attentionWait,
            pauseId: 'wait-1',
            form: 'message',
            answer: { text: 'done' },
            answeredVia: 'api',
            answeredAt: '2026-08-28T10:05:00.000Z',
          },
        })
      )
    ).toEqual({ nodeId: 'ask', pauseId: 'wait-1', answered: true });
  });

  test('leaves out pauses the host cannot continue by itself', () => {
    // A wait from before pause identities has nothing to claim against; only abandon ends it.
    expect(continuablePause(paused({ wait: attentionWait }))).toBeUndefined();
    expect(
      continuablePause(
        paused({ isolation: 'container', wait: { ...attentionWait, pauseId: 'wait-1' } })
      )
    ).toBeUndefined();
    expect(
      continuablePause(
        paused({ approval: { nodeId: 'review', message: 'Review', pauseId: 'gate-1' } })
      )
    ).toBeUndefined();
    expect(
      continuablePause(
        paused({
          wait: {
            owner: 'node',
            nodeId: 'hold',
            kind: 'time',
            waitingSince: '2026-08-28T10:00:00.000Z',
            resumeAt: '2026-08-28T11:00:00.000Z',
          },
        })
      )
    ).toBeUndefined();
  });
});

describe('replaceStreamToolCallAttention', () => {
  test("replaces one stream's calls and keeps the other streams' entries as stored", async () => {
    const { replaceStreamToolCallAttention } = await import('./schemas/run-attention');
    const call = (streamId: string) => ({
      streamId,
      nodeId: 'node',
      provider: 'codex',
      toolCallId: 'call',
      name: 'bash',
      startedAt: '2026-01-01T00:00:00.000Z',
      lastProgressAt: '2026-01-01T00:00:00.000Z',
      raisedAt: '2026-01-01T00:00:00.000Z',
      thresholdMs: 1,
    });
    // A newer writer's key on another stream's entry survives this stream's write.
    const other = { ...call('other'), later: 1 };
    const stored = [other, call('own')];
    expect(replaceStreamToolCallAttention(stored, 'own', [call('own')])).toBeUndefined();
    expect(replaceStreamToolCallAttention(stored, 'own', [])).toEqual([other]);
    expect(replaceStreamToolCallAttention(undefined, 'own', [call('own')])).toEqual([call('own')]);
  });
});
