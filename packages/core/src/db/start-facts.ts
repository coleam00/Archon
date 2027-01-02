/**
 * The facts `decideStart` reads in the SQL store. Each reader takes `lockAdmission` only when its
 * fact needs one, so a start that no rule can hold takes no exclusive lock it did not take
 * before. Lock order: run row, checkout records, admission, slot.
 */
import type { WorkflowRunStatus } from '@archon/workflows/schemas/workflow-run';
import { itemHolder, itemHolders } from '@archon/workflows/item-hold';
import type { ResourceSlotOccupancy } from '@archon/workflows/resource-start-store';
import { decideStart, type RunLimitFact, type StartFacts } from '@archon/workflows/start-admission';
import {
  StartHeldError,
  RunLimitError,
  WorkflowItemHeldError,
  type CheckoutUse,
} from '@archon/workflows/store';
import {
  checkedAdmissionConfig,
  loadAdmissionConfig,
  type AdmissionConfig,
} from '../config/concurrency-config';
import { claimCheckout, type CheckoutClaim } from './checkout-claim';
import {
  countedTrees,
  liveItemRuns,
  lockAdmission,
  shareAdmissionWithoutLimit,
  type AdmissionFacts,
  type TransactionQuery,
} from './resource-slots';
import { readHostDecision } from './run-room';
import { readHoldCover } from './holds';

/**
 * Who holds the item of `runId` for its workflow, as the refusal that names them. Only a
 * top-level run on an item in one of `statuses` is read, and only then is `lockAdmission`
 * taken, so the read and the caller's write are one admission decision.
 */
export async function readItemHold(
  query: TransactionQuery,
  runId: string,
  statuses: readonly WorkflowRunStatus[]
): Promise<WorkflowItemHeldError | undefined> {
  const run = (
    await query<{ workflow_name: string; item_id: string; status: WorkflowRunStatus; key: string }>(
      `SELECT w.workflow_name, w.item_id, w.status, i.key
         FROM remote_agent_workflow_runs w JOIN remote_agent_items i ON i.id = w.item_id
        WHERE w.id = $1 AND w.parent_run_id IS NULL`,
      [runId]
    )
  ).rows[0];
  if (!run || !statuses.includes(run.status)) return undefined;
  await lockAdmission(query);
  const itemId = String(run.item_id);
  // Leave `runId` out before choosing the oldest holder: an admitted pending run holds the
  // item itself and would otherwise hide a newer holder (one an older binary admitted).
  const others = (await liveItemRuns(query, itemId)).filter(other => other.id !== runId);
  const holder = itemHolder(itemHolders(others), {
    runId,
    workflow: run.workflow_name,
    itemId,
  });
  return holder === undefined
    ? undefined
    : new WorkflowItemHeldError(runId, holder, run.workflow_name, run.key);
}

/** The root of the run tree `runId` belongs to. */
async function treeRoot(query: TransactionQuery, runId: string): Promise<string | undefined> {
  const root = await query<{ id: string }>(
    `WITH RECURSIVE up(id, parent_run_id) AS (
       SELECT id, parent_run_id FROM remote_agent_workflow_runs WHERE id = $1
       UNION
       SELECT p.id, p.parent_run_id FROM remote_agent_workflow_runs p
         JOIN up ON p.id = up.parent_run_id
     )
     SELECT id FROM up WHERE parent_run_id IS NULL`,
    [runId]
  );
  return root.rows[0] === undefined ? undefined : String(root.rows[0].id);
}

/**
 * The run limit in `config` as run `runId` meets it: absent while its tree already counts
 * (`countedTrees`), since it executes inside its tree's place, and when no limit is set. An
 * admitted root, any sub-run of a counted tree, and a paused root therefore pass; a hand start,
 * a failed tree's resume, and a sub-run created or recovered after its whole tree ended need
 * room. Without a `runId`, the fact for a new start, which no tree holds yet. Takes
 * `lockAdmission` only when a limit is set. `config` is read before the transaction's lock and
 * checked here (`checkedAdmissionConfig`). A config that cannot be read is carried, not thrown.
 */
export async function runLimitFact(
  query: TransactionQuery,
  config: AdmissionConfig,
  runId?: string
): Promise<RunLimitFact | undefined> {
  let limit: number | undefined;
  try {
    limit = (await checkedAdmissionConfig(config)).runLimit();
  } catch (error) {
    return { unreadable: error };
  }
  if (limit === undefined) return undefined;
  await lockAdmission(query);
  const trees = await countedTrees(query);
  const root = runId === undefined ? undefined : await treeRoot(query, runId);
  if (root !== undefined && trees.includes(root)) return undefined;
  return { limit, trees };
}

/**
 * The run limit as a new start of `hostId` on `resource` meets it, `slot` as the caller read it
 * under its lock: `runLimitFact`, and while
 * the limit has room, the host's queued starts its own decision admits on other resources
 * (`ahead`), which go first.
 */
export async function newStartRunLimitFact(
  query: TransactionQuery,
  facts: AdmissionFacts,
  { hostId, resource }: { hostId: string; resource: string },
  slot: ResourceSlotOccupancy
): Promise<RunLimitFact | undefined> {
  const fact = await runLimitFact(query, facts.config);
  if (fact === undefined || 'unreadable' in fact || fact.trees.length >= fact.limit) return fact;
  const ahead = (
    await readHostDecision(query, facts, hostId, fact, { known: { resource, slot } })
  ).flatMap(verdict =>
    verdict.verdict === 'admit' && verdict.resource !== resource ? [verdict.start] : []
  );
  return { ...fact, ahead };
}

/**
 * Decide the claim of pending run `id` (`decideStart`) and throw what holds it, except a held
 * checkout. That is returned for the claim to throw after its own refusals (a released or moved
 * checkout, a revoked admission), which come before it. A run no longer pending is not decided:
 * the claim's write misses it.
 *
 * Holds apply to a pending top-level run that nothing admitted (it has no start request); a run
 * admitted before a hold, and a child of a running parent, are not new work and are never
 * held. This owns how a claim takes the admission lock. A hand start of a
 * `mutates_checkout: false` workflow with no item, on an install with no run limit, is decided
 * by holds alone: it holds the lock shared (`shareAdmissionWithoutLimit`), so such claims do
 * not queue behind each other, and hold writers take it exclusive, so none commits after a hold
 * that keeps it. Every other claim decides under the exclusive lock. The config is read before
 * either lock (`loadAdmissionConfig`) and checked once it is granted.
 */
export async function decideClaim(
  query: TransactionQuery,
  id: string,
  use: CheckoutUse
): Promise<CheckoutClaim> {
  const run = (
    await query<{
      item_id: string | null;
      codebase_id: string | null;
      hand_start: boolean | number;
    }>(
      `SELECT w.item_id, w.codebase_id, (w.parent_run_id IS NULL AND NOT EXISTS (
                SELECT 1 FROM remote_agent_resource_start_requests q WHERE q.id = w.id)) AS hand_start
         FROM remote_agent_workflow_runs w WHERE w.id = $1 AND w.status = 'pending'`,
      [id]
    )
  ).rows[0];
  if (run === undefined) return {};
  const config = await loadAdmissionConfig();
  // Shared only for a hand start no rule but holds can keep out.
  const shared =
    Boolean(run.hand_start) &&
    use.mutatesCheckout === false &&
    run.item_id === null &&
    (await shareAdmissionWithoutLimit(query, config));
  if (Boolean(run.hand_start) && !shared) await lockAdmission(query);
  const holds = run.hand_start
    ? await (await readHoldCover(query)).keeping({
        codebaseId: run.codebase_id,
        itemId: run.item_id,
      })
    : undefined;
  const { item, checkout, facts } = shared
    ? { item: undefined, checkout: {}, facts: {} }
    : await readClaimFacts(query, config, id, use);
  const held = decideStart({ holds, ...facts });
  if (held?.holds === 'hold') throw new StartHeldError(held.by);
  if (held?.holds === 'item' && item) throw item;
  if (held?.holds === 'run-limit') throw new RunLimitError(held.runLimit);
  return checkout;
}

/** The item, checkout and run-limit facts of the claim of pending run `id`. */
async function readClaimFacts(
  query: TransactionQuery,
  config: AdmissionConfig,
  id: string,
  use: CheckoutUse
) {
  const item = await readItemHold(query, id, ['pending']);
  const checkout = await claimCheckout(query, id, 'pending', use);
  // Only a run still pending under the locks meets the limit: one cancelled while it waited
  // learns that from the claim's write.
  const pending = await query(
    "SELECT 1 FROM remote_agent_workflow_runs WHERE id = $1 AND status = 'pending'",
    [id]
  );
  const facts: StartFacts = {
    itemHolder: item?.holderRunId,
    checkoutHolder: checkout.heldBy?.runId,
    runLimit: pending.rows.length > 0 ? await runLimitFact(query, config, id) : undefined,
  };
  return { item, checkout, facts };
}
