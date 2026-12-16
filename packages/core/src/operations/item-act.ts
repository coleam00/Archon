/**
 * Resolving who acts on an item, shared by ends, rulings, links, answers to asks and every other
 * item fact. The operator with no declared name (the CLI without `--as`, HTTP without an operator
 * token on an install without web login) is recorded as the install operator, by the rule a run
 * start uses (`installOperatorId`: `ARCHON_USER_ID`, else `$USER`), else `operator`, so an item
 * fact always names who said it when the operator said it.
 */
import type { ItemAct } from '@archon/workflows/schemas/item-act';
import type { RecordSurface } from '@archon/workflows/schemas/record-surface';
import { attentionAnswererSchema } from '@archon/workflows/schemas/workflow-run';
import type { IWorkflowStore } from '@archon/workflows/store';
import { installOperatorId } from './operator-identity';
import { answererOf, type RunActor } from './run-authorization';

/** Checks what an answer's attribution is checked for: the declared name and the run named. */
export async function itemAct(
  store: Pick<IWorkflowStore, 'getWorkflowRun'>,
  actor: RunActor,
  via: RecordSurface
): Promise<ItemAct> {
  const by =
    answererOf(actor) ??
    (actor.kind === 'operator' ? { declared: installOperatorId(process.env) ?? 'operator' } : null);
  if (by !== null && !attentionAnswererSchema.safeParse(by).success)
    throw new Error('The declared name must be 1 to 64 characters on one line.');
  const fromRun = actor.kind === 'operator' ? (actor.fromRun ?? null) : null;
  if (fromRun !== null && (await store.getWorkflowRun(fromRun.runId)) === null)
    throw new Error(
      `The call comes from inside run ${fromRun.runId}, which this store does not know.`
    );
  return { via, by, fromRun };
}
