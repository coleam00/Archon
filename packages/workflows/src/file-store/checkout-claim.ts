import { ZodError } from 'zod';
import {
  checkoutHolderIds,
  decideCheckout,
  holdsCheckout,
  type CheckoutCandidate,
} from '../checkout-rule';
import { sameCheckout, type ReusableCheckout } from '../checkout-keys';
import { isTerminalRunStatus, type WorkflowRun } from '../schemas/workflow-run';
import type { CheckoutClaimedRun, CheckoutUse } from '../store';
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
  admission: Pick<AdmissionTransaction, 'request'>,
  listReusableCheckouts: () => Promise<readonly ReusableCheckout[]>,
  run: WorkflowRun,
  use: CheckoutUse = {}
): Promise<CheckoutClaim> {
  const path = run.working_path ?? use.workingPath;
  if (use.mutatesCheckout === false || path === undefined) return {};
  const snapshots = await listRunSnapshots(root);
  snapshots.sort((a, b) => a.started_at.getTime() - b.started_at.getTime());
  const candidates: CheckoutCandidate[] = [];
  for (const other of snapshots)
    if (
      !isTerminalRunStatus(other.status) &&
      other.id !== run.id &&
      (other.working_path === null || sameCheckout(other.working_path, path))
    )
      candidates.push({ ...other, ...(await admittedLaunch(admission, other)) });
  const decision = decideCheckout({
    id: run.id,
    path,
    holders: checkoutHolderIds(path, candidates, await listReusableCheckouts()),
    runs: new Map([...snapshots, { ...run, working_path: path }].map(row => [row.id, row])),
    alreadyHolds:
      run.working_path !== null &&
      holdsCheckout({
        status: run.status,
        admitted: (await admittedLaunch(admission, run)).admitted,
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
