import { ZodError } from 'zod';
import {
  adoptsCheckout,
  checkoutHolderIds,
  decideCheckout,
  holdsCheckout,
  type CheckoutCandidate,
} from '../checkout-rule';
import type { ReusableCheckout } from '../checkout-keys';
import { isTerminalRunStatus, type WorkflowRun } from '../schemas/workflow-run';
import type { CheckoutClaimedRun, CheckoutUse } from '../store';
import type { AdmissionTransaction } from './admission-transaction';
import { listRunSnapshots } from './commit';

/** What a claim's checkout decision gives the claimed run, or the run that refuses it. */
export type CheckoutClaim =
  | { heldBy: { runId: string; path: string } }
  | ({ heldBy?: undefined } & Pick<CheckoutClaimedRun, 'checkoutShared'>);

/**
 * Decide the checkout of `run`, about to become `running` in this transaction
 * (`decideCheckout`). It reads every run's snapshot, as resource admission does.
 */
export async function claimCheckout(
  root: string,
  admission: Pick<AdmissionTransaction, 'request'>,
  listReusableCheckouts: () => Promise<readonly ReusableCheckout[]>,
  run: WorkflowRun,
  use: CheckoutUse = {},
  fallbackPath?: string
): Promise<CheckoutClaim> {
  const path = run.working_path ?? fallbackPath;
  if (path === undefined) return {};
  const reusable = await listReusableCheckouts();
  const readOnly = use.mutatesCheckout === false;
  // One that only reads joins a held checkout, unless it starts by adopting a worktree.
  const joins = (): boolean =>
    run.status !== 'pending' ||
    !adoptsCheckout(run.metadata) ||
    !reusable.some(env => env.workingPath === path);
  if (readOnly && joins()) return {};
  const snapshots = await listRunSnapshots(root);
  snapshots.sort((a, b) => a.started_at.getTime() - b.started_at.getTime());
  const candidates: CheckoutCandidate[] = [];
  for (const other of snapshots)
    if (
      !isTerminalRunStatus(other.status) &&
      other.id !== run.id &&
      (other.working_path === null || other.working_path === path)
    )
      candidates.push({ ...other, ...(await admittedLaunch(admission, other)) });
  const decision = decideCheckout({
    id: run.id,
    path,
    holders: checkoutHolderIds(path, candidates, reusable),
    runs: new Map([...snapshots, { ...run, working_path: path }].map(row => [row.id, row])),
    alreadyHolds:
      !readOnly &&
      holdsCheckout({
        status: run.status,
        admitted: (await admittedLaunch(admission, run)).admitted,
      }),
  });
  if (decision.heldBy !== undefined) return { heldBy: { runId: decision.heldBy, path } };
  return readOnly ? {} : { checkoutShared: decision.shared };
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
