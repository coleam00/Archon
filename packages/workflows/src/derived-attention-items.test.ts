import { describe, expect, test } from 'bun:test';
import {
  deriveAttentionItems,
  derivedAttentionItems,
  derivedRevision,
  EMPTY_DERIVED_ATTENTION_FACTS,
  type DerivedAttentionFacts,
  type DerivedAttentionLinkedBinding,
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
      unknownPredecessorCount: 0,
      siblingCount: 2,
      landedSiblingCount: 1,
      openWaitCount: 0,
      overdueWaitCount: 0,
    });
    expect(ready?.startCommand).toBeNull();
    expect(ready?.labels).toEqual({});
  });

  test('does not derive next_member_ready while a dependency end is unreadable', () => {
    const items = deriveAttentionItems(
      baseFacts({
        links: [
          { from: DEP, to: PARENT, kind: 'part_of', createdAt: '2026-11-20T00:00:00.000Z' },
          { from: CHILD, to: PARENT, kind: 'part_of', createdAt: '2026-11-20T01:00:00.000Z' },
          { from: CHILD, to: DEP, kind: 'depends_on', createdAt: '2026-11-20T02:00:00.000Z' },
        ],
        unreadableEndItemIds: [DEP.id],
      }),
      new Date('2026-11-22T00:00:00.000Z')
    );

    expect(
      items.some(item => item.kind === 'next_member_ready' && item.item?.id === CHILD.id)
    ).toBe(false);
  });

  test('resolves startCommand from owning linkedBindings and returns null when ambiguous', () => {
    const facts = baseFacts({
      links: [
        { from: DEP, to: PARENT, kind: 'part_of', createdAt: '2026-11-20T00:00:00.000Z' },
        { from: CHILD, to: PARENT, kind: 'part_of', createdAt: '2026-11-20T01:00:00.000Z' },
        { from: CHILD, to: DEP, kind: 'depends_on', createdAt: '2026-11-20T02:00:00.000Z' },
      ],
      merges: [{ item: DEP, mergedAt: '2026-11-21T00:00:00.000Z' }],
      stepRuns: [
        {
          id: 'run-dep-1',
          itemId: DEP.id,
          item: DEP,
          workflowName: 'plan',
          status: 'completed',
          completedOutcome: 'ready',
          startedAt: '2026-11-20T03:00:00.000Z',
          completedAt: '2026-11-20T04:00:00.000Z',
          stopped: false,
        },
      ],
      linkedBindings: [
        {
          projectKey: PROJECT_KEY,
          sourceWorkflow: 'plan',
          outcome: 'ready',
          linkKind: 'depends_on',
          holder: 'from',
          targetWorkflow: 'build',
        },
      ],
    });
    const resolved = deriveAttentionItems(facts, new Date('2026-11-22T00:00:00.000Z')).find(
      (item): item is Extract<typeof item, { kind: 'next_member_ready' }> =>
        item.kind === 'next_member_ready' && item.item?.id === CHILD.id
    );
    expect(resolved?.startCommand).toBe(
      'archon workflow run build --item issue-10-b --cwd /srv/widgets'
    );

    const ambiguous = deriveAttentionItems(
      {
        ...facts,
        linkedBindings: [
          ...(facts.linkedBindings ?? []),
          {
            projectKey: PROJECT_KEY,
            sourceWorkflow: 'plan',
            outcome: 'ready',
            linkKind: 'depends_on',
            holder: 'from',
            targetWorkflow: 'ship',
          },
        ],
      },
      new Date('2026-11-22T00:00:00.000Z')
    ).find(
      (item): item is Extract<typeof item, { kind: 'next_member_ready' }> =>
        item.kind === 'next_member_ready' && item.item?.id === CHILD.id
    );
    expect(ambiguous?.startCommand).toBeNull();
  });

  test('keeps startCommand null when a matching binding supplies inputs', () => {
    const facts = baseFacts({
      links: [
        { from: DEP, to: PARENT, kind: 'part_of', createdAt: '2026-11-20T00:00:00.000Z' },
        { from: CHILD, to: PARENT, kind: 'part_of', createdAt: '2026-11-20T01:00:00.000Z' },
        { from: CHILD, to: DEP, kind: 'depends_on', createdAt: '2026-11-20T02:00:00.000Z' },
      ],
      merges: [{ item: DEP, mergedAt: '2026-11-21T00:00:00.000Z' }],
      stepRuns: [
        {
          id: 'run-dep-1',
          itemId: DEP.id,
          item: DEP,
          workflowName: 'plan',
          status: 'completed',
          completedOutcome: 'ready',
          startedAt: '2026-11-20T03:00:00.000Z',
          completedAt: '2026-11-20T04:00:00.000Z',
          stopped: false,
        },
      ],
    });
    const binding = (suppliesInputs?: boolean) => ({
      projectKey: PROJECT_KEY,
      sourceWorkflow: 'plan',
      outcome: 'ready',
      linkKind: 'depends_on' as const,
      holder: 'from' as const,
      targetWorkflow: 'build',
      ...(suppliesInputs === undefined ? {} : { suppliesInputs }),
    });
    const startCommand = (linkedBindings: DerivedAttentionLinkedBinding[]) =>
      deriveAttentionItems({ ...facts, linkedBindings }, new Date('2026-11-22T00:00:00.000Z')).find(
        (item): item is Extract<typeof item, { kind: 'next_member_ready' }> =>
          item.kind === 'next_member_ready' && item.item?.id === CHILD.id
      )?.startCommand;

    expect(startCommand([binding()])).toBe(
      'archon workflow run build --item issue-10-b --cwd /srv/widgets'
    );
    expect(startCommand([binding(true)])).toBeNull();
    expect(startCommand([binding(), binding(true)])).toBeNull();
  });

  test('counts only merged siblings in landedSiblingCount, excluding ended siblings', () => {
    const ENDED_SIBLING = {
      id: 'item-ended-sib',
      projectKey: PROJECT_KEY,
      key: 'issue-10-c',
      title: 'Part C',
    };
    const items = deriveAttentionItems(
      baseFacts({
        links: [
          { from: DEP, to: PARENT, kind: 'part_of', createdAt: '2026-11-20T00:00:00.000Z' },
          {
            from: ENDED_SIBLING,
            to: PARENT,
            kind: 'part_of',
            createdAt: '2026-11-20T00:30:00.000Z',
          },
          { from: CHILD, to: PARENT, kind: 'part_of', createdAt: '2026-11-20T01:00:00.000Z' },
          { from: CHILD, to: DEP, kind: 'depends_on', createdAt: '2026-11-20T02:00:00.000Z' },
        ],
        merges: [{ item: DEP, mergedAt: '2026-11-21T00:00:00.000Z' }],
        holdingEndItemIds: [ENDED_SIBLING.id],
      }),
      new Date('2026-11-22T00:00:00.000Z')
    );
    const ready = items.find(
      (item): item is Extract<typeof item, { kind: 'next_member_ready' }> =>
        item.kind === 'next_member_ready' && item.item?.id === CHILD.id
    );
    expect(ready?.reading.siblingCount).toBe(3);
    expect(ready?.reading.landedSiblingCount).toBe(1);
  });

  test('excludes items with unreadable holding ends and propagates degraded reports', async () => {
    const degraded = [
      { type: 'degraded' as const, reason: 'end_unreadable' as const, endId: 'end-1' },
    ];
    const facts = baseFacts({
      links: [
        { from: DEP, to: PARENT, kind: 'part_of', createdAt: '2026-11-20T00:00:00.000Z' },
        { from: CHILD, to: PARENT, kind: 'part_of', createdAt: '2026-11-20T01:00:00.000Z' },
        { from: CHILD, to: DEP, kind: 'depends_on', createdAt: '2026-11-20T02:00:00.000Z' },
      ],
      merges: [{ item: DEP, mergedAt: '2026-11-21T00:00:00.000Z' }],
      unreadableEndItemIds: [CHILD.id],
      degraded,
    });
    expect(deriveAttentionItems(facts)).toEqual([]);
    const read = await derivedAttentionItems({ listDerivedAttentionFacts: async () => facts });
    expect(read).toEqual(degraded);
  });

  test('advances next_member_ready revision when displayed item, parent, project, or priority changes', () => {
    const facts = baseFacts({
      links: [
        { from: DEP, to: PARENT, kind: 'part_of', createdAt: '2026-11-20T00:00:00.000Z' },
        { from: CHILD, to: PARENT, kind: 'part_of', createdAt: '2026-11-20T01:00:00.000Z' },
        { from: CHILD, to: DEP, kind: 'depends_on', createdAt: '2026-11-20T02:00:00.000Z' },
      ],
      merges: [{ item: DEP, mergedAt: '2026-11-21T00:00:00.000Z' }],
    });
    const now = new Date('2026-11-22T00:00:00.000Z');
    const revOf = (override: Partial<DerivedAttentionFacts>): number => {
      const found = deriveAttentionItems({ ...facts, ...override }, now).find(
        item => item.kind === 'next_member_ready' && item.item?.id === CHILD.id
      );
      expect(found).toBeDefined();
      return found!.revision;
    };
    const baseRev = revOf({});
    expect(revOf({})).toBe(baseRev);
    expect(
      revOf({
        links: [
          { from: DEP, to: PARENT, kind: 'part_of', createdAt: '2026-11-20T00:00:00.000Z' },
          {
            from: { ...CHILD, title: 'Renamed Part B' },
            to: PARENT,
            kind: 'part_of',
            createdAt: '2026-11-20T01:00:00.000Z',
          },
          {
            from: { ...CHILD, title: 'Renamed Part B' },
            to: DEP,
            kind: 'depends_on',
            createdAt: '2026-11-20T02:00:00.000Z',
          },
        ],
      })
    ).not.toBe(baseRev);
    expect(
      revOf({
        links: [
          { from: DEP, to: PARENT, kind: 'part_of', createdAt: '2026-11-20T00:00:00.000Z' },
          {
            from: CHILD,
            to: { ...PARENT, title: 'Renamed Epic 10' },
            kind: 'part_of',
            createdAt: '2026-11-20T01:00:00.000Z',
          },
          { from: CHILD, to: DEP, kind: 'depends_on', createdAt: '2026-11-20T02:00:00.000Z' },
        ],
      })
    ).not.toBe(baseRev);
    expect(
      revOf({
        projects: {
          [PROJECT_KEY]: { id: 'cb-1', name: 'widgets-renamed', defaultCwd: '/srv/widgets' },
        },
      })
    ).not.toBe(baseRev);
    expect(revOf({ priorityItemIds: [CHILD.id] })).not.toBe(baseRev);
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

  test('advances stale_ready revision when displayed item, project, or priority changes', () => {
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
    const baseRev = deriveAttentionItems(base)[0]?.revision;
    expect(deriveAttentionItems(base)[0]?.revision).toBe(baseRev);
    const retitled = deriveAttentionItems({
      ...base,
      stepRuns: [{ ...base.stepRuns[0]!, item: { ...CHILD, title: 'Updated Part B' } }],
    })[0]?.revision;
    const reprojected = deriveAttentionItems({
      ...base,
      projects: {
        [PROJECT_KEY]: { id: 'cb-1', name: 'widgets-renamed', defaultCwd: '/srv/widgets' },
      },
    })[0]?.revision;
    const prioritized = deriveAttentionItems({ ...base, priorityItemIds: [CHILD.id] })[0]?.revision;
    expect(retitled).not.toBe(baseRev);
    expect(reprojected).not.toBe(baseRev);
    expect(prioritized).not.toBe(baseRev);
  });
});
