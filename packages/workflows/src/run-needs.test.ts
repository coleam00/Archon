// @archon-test-isolated
import { describe, expect, mock, test } from 'bun:test';
import { withObservedOwners } from './attention-queue';
import { mockWorkflowRun } from './dag/test-utils';
import { readRunNeeds, type RunNeedsSource } from './run-needs';
import type { WorkflowRun } from './schemas/workflow-run';
import { workflowStoreDouble } from './test-utils';

const wait = { nodeId: 'build', resumeAt: '2026-12-01T11:00:00.000Z', pauseId: 'p1' };
/** A run paused on a usage limit that a host gave up on. */
const givenUp: WorkflowRun = {
  ...mockWorkflowRun('run-1'),
  codebase_id: null,
  status: 'paused',
  metadata: {
    wait: { ...wait, owner: 'node', kind: 'quota', waitingSince: '2026-12-01T10:00:00.000Z' },
    continuation_given_up: {
      reason: 'checkout_gone',
      at: '2026-12-01T12:00:00.000Z',
      attempts: 1,
      path: '/gone',
      cursor: { ...wait, kind: 'wait' },
    },
  },
};
const running: WorkflowRun = { ...mockWorkflowRun('run-2'), codebase_id: null, status: 'running' };

const source = (over: Partial<RunNeedsSource>): RunNeedsSource => ({
  store: workflowStoreDouble({
    getWorkflowRun: async () => null,
    listAttentionClaims: async () => new Map(),
  }),
  branchOf: async () => null,
  ...over,
});
const down = async (): Promise<never> => {
  throw new Error('down');
};

describe('a read that fails is a value, beside what the row alone says', () => {
  test('the facts around a give-up do not read: it is still a give-up, never a usage limit', async () => {
    const needs = await readRunNeeds(source({ branchOf: down }), givenUp);
    expect(needs.items).toMatchObject([
      { kind: 'unreadable', reason: 'continuation_given_up', moves: [{ action: 'abandon' }] },
    ]);
    expect(needs.unread).toEqual({ what: 'attention', error: new Error('down') });
  });

  test('whether the process went quiet elsewhere does not read: the items are not complete', async () => {
    const ownerLost = { runs: async () => [], observe: async () => null, elsewhere: down };
    const needs = await readRunNeeds(source({ ownerLost }), givenUp);
    expect(needs.items).toMatchObject([{ reason: 'continuation_given_up' }]);
    expect(needs.unread?.what).toBe('attention');
  });
});

test('an owner a surface observed is not observed again, and a null observation is an answer', async () => {
  const observe = mock(down);
  const ownerLost = { runs: async () => [], observe };
  const seen = (owner: 'unreachable' | null) =>
    readRunNeeds(withObservedOwners(source({ ownerLost }), new Map([['run-2', owner]])), running);
  expect((await seen('unreachable')).items).toMatchObject([{ kind: 'owner_lost' }]);
  expect(await seen(null)).toEqual({ items: [], subRuns: [] });
  expect(observe).not.toHaveBeenCalled();
});
