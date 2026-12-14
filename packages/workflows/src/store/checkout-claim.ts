import { atCheckout, onePath, type CheckoutPath } from '../checkout-keys';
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
   * Every spelling stored records hold for the directory the claim or resume names, that path
   * first (`CheckoutPath`, `resolveCheckoutPath`). Absent means that path alone.
   */
  spellings?: readonly string[];
  /**
   * The run whose node started this one in the foreground. A claim whose checkout that run,
   * or one of its ancestors, holds is refused (`CheckoutHeldError.heldByCaller`): the start
   * would wait for the run that waits for it.
   */
  callerRunId?: string;
}

/** The checkout a claim or resume names: `path` with the spellings `use` resolved for it. */
export const claimedCheckout = (path: string, use: CheckoutUse | undefined): CheckoutPath =>
  use?.spellings === undefined ? onePath(path) : { path, spellings: use.spellings };

/**
 * The refusal of a claim or resume in `cwd` of a run that recorded another checkout. Compares
 * text, with every spelling of `cwd` (`CheckoutUse.spellings`), so it reads no file.
 */
export function movedCheckoutRefusal(
  run: Pick<WorkflowRun, 'id' | 'working_path'>,
  cwd: string | undefined,
  use?: Pick<CheckoutUse, 'spellings'>
): CheckoutMovedError | undefined {
  return run.working_path === null ||
    cwd === undefined ||
    atCheckout(run.working_path, claimedCheckout(cwd, use))
    ? undefined
    : new CheckoutMovedError(run.id);
}

/** A checkout path as a store holds it; `worktree` marks an active worktree record's path. */
export interface StoredCheckoutPath {
  path: string;
  worktree: boolean;
}

/** The checkout paths a store holds for live work, read before a lock (`resolveCheckoutPath`). */
export interface ICheckoutPathStore {
  /**
   * Every distinct checkout path recorded for work that can still hold one: the working path of
   * a run that is not terminal, an active worktree record, and the launch directory of a start
   * request still queued or admitted. Spelled as stored.
   */
  listCheckoutPaths(): Promise<StoredCheckoutPath[]>;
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
