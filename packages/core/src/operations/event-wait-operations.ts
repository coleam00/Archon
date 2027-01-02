/**
 * Signal an event wait by its ref: the implementation of the `waitSignal` declaration in
 * `./operator-declarations`. The ref is the one a run shows wherever it shows its wait
 * (`eventWaitRef`): its run and the wait's occurrence. Signalling records the event and its
 * data on the wait. A host with a `continueSignaledWait`, the CLI, then continues the run at
 * once; any other, a server, leaves it to a waker and reports who continues it
 * (`runContinuation`).
 */
import { eventWaitRef } from '@archon/workflows/attention-queue';
import { pausedEventWait, type WorkflowEventWaitContext } from '@archon/workflows/schemas/run-wait';
import { removedPauseRefusal, type WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { continuablePauseCursor, type IWorkflowStore } from '@archon/workflows/store';
import { z } from 'zod';
import {
  attentionRefusals,
  itemClosed,
  itemMoved,
  notPermitted,
  unknownRef,
} from './attention-operations';
import { readAttentionItem, type AttentionItemDeps } from './attention-items';
import { runContinuation, runContinuationSchema, type HostWakingDeps } from './answer-continuation';
import { operationOver } from './operation';
import { operatorDeclarations } from './operator-declarations';
import { settledOutcomeSchema, type SettledOutcome } from '../workflows/continuation-outcome';
import { RunActionForbiddenError, type RunActor } from './run-authorization';
import type { WorkflowOperations } from './workflow-operations';

/**
 * How a signalled run continues. A host that ran the continuation itself reports its settled
 * outcome. A host that leaves it to a waker reports who continues it, as an answer does
 * (`runContinuationSchema`), beside the run's id.
 */
export const signalContinuationSchema = z.union([
  ...settledOutcomeSchema.options,
  ...runContinuationSchema.options.map(option => option.extend({ runId: z.string() })),
]);
export type SignalContinuation = z.infer<typeof signalContinuationSchema>;

export interface SignalDeps extends HostWakingDeps {
  queue: AttentionItemDeps['queue'] & {
    store: Pick<IWorkflowStore, 'signalWorkflowWait' | 'canBeShared'>;
  };
  operations: Pick<WorkflowOperations, 'assertRunActionAllowed'>;
  /**
   * Continue run `runId`, whose wait at `ref` the operation just signalled, in this process.
   * Absent on a host that leaves a signalled run to a waker. It never throws: the signal
   * stands whatever it reports, so a continuation that failed is result data, not a refusal.
   */
  continueSignaledWait?(ref: string, runId: string): Promise<SettledOutcome>;
}

export const signalEventWaitInputSchema = z.strictObject({
  ref: z.string().min(1).describe('The event wait to signal, by the ref the run shows for it'),
  data: z.unknown().optional().describe("The event data the wait's node reads as its payload"),
});

export const signalEventWaitResultSchema = z.object({
  ref: z.string(),
  action: z.literal('signal'),
  runId: z.string(),
  event: z.string(),
  continuation: signalContinuationSchema,
});

const { refuse } = attentionRefusals;

function waitOver(ref: string, why: string) {
  return refuse({ code: 'item_closed', message: `Event wait '${ref}' is over: ${why}.` });
}

type AttentionItemRead = Awaited<ReturnType<typeof readAttentionItem>>;

/** Why `actor` may not signal `run`'s wait, or undefined when they may. */
async function signalRefusedFor(deps: SignalDeps, run: WorkflowRun, actor: RunActor, ref: string) {
  try {
    await deps.operations.assertRunActionAllowed(run, actor, 'signal');
    return undefined;
  } catch (error) {
    if (error instanceof RunActionForbiddenError) return notPermitted(ref, error.message);
    throw error;
  }
}

/** How signalled `run` continues: what this host's own continuation did, or who does it. */
async function signalContinuation(
  deps: SignalDeps,
  ref: string,
  run: WorkflowRun
): Promise<SignalContinuation> {
  if (deps.continueSignaledWait !== undefined) return deps.continueSignaledWait(ref, run.id);
  const continues = continuablePauseCursor(run) !== undefined;
  return { runId: run.id, ...(await runContinuation(deps, run, continues)) };
}

/** Signal `wait`, the event wait `run` sits at and `ref` names. */
async function signalWait(
  deps: SignalDeps,
  run: WorkflowRun,
  wait: WorkflowEventWaitContext,
  { ref, data }: z.infer<typeof signalEventWaitInputSchema>,
  actor: RunActor
) {
  if (wait.signaledAt !== undefined) return waitOver(ref, 'it was already signaled');
  if (Date.parse(wait.resumeAt) <= Date.now()) return waitOver(ref, 'it expired');
  const refused = await signalRefusedFor(deps, run, actor, ref);
  if (refused !== undefined) return refused;
  const { signaled } = await deps.queue.store.signalWorkflowWait(run.id, wait, data);
  if (signaled)
    return {
      ok: true as const,
      result: {
        ref,
        action: 'signal' as const,
        runId: run.id,
        event: wait.event,
        continuation: await signalContinuation(deps, ref, run),
      },
    };
  // The store pins the exact wait, so the run changed since the read: say how.
  if ((await deps.queue.store.getWorkflowRun(run.id)) === null)
    return refuse({
      code: 'run_deleted',
      message: `The run of event wait '${ref}' was deleted, so the wait takes no signal.`,
    });
  return waitOver(
    ref,
    'it was signaled, expired or ended, or its run was asked to stop, meanwhile'
  );
}

/**
 * Why a ref that is not its run's current event wait takes no signal, from what the read
 * found; `current` is the run's event wait ref, when it sits at one.
 */
function notThisWait(read: AttentionItemRead, current: string | undefined, ref: string) {
  switch (read.kind) {
    case 'found':
    case 'hidden':
      return refuse({
        code: 'not_event_wait',
        // A run an older version paused at a removed pause says why, and that abandon ends it.
        message:
          (read.run && removedPauseRefusal(read.run)) ??
          `Item '${ref}' (${read.item.kind}) is not an event wait, so it takes no signal.`,
      });
    // A run deleted before the read leaves no row, so its ref reads as one never issued.
    case 'unknown':
      return unknownRef(ref);
    case 'moved':
      return itemMoved(ref, current ?? read.item.ref);
    case 'none':
      return current === undefined ? itemClosed(ref, read.closedAs) : itemMoved(ref, current);
  }
}

/** Signal the event wait a ref names, with optional data as its payload. */
const waitSignal = operationOver<SignalDeps>()(operatorDeclarations.waitSignal, {
  input: signalEventWaitInputSchema,
  result: signalEventWaitResultSchema,
  refusals: {
    set: attentionRefusals,
    codes: [
      'unknown_ref',
      'not_permitted',
      'run_deleted',
      'item_closed',
      'item_moved',
      'not_event_wait',
    ],
  },
  run: async (deps, input, actor) => {
    // The read `attentionGet` makes, on the one resolver every ref-addressed operation reads through.
    // A healthy event wait is not a queue item, so it is read from the run the resolver
    // returns with the ref.
    const read = await readAttentionItem(deps, input.ref);
    const { run } = read;
    const current = run === undefined ? undefined : eventWaitRef(run);
    const wait = run === undefined ? undefined : pausedEventWait(run);
    if (run !== undefined && wait !== undefined && current === input.ref)
      return signalWait(deps, run, wait, input, actor);
    return notThisWait(read, current, input.ref);
  },
});

/** The event-wait operations; each is an entry on the operator table. */
export const eventWaitOperationEntries = { waitSignal } as const;
