import { ZodError } from 'zod';
import {
  checkoutHolderIds,
  decideCheckout,
  holdsCheckout,
  type CheckoutCandidate,
} from '../checkout-rule';
import { atCheckout, type ReusableCheckout } from '../checkout-keys';
import { isTerminalRunStatus, type WorkflowRun } from '../schemas/workflow-run';
import {
  claimedCheckout,
  type CheckoutClaimedRun,
  type CheckoutUse,
  type StoredCheckoutPath,
} from '../store';
import type { AdmissionTransaction } from './admission-transaction';
import { listRunSnapshots } from './commit';

/** What a claim's checkout decision gives the claimed run, or the run that refuses it. */
export type CheckoutClaim =
  | { heldBy: { runId: string; path: string; heldByCaller: boolean } }
  | ({ heldBy?: undefined } & Pick<CheckoutClaimedRun, 'checkoutShared'>);

/**
 * Decide the checkout of `run`, about to become `running` in this transaction
 * (`decideCheckout`). One that recorded none is placed at `use.workingPath` (`CheckoutUse`). It
 * reads every run's snapshot, as resource admission does.
 */
export async function claimCheckout(
  root: string,
  admission: Pick<AdmissionTransaction, 'request' | 'heldRuns'>,
  listReusableCheckouts: () => Promise<readonly ReusableCheckout[]>,
  run: WorkflowRun,
  use: CheckoutUse = {}
): Promise<CheckoutClaim> {
  const path = run.working_path ?? use.workingPath;
  if (use.mutatesCheckout === false || path === undefined) return {};
  const at = claimedCheckout(path, use);
  const snapshots = await listRunSnapshots(root);
  snapshots.sort((a, b) => a.started_at.getTime() - b.started_at.getTime());
  const held = await admission.heldRuns();
  const candidates: CheckoutCandidate[] = [];
  for (const other of snapshots)
    if (
      (!isTerminalRunStatus(other.status) || held.has(other.id)) &&
      other.id !== run.id &&
      (other.working_path === null || atCheckout(other.working_path, at))
    )
      candidates.push({
        ...other,
        ...(await admittedLaunch(admission, other)),
        held: held.has(other.id),
      });
  const decision = decideCheckout({
    id: run.id,
    path: at,
    holders: checkoutHolderIds(at, candidates, await listReusableCheckouts()),
    runs: new Map([...snapshots, { ...run, working_path: path }].map(row => [row.id, row])),
    alreadyHolds:
      run.working_path !== null &&
      holdsCheckout({
        status: run.status,
        admitted: (await admittedLaunch(admission, run)).admitted,
        held: held.has(run.id),
      }),
    ...(use.callerRunId === undefined ? {} : { callerRunId: use.callerRunId }),
  });
  return decision.heldBy === undefined
    ? { checkoutShared: decision.shared }
    : { heldBy: { runId: decision.heldBy, path, heldByCaller: decision.heldByCaller } };
}

/** Whether a pending run was admitted, and the launch that says where an unplaced one will work. */
async function admittedLaunch(
  admission: Pick<AdmissionTransaction, 'request'>,
  run: Pick<WorkflowRun, 'id' | 'status'>
): Promise<Pick<CheckoutCandidate, 'admitted' | 'launch'>> {
  if (run.status !== 'pending') return { admitted: false };
  try {
    const request = await admission.request(run.id);
    return request?.status === 'admitted'
      ? { admitted: true, launch: request.launch }
      : { admitted: false };
  } catch (error) {
    if (!(error instanceof ZodError || error instanceof SyntaxError)) throw error;
    // Only admission writes both a run and its request, so the run keeps the path it records.
    return { admitted: true };
  }
}

/**
 * The checkout paths the file store holds for live work (`ICheckoutPathStore`), read without its
 * lock: each run that is not terminal or that a run hold keeps, by its recorded path or else its
 * admitted launch's, and each registered worktree.
 */
export async function listCheckoutPaths(
  root: string,
  admission: Pick<AdmissionTransaction, 'request' | 'heldRuns'>,
  listReusableCheckouts: () => Promise<readonly ReusableCheckout[]>
): Promise<StoredCheckoutPath[]> {
  const paths = new Map<string, boolean>();
  for (const checkout of await listReusableCheckouts()) paths.set(checkout.workingPath, true);
  const held = await admission.heldRuns();
  for (const run of await listRunSnapshots(root)) {
    if (isTerminalRunStatus(run.status) && !held.has(run.id)) continue;
    const path = run.working_path ?? (await admittedLaunch(admission, run)).launch?.execution.cwd;
    if (path !== undefined && !paths.has(path)) paths.set(path, false);
  }
  return [...paths].map(([path, worktree]) => ({ path, worktree }));
}
