// @archon-test-isolated
import { describe, test, expect } from 'bun:test';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import {
  assertAnswerable,
  assertApprovable,
  assertRejectable,
  ChildRunRedirectError,
} from './test-harness';

describe('assertApprovable / assertRejectable — shared precondition gate', () => {
  const baseRun = {
    origin: { conversationId: 'conv-1' },
    id: 'run-1',
    status: 'paused',
    workflow_name: 'assist',
    working_path: '/tmp/x',
    conversation_id: 'conv-1',
    user_message: 'hi',
    metadata: { approval: { nodeId: 'gate', message: 'Approve?' } },
  } as unknown as WorkflowRun;

  const withMeta = (metadata: Record<string, unknown>, status = 'paused') =>
    ({ ...baseRun, status, metadata }) as unknown as WorkflowRun;

  test('assertApprovable returns the approval context on a well-formed paused run', () => {
    expect(assertApprovable(baseRun).nodeId).toBe('gate');
  });

  test('assertApprovable rejects a non-paused run', () => {
    expect(() => assertApprovable(withMeta(baseRun.metadata, 'running'))).toThrow(
      "Cannot approve run with status 'running'"
    );
  });

  test('assertApprovable rejects a missing approval context', () => {
    expect(() => assertApprovable(withMeta({}))).toThrow(
      'Workflow run is paused but missing approval context.'
    );
  });

  test('assertRejectable TOLERATES a missing approval context (unlike approve)', () => {
    expect(assertRejectable(withMeta({}))).toBeUndefined();
  });

  // Both functions now read ONE derivation (`runAttention`). These pin the exact
  // messages that derivation has to keep producing at this entry point.
  const childGate = (over: Record<string, unknown> = {}) => ({
    approval: { nodeId: 'sub', message: 'blocked', type: 'child_workflow', ...over },
  });

  // A blocked parent has no decision of its own; every verb sends the operator to each
  // sub-run's own attention item, and none names a legacy verb.
  test('approve, reject and answer on a blocked parent point at the sub-run that needs someone', () => {
    const childrenWait = withMeta({
      wait: {
        owner: 'node',
        nodeId: 'work',
        kind: 'children',
        pauseId: 'p1',
        waitingSince: '2026-08-28T10:00:00.000Z',
        childRunIds: ['kid-0', 'kid-2'],
      },
    });
    // A lone sub-run is named; several are counted and sent to the attention list, so the
    // refusal does not grow with the fan-out and does not depend on walking its tree.
    const cases = [
      { run: childrenWait, childRunIds: ['kid-0', 'kid-2'], read: 'attention`' },
      {
        run: withMeta(childGate({ childRunId: 'kid-0' })),
        childRunIds: ['kid-0'],
        read: 'attention kid-0`',
      },
    ];
    for (const { run, childRunIds, read } of cases)
      for (const assertFn of [assertApprovable, assertRejectable, assertAnswerable]) {
        let error: unknown;
        try {
          assertFn(run);
        } catch (thrown) {
          error = thrown;
        }
        if (!(error instanceof ChildRunRedirectError)) throw new Error('expected a redirect');
        expect(error.parentRunId).toBe('run-1');
        expect(error.childRunIds).toEqual(childRunIds);
        expect(error.message).toContain(`\`archon workflow ${read}`);
        expect(error.message).not.toMatch(/approve|reject|respond|run id/);
      }
  });

  test('a block pointer with no child id says so instead of naming <unknown>', () => {
    // The old message interpolated '<unknown>' into a command the operator could
    // not run. A corrupt pointer is now its own state with its own explanation.
    for (const assertFn of [assertApprovable, assertRejectable]) {
      expect(() => assertFn(withMeta(childGate()))).toThrow(
        'Run run-1 cannot be resolved: blocked on a sub-run at node ' +
          "'sub' but the child run id is missing."
      );
      expect(() => assertFn(withMeta(childGate()))).not.toThrow('<unknown>');
    }
  });

  test('an unrecognized gate type is refused by both verbs', () => {
    const unknownType = { approval: { nodeId: 'g', message: 'm', type: 'from_the_future' } };
    for (const assertFn of [assertApprovable, assertRejectable]) {
      expect(() => assertFn(withMeta(unknownType))).toThrow(
        "Run run-1 has an unrecognized gate type 'from_the_future'. " +
          'This Archon build cannot resolve it.'
      );
    }
  });

  test('a `wait:` pause is not approvable and is silently rejectable', () => {
    // A durable wait resumes itself; there is no gate to approve, but rejecting a
    // parked run to cancel it stays legitimate (it never had an approval context).
    const waiting = {
      wait: {
        owner: 'node',
        nodeId: 'hold',
        kind: 'time',
        waitingSince: '2026-08-28T10:00:00.000Z',
        resumeAt: '2026-08-28T11:00:00.000Z',
      },
    };
    expect(() => assertApprovable(withMeta(waiting))).toThrow(
      'Workflow run is paused but missing approval context.'
    );
    expect(assertRejectable(withMeta(waiting))).toBeUndefined();
  });

  test('a usage-limit wait is refused by both verbs', () => {
    // Rejecting it would cancel the run under an approval audit trail for a gate
    // that never existed; cancel and abandon are the ways to stop it.
    const waiting = {
      wait: {
        owner: 'node',
        nodeId: 'implement',
        kind: 'quota',
        pauseId: 'limit-1',
        waitingSince: '2026-08-28T10:00:00.000Z',
        resumeAt: '2026-08-28T15:00:00.000Z',
      },
    };
    for (const assertFn of [assertApprovable, assertRejectable]) {
      expect(() => assertFn(withMeta(waiting))).toThrow(
        'Run run-1 is not at a gate: it hit a provider usage or rate limit and tries again by itself at 2026-08-28T15:00:00.000Z'
      );
    }
  });

  test('an attention wait is not a gate decision', () => {
    const waiting = {
      wait: {
        owner: 'node',
        nodeId: 'rerun-ci',
        kind: 'attention',
        waitingSince: '2026-08-28T10:00:00.000Z',
        message: 'Re-run CI, then resume.',
      },
    };
    for (const assertFn of [assertApprovable, assertRejectable]) {
      expect(() => assertFn(withMeta(waiting))).toThrow('paused at an attention wait');
    }
  });
});
