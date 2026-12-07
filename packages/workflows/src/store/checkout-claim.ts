import { realpath } from 'node:fs/promises';
import { sameCheckout } from '../checkout-keys';
import type { WorkflowRun } from '../schemas/workflow-run';
import { CheckoutMovedError } from './errors';

/**
 * How a claimed or resumed run uses its checkout.
 *
 * One rule places a run, at its claim and at its resume. A run holds only a checkout it
 * recorded, so one that recorded none does not hold its directory yet, even if its start was
 * admitted: admission knew a branch, not a path. The claim or resume decides that directory
 * under the admission lock and records it. A run that recorded a checkout works only there
 * (`movedCheckoutRefusal`).
 */
export interface CheckoutUse {
  /**
   * The workflow's `mutates_checkout`. False takes the run past the checkout rule: it may join
   * a checkout another run holds. Absent means true.
   */
  mutatesCheckout?: boolean;
  /**
   * The directory a resumed run continues in. A claim takes it as its own argument.
   */
  workingPath?: string;
  /**
   * The run whose node started this one in the foreground. A claim whose checkout that run,
   * or one of its ancestors, holds is refused (`CheckoutHeldError.heldByCaller`): the start
   * would wait for the run that waits for it.
   */
  callerRunId?: string;
}

/**
 * `cwd` as the run recorded it, when both paths lead to one directory through a link. The
 * engine asks before it claims or resumes, so a store compares text and reads no file under
 * its lock. A path that does not resolve is left as it is.
 */
export async function recordedSpelling(
  { working_path: recorded }: Pick<WorkflowRun, 'working_path'>,
  cwd: string
): Promise<string> {
  if (recorded === null || sameCheckout(recorded, cwd)) return cwd;
  const [from, to] = await Promise.all(
    [recorded, cwd].map(path => realpath(path).catch(() => undefined))
  );
  return from !== undefined && from === to ? recorded : cwd;
}

/**
 * The refusal of a claim or resume in `cwd` of a run that recorded another checkout. Compares
 * text: see `recordedSpelling`.
 */
export function movedCheckoutRefusal(
  run: Pick<WorkflowRun, 'id' | 'working_path'>,
  cwd: string | undefined
): CheckoutMovedError | undefined {
  return run.working_path === null || cwd === undefined || sameCheckout(run.working_path, cwd)
    ? undefined
    : new CheckoutMovedError(run.id);
}

/** A run its store just made `running`, with what the claim's checkout decision found. */
export type CheckoutClaimedRun = WorkflowRun & {
  /**
   * False when the run has its checkout to itself (`decideCheckout`). Never stored, and absent
   * when the rule did not judge the run, which reads as not alone.
   */
  checkoutShared?: boolean;
};

export const checkoutUse = (workflow: { mutates_checkout?: boolean }): CheckoutUse => ({
  mutatesCheckout: workflow.mutates_checkout !== false,
});
