/**
 * Resolving who acts on an item, shared by ends, rulings, links, answers to asks, claims and every
 * other item fact. Who an unnamed operator is recorded as is `answererOf`'s rule.
 */
import type { ItemAct, ItemActor } from '@archon/workflows/schemas/item-act';
import type { RecordSurface } from '@archon/workflows/schemas/record-surface';
import {
  type AttentionAnsweringRun,
  attentionAnswererSchema,
} from '@archon/workflows/schemas/workflow-run';
import type { IWorkflowStore } from '@archon/workflows/store';
import { answererOf, type RunActor } from './run-authorization';

/**
 * Who `actor` acts as on an item and how that name was established, its declared name
 * checked; both null for a caller nobody identified.
 */
export function itemActor(actor: RunActor): ItemActor {
  const recorded = answererOf(actor) ?? { by: null, byProof: null };
  if (recorded.by !== null && !attentionAnswererSchema.safeParse(recorded.by).success)
    throw new Error('The declared name must be 1 to 64 characters on one line.');
  return recorded;
}

/**
 * A call made from inside a run the store does not know. Core states only the fact; the
 * surface that knows where the run id came from (the CLI reads it from its environment)
 * says how to clear it.
 */
export class CallingRunUnknownError extends Error {
  constructor(readonly runId: string) {
    super(`The call comes from inside run ${runId}, which this store does not know.`);
    this.name = 'CallingRunUnknownError';
  }
}

/** The run and node `actor` calls from, refused when the store does not know that run. */
export async function callingRun(
  store: Pick<IWorkflowStore, 'getWorkflowRun'>,
  actor: RunActor
): Promise<AttentionAnsweringRun | null> {
  const fromRun = actor.kind === 'operator' ? (actor.fromRun ?? null) : null;
  if (fromRun !== null && (await store.getWorkflowRun(fromRun.runId)) === null)
    throw new CallingRunUnknownError(fromRun.runId);
  return fromRun;
}

/** Checks what an answer's attribution is checked for: the declared name and the run named. */
export async function itemAct(
  store: Pick<IWorkflowStore, 'getWorkflowRun'>,
  actor: RunActor,
  via: RecordSurface
): Promise<ItemAct> {
  const { by, byProof } = itemActor(actor);
  return { via, by, byProof, fromRun: await callingRun(store, actor) };
}
