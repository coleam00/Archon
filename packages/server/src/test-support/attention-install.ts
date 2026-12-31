/**
 * An attention queue a test fills by hand: `items` is everything open, `move` is the store's
 * attention signal, and `reads` and `waiters` count what a reader costs the install. It stands
 * in for the store under `/mcp`, where the feed and the event stream read the list.
 */
import type { OperatorDeps } from '@archon/core/operations/operator-operations';
import { depsWith } from '@archon/core/test/operator-deps';
import type { AttentionQueueItemWithoutRun } from '@archon/workflows/attention-queue';

/** An ask a completed run left, in the project `project` names by key. */
export function openAsk(
  ref: string,
  given: Partial<
    Pick<AttentionQueueItemWithoutRun & { kind: 'ask' }, 'project' | 'item' | 'priority' | 'labels'>
  > = {}
): AttentionQueueItemWithoutRun {
  return {
    kind: 'ask',
    ref,
    project: null,
    priority: false,
    revision: 1,
    labels: {},
    pausedAt: '2026-12-01T00:00:00.000Z',
    message: 'Ship the secret plan?',
    form: 'approval',
    options: [],
    askedIn: { runId: `run-${ref}`, workflow: 'plan' },
    ...given,
  };
}

export interface AttentionInstall {
  items: AttentionQueueItemWithoutRun[];
  /** How often the list was read. */
  reads: number;
  /** How many wait on the signal now. */
  waiters(): number;
  move(): void;
  queue: OperatorDeps['queue'];
}

export function attentionInstall(): AttentionInstall {
  const waiters = new Set<() => void>();
  const install: AttentionInstall = {
    items: [],
    reads: 0,
    waiters: () => waiters.size,
    move: () => {
      for (const onMove of waiters) onMove();
    },
    queue: {
      store: depsWith<OperatorDeps['queue']['store']>(
        {
          listAttentionQueueRows: async () => {
            install.reads += 1;
            return [];
          },
          listAttentionClaims: async () => new Map(),
          subscribeAttention: async onMove => {
            waiters.add(onMove);
            return async () => {
              waiters.delete(onMove);
            };
          },
        },
        'attention store read'
      ),
      branchOf: async () => null,
      itemsWithoutRun: async () => install.items,
    },
  };
  return install;
}
