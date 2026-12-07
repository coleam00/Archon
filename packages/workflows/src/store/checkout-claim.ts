import type { WorkflowRun } from '../schemas/workflow-run';

/** How a claimed run uses its checkout. */
export interface CheckoutUse {
  /**
   * The workflow's `mutates_checkout`. False takes the run past the checkout rule: it may join
   * a checkout another run holds. Absent means true.
   */
  mutatesCheckout?: boolean;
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
