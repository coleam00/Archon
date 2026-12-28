/**
 * The checkout decision (`decideCheckout`) of a run about to become `running`, read and taken
 * in the transaction that moves it.
 */
import { onePath } from '@archon/workflows/checkout-keys';
import {
  decideCheckout,
  holdsCheckout,
  sharesCheckout,
  type CheckoutRun,
} from '@archon/workflows/checkout-rule';
import type { WorkflowRun, WorkflowRunStatus } from '@archon/workflows/schemas/workflow-run';
import {
  CheckoutHeldError,
  claimedCheckout,
  movedCheckoutRefusal,
  type CheckoutClaimedRun,
  type CheckoutUse,
} from '@archon/workflows/store';
import { readStartHolders } from './isolation-env-users';
import { lockAdmission, type TransactionQuery } from './resource-slots';
import { normalizeMetadata } from './workflow-run-normalization';
import { sqlInList } from './sql-in-list';

/** The run that holds the checkout, or what the claimed run records of sharing it. */
export type CheckoutClaim =
  | { heldBy: { runId: string; path: string; heldByCaller: boolean } }
  | ({ heldBy?: undefined } & Pick<CheckoutClaimedRun, 'checkoutShared'>);

/**
 * Decide the checkout of run `id`, which this transaction moves to `running` from `from`. A
 * run that recorded none is placed at `use.workingPath` (`CheckoutUse`). One that does not
 * mutate its checkout, or has neither path, is not judged. Takes `lockAdmission`, so
 * the caller must not hold it shared.
 */
export async function claimCheckout(
  query: TransactionQuery,
  id: string,
  from: WorkflowRunStatus,
  use: CheckoutUse = {}
): Promise<CheckoutClaim> {
  if (use.mutatesCheckout === false) return {};
  await lockAdmission(query);
  const run = (
    await query<{ working_path: string | null; request_id: string | null; held: boolean | number }>(
      `SELECT w.working_path, q.id AS request_id,
              EXISTS (SELECT 1 FROM remote_agent_run_holds rh WHERE rh.run_id = w.id) AS held
         FROM remote_agent_workflow_runs w
         LEFT JOIN remote_agent_resource_start_requests q ON q.id = w.id AND q.status = 'admitted'
        WHERE w.id = $1`,
      [id]
    )
  ).rows[0];
  const path = run?.working_path ?? use.workingPath;
  if (!run || !path) return {};
  const at = claimedCheckout(path, use);
  const holders = await readStartHolders(query, at);
  const caller = use.callerRunId === undefined ? [] : [use.callerRunId];
  const runs = await withAncestors(query, [id, ...holders, ...caller]);
  const own = runs.get(id);
  if (own) runs.set(id, { ...own, working_path: path });
  const decision = decideCheckout({
    id,
    path: at,
    holders,
    runs,
    alreadyHolds:
      run.working_path !== null &&
      holdsCheckout({
        status: from,
        admitted: run.request_id !== null,
        held: Boolean(run.held),
      }),
    ...(use.callerRunId === undefined ? {} : { callerRunId: use.callerRunId }),
  });
  return decision.heldBy === undefined
    ? { checkoutShared: decision.shared }
    : { heldBy: { runId: decision.heldBy, path, heldByCaller: decision.heldByCaller } };
}

/**
 * Give the pending run this transaction just claimed its checkout: the one it recorded, or
 * `workingPath`, which is then recorded (`CheckoutUse`). `checkout` is the claim's decision
 * (`decideClaim`), read before the write. Throws when the run may not work there: a moved
 * checkout first, then one another run holds.
 */
export async function placeClaimedRun(
  query: TransactionQuery,
  run: WorkflowRun,
  workingPath: string | undefined,
  use: CheckoutUse | undefined,
  { heldBy, ...checkout }: CheckoutClaim
): Promise<CheckoutClaimedRun> {
  const moved = movedCheckoutRefusal(run, workingPath, use);
  if (moved) throw moved;
  if (heldBy) throw new CheckoutHeldError(run.id, heldBy.runId, heldBy.path, heldBy.heldByCaller);
  if (run.working_path !== null || workingPath === undefined) return { ...run, ...checkout };
  await query('UPDATE remote_agent_workflow_runs SET working_path = $2 WHERE id = $1', [
    run.id,
    workingPath,
  ]);
  return { ...run, working_path: workingPath, ...checkout };
}

/**
 * The runs at `path` that never keep sub-run `id` out of it (`sharesCheckout`). Read under
 * `lockAdmission`, for the slot the sub-run takes before its claim.
 */
export async function checkoutSharers(
  query: TransactionQuery,
  id: string,
  path: string
): Promise<ReadonlySet<string>> {
  const at = onePath(path);
  const holders = await readStartHolders(query, at);
  const runs = await withAncestors(query, [id, ...holders]);
  return new Set(holders.filter(holder => sharesCheckout(id, holder, at, runs)));
}

/** The runs `ids` and their ancestors, by id, one primary-key read per generation. */
async function withAncestors(
  query: TransactionQuery,
  ids: readonly string[]
): Promise<Map<string, CheckoutRun>> {
  const runs = new Map<string, CheckoutRun>();
  let next = [...new Set(ids)];
  while (next.length > 0) {
    const params: unknown[] = [];
    const named = sqlInList(params, next);
    const { rows } = await query<{
      id: string;
      parent_run_id: string | null;
      working_path: string | null;
      metadata: unknown;
    }>(
      `SELECT id, parent_run_id, working_path, metadata FROM remote_agent_workflow_runs
        WHERE id IN (${named})`,
      params
    );
    for (const row of rows) {
      const id = String(row.id);
      runs.set(id, {
        id,
        parent_run_id: row.parent_run_id === null ? null : String(row.parent_run_id),
        working_path: row.working_path,
        metadata: normalizeMetadata(row.metadata, { workflowRunId: id }),
      });
    }
    next = [
      ...new Set(
        rows.flatMap(row =>
          row.parent_run_id === null || runs.has(String(row.parent_run_id))
            ? []
            : [String(row.parent_run_id)]
        )
      ),
    ];
  }
  return runs;
}
