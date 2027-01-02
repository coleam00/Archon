/**
 * A start made from a workflow node whose follow waits for the run of that node, or for a run
 * that one is inside of, never moves: that run waits for its node, and the node for the follow.
 * The follow is the process that waits, so it ends the start and says why. Only the calling run
 * and its parents are known here: a circle through a run that merely follows the caller is not
 * seen.
 */
import { tellOperator } from '@archon/paths/operator-warning';
import { CancelRefusedError } from '@archon/core/operations/workflow-operations';
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import { withdrawQueuedStart } from '@archon/core/workflows/queued-launch-source';
import type { RunHeldStart } from '@archon/workflows/resource-start-store';
import { readStartWait } from '@archon/workflows/schemas/start-wait';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { withdrawnText } from './start-operation-text';
import { getLog } from './workflow-shared';
import { WAIT_CONTINUATION_POLL_MS } from './workflow-wait-continuation';

/** What a start waits for, and every run whose end it waits for. */
interface Wait {
  what: string;
  runs: readonly string[];
  /** What to do instead. */
  instead: string;
}

const LATER = 'start it with `archon workflow run --no-follow`, so that it runs afterwards';

/** `resource` is read only for a slot and the items limit. */
function waitFor(holds: RunHeldStart['holds'], runs: readonly string[], resource = ''): Wait {
  switch (holds) {
    case 'checkout':
      return {
        what: 'the checkout it needs',
        runs,
        instead: `Use a \`workflow:\` node, ${LATER}, or run it in a separate worktree.`,
      };
    case 'slot':
      return {
        what: `resource '${resource}'`,
        runs,
        instead: `Use a \`workflow:\` node, or ${LATER}.`,
      };
    // The caller and its parents are one tree and take one place, so they fill only a limit of 1.
    case 'run-limit':
      return {
        what: 'the only place in the run limit (`concurrency.runs`)',
        runs,
        instead: `Use a \`workflow:\` node, or ${LATER}.`,
      };
    // The caller's item is then the only one that counts, or every one is a run it is inside of.
    case 'items-limit':
      return {
        what: `every place in the items limit of resource '${resource}' (\`concurrency.items\`)`,
        runs,
        instead: `Instead, ${LATER}.`,
      };
    // Only a run of the same workflow holds the item, and a `workflow:` node refuses that cycle.
    case 'item':
      return { what: 'the item it is on', runs, instead: `Instead, ${LATER}.` };
  }
}

const refusalText = ({ what, runs, instead }: Wait, ended: string): string =>
  `The start would wait for itself: it was made from inside run ${runs.join(' and run ')}, which ${runs.length === 1 ? 'holds' : 'hold'} ${what}. ${ended} ${instead}`;

export interface CallerWait {
  /** Withdraws queued start `requestId` when it waits for its caller: the refusal, else undefined. */
  endQueued(requestId: string): Promise<string | undefined>;
  /** Cancels admitted `run` when it waits for its caller before its claim, as `endQueued`. */
  endAdmitted(run: WorkflowRun): Promise<string | undefined>;
}

/**
 * Ends a followed start once every run it waits for is `callingRunId` or an ancestor of it. The
 * first look is at once and later ones a few seconds apart, since a look decides every queue.
 * Outside a node nothing is read, and once `signal` is aborted nothing is ended.
 */
export function callerWait(
  host: WorkflowHost,
  callingRunId: string | undefined,
  signal: AbortSignal
): CallerWait {
  if (callingRunId === undefined)
    return { endQueued: async () => undefined, endAdmitted: async () => undefined };
  const { store } = host.deps;
  let callers: ReadonlySet<string> | undefined;
  let nextLookAt = 0;
  /** The wait `read` finds, when it is one for the caller. */
  const ownWait = async (read: () => Promise<Wait | undefined>): Promise<Wait | undefined> => {
    if (Date.now() < nextLookAt) return undefined;
    nextLookAt = Date.now() + WAIT_CONTINUATION_POLL_MS;
    try {
      const wait = await read();
      if (wait === undefined) return undefined;
      const known = (callers ??= new Set([
        callingRunId,
        ...(await store.getRunAncestry(callingRunId)).map(run => run.id),
      ]));
      return wait.runs.every(id => known.has(id)) && !signal.aborted ? wait : undefined;
    } catch (error) {
      // A failed read says nothing about the wait: the follow goes on, and the next look asks again.
      getLog().warn({ err: error as Error, callingRunId }, 'cli.follow_caller_wait_read_failed');
      tellOperator(
        `Could not read whether this run waits on its caller, and will look again: ${(error as Error).message}`
      );
      return undefined;
    }
  };
  return {
    endQueued: async requestId => {
      const wait = await ownWait(async () => {
        const held = (await store.listRunHeldStarts()).find(start => start.requestId === requestId);
        return held && waitFor(held.holds, held.runs, held.resource);
      });
      if (wait === undefined) return undefined;
      const withdrawn = await withdrawQueuedStart(store, requestId);
      // It left the queue first, so it no longer waits there.
      if (withdrawn === null || 'status' in withdrawn) return undefined;
      return refusalText(wait, withdrawnText(withdrawn));
    },
    endAdmitted: async run => {
      const { kind, heldBy } = readStartWait(run) ?? {};
      // A start `runStart` made has its slot once admitted, so it waits for no `resource` here.
      if (heldBy === undefined || (kind !== 'checkout' && kind !== 'item')) return undefined;
      const wait = await ownWait(async () => waitFor(kind, [heldBy]));
      if (wait === undefined) return undefined;
      try {
        const { cleanupWarnings = [] } = await host.operations.cancelWorkflow(run.id, {
          kind: 'operator',
        });
        return [
          refusalText(wait, 'It was cancelled.'),
          ...cleanupWarnings.map(warning => `Warning: ${warning}`),
        ].join('\n');
      } catch (error) {
        // It started or ended first, so its wait is over.
        if (
          error instanceof CancelRefusedError &&
          (error.reason === 'starting' || error.reason === 'not_running')
        )
          return undefined;
        throw error;
      }
    },
  };
}
