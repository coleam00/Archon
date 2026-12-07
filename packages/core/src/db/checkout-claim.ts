/**
 * The checkout decision (`decideCheckout`) of a run about to become `running`, read and taken
 * in the transaction that moves it.
 */
import {
  adoptsCheckout,
  decideCheckout,
  holdsCheckout,
  sharesCheckout,
  type CheckoutRun,
} from '@archon/workflows/checkout-rule';
import type { WorkflowRunStatus } from '@archon/workflows/schemas/workflow-run';
import type { CheckoutClaimedRun, CheckoutUse } from '@archon/workflows/store';
import { readStartHolders } from './isolation-env-users';
import { lockAdmission, type TransactionQuery } from './resource-slots';
import { readReusableCheckouts } from './reusable-checkouts';
import { normalizeMetadata } from './workflow-run-normalization';

/** The run that holds the checkout, or what the claimed run records of sharing it. */
export type CheckoutClaim =
  | { heldBy: { runId: string; path: string } }
  | ({ heldBy?: undefined } & Pick<CheckoutClaimedRun, 'checkoutShared'>);

/**
 * Decide the checkout of run `id`, which this transaction moves to `running` from `from`. A
 * run that records none is not judged, and one that does not mutate it only when it starts by
 * adopting a worktree (`adoptsCheckout`). Takes `lockAdmission` for a run it judges, so the
 * caller must not hold it shared (`claimAdmissionRefusal`).
 */
export async function claimCheckout(
  query: TransactionQuery,
  id: string,
  from: WorkflowRunStatus,
  use: CheckoutUse = {}
): Promise<CheckoutClaim> {
  const readOnly = use.mutatesCheckout === false;
  if (readOnly && from !== 'pending') return {};
  if (!readOnly) await lockAdmission(query);
  const run = (
    await query<{ working_path: string | null; metadata: unknown; request_id: string | null }>(
      `SELECT w.working_path, w.metadata, q.id AS request_id
         FROM remote_agent_workflow_runs w
         LEFT JOIN remote_agent_resource_start_requests q ON q.id = w.id AND q.status = 'admitted'
        WHERE w.id = $1`,
      [id]
    )
  ).rows[0];
  const path = run?.working_path;
  if (!path) return {};
  if (readOnly) {
    if (!adoptsCheckout(normalizeMetadata(run.metadata, { workflowRunId: id }))) return {};
    await lockAdmission(query);
    if (!(await readReusableCheckouts(query)).some(env => env.workingPath === path)) return {};
  }
  const holders = await readStartHolders(query, path);
  const decision = decideCheckout({
    id,
    path,
    holders,
    runs: await withAncestors(query, [id, ...holders]),
    alreadyHolds: !readOnly && holdsCheckout({ status: from, admitted: run.request_id !== null }),
  });
  if (decision.heldBy !== undefined) return { heldBy: { runId: decision.heldBy, path } };
  return readOnly ? {} : { checkoutShared: decision.shared };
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
  const holders = await readStartHolders(query, path);
  const runs = await withAncestors(query, [id, ...holders]);
  return new Set(holders.filter(holder => sharesCheckout(id, holder, path, runs)));
}

/** The runs `ids` and their ancestors, by id, one primary-key read per generation. */
async function withAncestors(
  query: TransactionQuery,
  ids: readonly string[]
): Promise<Map<string, CheckoutRun>> {
  const runs = new Map<string, CheckoutRun>();
  let next = [...new Set(ids)];
  while (next.length > 0) {
    const named = next.map((_, index) => `$${String(index + 1)}`).join(', ');
    const { rows } = await query<{
      id: string;
      parent_run_id: string | null;
      working_path: string | null;
      metadata: unknown;
    }>(
      `SELECT id, parent_run_id, working_path, metadata FROM remote_agent_workflow_runs
        WHERE id IN (${named})`,
      next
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
