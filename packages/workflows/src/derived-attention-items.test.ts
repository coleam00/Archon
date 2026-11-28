import { describe, expect, test } from 'bun:test';
import {
  deriveAttentionItems,
  derivedRevision,
  EMPTY_DERIVED_ATTENTION_FACTS,
  type DerivedAttentionFacts,
} from './derived-attention-items';

const PROJECT_KEY = 'acme/widgets';
const PARENT = { id: 'item-parent', projectKey: PROJECT_KEY, key: 'issue-10', title: 'Epic 10' };
const DEP = { id: 'item-dep', projectKey: PROJECT_KEY, key: 'issue-10-a', title: 'Part A' };
const CHILD = { id: 'item-child', projectKey: PROJECT_KEY, key: 'issue-10-b', title: 'Part B' };
const SIBLING = { id: 'item-sib', projectKey: PROJECT_KEY, key: 'issue-11', title: 'Sibling 11' };

const baseFacts = (overrides: Partial<DerivedAttentionFacts> = {}): DerivedAttentionFacts => ({
  ...EMPTY_DERIVED_ATTENTION_FACTS,
  projects: {
    [PROJECT_KEY]: { id: 'cb-1', name: 'widgets', defaultCwd: '/srv/widgets' },
  },
  ...overrides,
});

describe('derivedRevision', () => {
  test('returns a positive integer and changes whenever the reading fingerprint changes', () => {
    const r1 = derivedRevision('a=1|b=2');
    const r2 = derivedRevision('a=1|b=3');
    expect(Number.isInteger(r1)).toBe(true);
    expect(r1).toBeGreaterThanOrEqual(1);
    expect(r1).not.toBe(r2);
    expect(derivedRevision('')).toBeGreaterThanOrEqual(1);
  });
});

describe('next_member_ready derivation', () => {
  test('derives next_member_ready with objective readings and start command when predecessors closed', () => {
    const items = deriveAttentionItems(
      baseFacts({
        links: [
          { from: DEP, to: PARENT, kind: 'part_of', createdAt: '2026-11-20T00:00:00.000Z' },
          { from: CHILD, to: PARENT, kind: 'part_of', createdAt: '2026-11-20T01:00:00.000Z' },
          { from: CHILD, to: DEP, kind: 'depends_on', createdAt: '2026-11-20T02:00:00.000Z' },
        ],
        merges: [{ item: DEP, mergedAt: '2026-11-21T00:00:00.000Z' }],
      }),
      new Date('2026-11-22T00:00:00.000Z')
    );

    const ready = items.find(
      (item): item is Extract<(typeof items)[number], { kind: 'next_member_ready' }> =>
        item.kind === 'next_member_ready' && item.item?.id === CHILD.id
    );
    expect(ready).toBeDefined();
    expect(ready?.ref).toBe(`next-member:${CHILD.id}`);
    expect(ready?.parentItem).toEqual(PARENT);
    expect(ready?.waitedOn).toEqual([{ itemKey: DEP.key, status: 'merged' }]);
    expect(ready?.reading).toEqual({
      predecessorCount: 1,
      closedPredecessorCount: 1,
      openPredecessorCount: 0,
      siblingCount: 2,
      landedSiblingCount: 1,
      openWaitCount: 0,
      overdueWaitCount: 0,
    });
    expect(ready?.startCommand).toBe(
      'archon workflow run <workflow> --item issue-10-b --cwd /srv/widgets'
    );
    expect(ready?.labels).toEqual({});
  });

  test('does not derive when a depends_on predecessor is still open and there are no open waits', () => {
    const items = deriveAttentionItems(
      baseFacts({
        links: [
          { from: DEP, to: PARENT, kind: 'part_of', createdAt: '2026-11-20T00:00:00.000Z' },
          { from: CHILD, to: PARENT, kind: 'part_of', createdAt: '2026-11-20T01:00:00.000Z' },
          { from: CHILD, to: DEP, kind: 'depends_on', createdAt: '2026-11-20T02:00:00.000Z' },
        ],
      })
    );
    expect(items.some(item => item.item?.id === CHILD.id)).toBe(false);
  });

  test('changes revision whenever an open wait reading or overdue state changes', () => {
    const facts = baseFacts({
      links: [{ from: CHILD, to: PARENT, kind: 'part_of', createdAt: '2026-11-20T01:00:00.000Z' }],
      openWaits: [
        {
          id: 'wait-1',
          itemId: CHILD.id,
          runId: 'run-p',
          workflowName: 'build',
          position: 0,
          event: 'checks',
          about: 'sha-1',
          subject: null,
          openedAt: '2026-11-21T00:00:00.000Z',
          deadlineAt: '2026-11-22T00:00:00.000Z',
          closed: null,
        },
      ],
    });
    const beforeDue = deriveAttentionItems(facts, new Date('2026-11-21T12:00:00.000Z'))[0];
    const afterDue = deriveAttentionItems(facts, new Date('2026-11-22T01:00:00.000Z'))[0];
    expect(beforeDue?.kind).toBe('next_member_ready');
    expect(afterDue?.kind).toBe('next_member_ready');
    expect(beforeDue?.revision).not.toBe(afterDue?.revision);
  });

  test('skips items with a live/existing run, merge, or holding end', () => {
    const items = deriveAttentionItems(
      baseFacts({
        links: [
          { from: CHILD, to: PARENT, kind: 'part_of', createdAt: '2026-11-20T01:00:00.000Z' },
        ],
        queuedOrHeldItemIds: [CHILD.id],
      })
    );
    expect(items).toEqual([]);
  });
});

describe('stale_ready derivation', () => {
  test('derives stale_ready when a sibling in the same project merges after the item completed run', () => {
    const items = deriveAttentionItems(
      baseFacts({
        links: [
          { from: CHILD, to: PARENT, kind: 'part_of', createdAt: '2026-11-20T01:00:00.000Z' },
        ],
        stepRuns: [
          {
            id: 'run-child-1',
            itemId: CHILD.id,
            item: CHILD,
            workflowName: 'build',
            status: 'completed',
            completedOutcome: 'succeeded',
            startedAt: '2026-11-21T00:00:00.000Z',
            completedAt: '2026-11-21T01:00:00.000Z',
            stopped: false,
          },
        ],
        merges: [{ item: SIBLING, mergedAt: '2026-11-21T02:00:00.000Z' }],
      })
    );
    const stale = items.find(item => item.kind === 'stale_ready');
    expect(stale).toBeDefined();
    expect(stale?.ref).toBe(`stale-ready:${CHILD.id}`);
    expect(stale?.lastRun).toEqual({
      runId: 'run-child-1',
      workflow: 'build',
      completedAt: '2026-11-21T01:00:00.000Z',
    });
    expect(stale?.mergedSiblings).toEqual([
      { itemKey: SIBLING.key, mergedAt: '2026-11-21T02:00:00.000Z' },
    ]);
  });

  test('bumps revision when another sibling merges later and skips once live run starts', () => {
    const base = baseFacts({
      stepRuns: [
        {
          id: 'run-child-1',
          itemId: CHILD.id,
          item: CHILD,
          workflowName: 'build',
          status: 'completed',
          completedOutcome: 'succeeded',
          startedAt: '2026-11-21T00:00:00.000Z',
          completedAt: '2026-11-21T01:00:00.000Z',
          stopped: false,
        },
      ],
      merges: [{ item: SIBLING, mergedAt: '2026-11-21T02:00:00.000Z' }],
    });
    const first = deriveAttentionItems(base)[0];
    const second = deriveAttentionItems({
      ...base,
      merges: [
        ...base.merges,
        {
          item: { id: 'item-sib-2', projectKey: PROJECT_KEY, key: 'issue-12' },
          mergedAt: '2026-11-21T03:00:00.000Z',
        },
      ],
    })[0];
    expect(first?.revision).not.toBe(second?.revision);

    const live = deriveAttentionItems({
      ...base,
      queuedOrHeldItemIds: [CHILD.id],
    });
    expect(live).toEqual([]);
  });
});
