import { resolve } from 'node:path';
import type { WorkflowRun } from '../schemas/workflow-run';

/** How a claimed run uses its checkout. */
export interface CheckoutUse {
  /**
   * The workflow's `mutates_checkout`. False takes the run past the checkout rule: it may join
   * a checkout another run holds. Absent means true.
   */
  mutatesCheckout?: boolean;
  /**
   * The directory a resumed run continues in. A run that recorded no checkout (it failed before
   * its claim) is placed here: the resume decides this path and records it, as a claim does.
   * One that recorded another is refused (`movedCheckoutRefusal`). A claim takes its own path.
   */
  workingPath?: string;
}

/** The refusal of a resume that would move a run out of the checkout it recorded. */
export function movedCheckoutRefusal(
  run: Pick<WorkflowRun, 'id' | 'working_path'>,
  cwd: string | undefined
): Error | undefined {
  return run.working_path === null ||
    cwd === undefined ||
    resolve(run.working_path) === resolve(cwd)
    ? undefined
    : new Error(
        `Run '${run.id}' resumes only in the checkout it recorded, not in another directory.`
      );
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
