/**
 * The columns an act on an item is stored in, shared by rulings, links, ends and run configs,
 * and the answerer columns claims and ask closes store theirs in.
 */
import type { ItemAct, ItemActor } from '@archon/workflows/schemas/item-act';
import { attentionAnswererProofSchema } from '@archon/workflows/schemas/run-wait';
import { toIsoTimestamp } from './timestamps';

export interface ActColumns {
  by_declared: string | null;
  by_user_id: string | null;
  by_proof: string | null;
  via: string;
  from_run_id: string | null;
  from_node_path: string | null;
  created_at: string | Date;
}

/** The act columns by name, in the order `actColumns` gives their values. */
export const ACT_COLUMNS =
  'by_declared, by_user_id, by_proof, via, from_run_id, from_node_path, created_at';

/** The declared name, user id and proof columns of `actor`, in that order. */
export function answererColumns(actor: ItemActor): [string | null, string | null, string | null] {
  const { by } = actor;
  return [
    by !== null && 'declared' in by ? by.declared : null,
    by !== null && 'userId' in by ? by.userId : null,
    actor.byProof,
  ];
}

/**
 * Who the answerer columns name and how the name was established. A NULL proof, as every row
 * from before the proof column has, means the row does not say; so does a proof this binary
 * does not know, which a newer binary may write.
 */
export function answererRead(
  declared: string | null,
  userId: string | null,
  proof: string | null
): ItemActor {
  const byProof = attentionAnswererProofSchema.safeParse(proof);
  return {
    by: declared !== null ? { declared } : userId !== null ? { userId } : null,
    byProof: byProof.success ? byProof.data : null,
  };
}

/** The values of `ACT_COLUMNS` for `act`, in that order. */
export function actColumns(act: ItemAct): unknown[] {
  return [
    ...answererColumns(act),
    act.via,
    act.fromRun?.runId ?? null,
    act.fromRun?.nodePath ?? null,
    // Written here, to the millisecond: SQLite's default keeps only seconds. Order is `seq`.
    new Date().toISOString(),
  ];
}

/** The act as `itemActFields` reads it, unparsed; the caller's schema parses it. */
export function actRead(row: ActColumns): Record<string, unknown> {
  return {
    at: toIsoTimestamp(row.created_at),
    via: row.via,
    ...answererRead(row.by_declared, row.by_user_id, row.by_proof),
    fromRun:
      row.from_run_id === null
        ? null
        : { runId: row.from_run_id, nodePath: row.from_node_path ?? '' },
  };
}
