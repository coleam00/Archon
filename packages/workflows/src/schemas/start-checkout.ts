/**
 * The checkout a start carries from the run before it, and the run metadata that records it:
 * an ended run's hand-off, the pull request head a start works on, and an asking run's checkout.
 */
import { prRefSchema } from '@archon/forge';
import { z } from 'zod';

/**
 * A checkout one run hands the next: `branch` at `commit`, kept in the estate of run
 * `runId`. That is the ended run, or, when the ended run worked on a copy, the run the
 * copy was taken from, so a check's end hands on the build's branch and not its own.
 */
export const checkoutHandoffSchema = z.object({
  runId: z.string().min(1),
  branch: z.string().min(1),
  commit: z.string().regex(/^[0-9a-f]{40,64}$/, 'Expected a full commit id'),
});
export type CheckoutHandoff = z.infer<typeof checkoutHandoffSchema>;

/** The checkout a run left when it ended, read for a binding that takes it: the hand-off, or why there is none. */
export const endedCheckoutSchema = z.union([
  z.object({ handoff: checkoutHandoffSchema }).strict(),
  z.object({ refused: z.string().min(1) }).strict(),
]);
export type EndedCheckout = z.infer<typeof endedCheckoutSchema>;

/**
 * A worktree whose HEAD is not on the branch its run is held to: `current` is the branch it
 * is on, or null for a detached HEAD. The completion check fails the run on it, and the
 * next start's hand-off refuses it.
 */
export interface OffBranch {
  path: string;
  branch: string;
  current: string | null;
}

/** The words that name an off-branch worktree, after its subject: "is on 'X', not its branch 'Y'". */
export function offBranchPhrase({ branch, current }: OffBranch): string {
  return `is on ${current ? `'${current}'` : 'a detached HEAD'}, not its branch '${branch}'`;
}

/**
 * Run metadata key of a run started on a hand-off, and the lane it got: `continue` works
 * on the hand-off's branch (a stage that mutates its checkout), `copy` works in a checkout
 * of its own cut at the hand-off's commit (a stage with `mutates_checkout: false`).
 */
export const CHECKOUT_HANDOFF_METADATA_KEY = 'checkout_handoff';
export const checkoutHandoffRunMetadataSchema = checkoutHandoffSchema.extend({
  lane: z.enum(['continue', 'copy']),
});
export type CheckoutHandoffRunMetadata = z.infer<typeof checkoutHandoffRunMetadataSchema>;

/**
 * The hand-off a run was started on, or undefined when it was not. A value that does not
 * parse throws: reading it as no hand-off would start the run somewhere it was not given.
 */
export function readCheckoutHandoff(run: {
  id: string;
  metadata: Readonly<Record<string, unknown>> | null | undefined;
}): CheckoutHandoffRunMetadata | undefined {
  const value = run.metadata?.[CHECKOUT_HANDOFF_METADATA_KEY];
  if (value === undefined) return undefined;
  const parsed = checkoutHandoffRunMetadataSchema.safeParse(value);
  if (!parsed.success)
    throw new Error(`Run '${run.id}' has an invalid ${CHECKOUT_HANDOFF_METADATA_KEY}`);
  return parsed.data;
}

/**
 * The hand-off a run was started on, or undefined when absent or unreadable. Use on read-only
 * paths such as attention where an invalid record must not fail the whole read.
 */
export function tryReadCheckoutHandoff(run: {
  metadata: Readonly<Record<string, unknown>> | null | undefined;
}): CheckoutHandoffRunMetadata | undefined {
  const value = run.metadata?.[CHECKOUT_HANDOFF_METADATA_KEY];
  if (value === undefined) return undefined;
  const parsed = checkoutHandoffRunMetadataSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

/** The pull request a `checkout: pr-head` binding starts on; see the intent's `checkoutPr`. */
export const checkoutPrSchema = prRefSchema;

/**
 * Run metadata key of a run started on a pull request's head by a `checkout: pr-head`
 * binding: the pull request, the head commit the forge reported when the start was
 * prepared, and the ref the run's checkout fetched it through. The run works in a checkout
 * of its own with a detached HEAD at `commit`: no branch of the checkout tracks the
 * contributor's, so an ordinary `git push` has nothing to send there. The record is never rewritten: a head that moves later leaves it
 * naming the commit the run read.
 */
export const PR_HEAD_METADATA_KEY = 'pr_head';
export const prHeadRunMetadataSchema = z.object({
  pr: checkoutPrSchema,
  commit: z.string().regex(/^[0-9a-f]{40,64}$/, 'Expected a full commit id'),
  ref: z.string().regex(/^refs\/\S+$/, 'Expected a full ref name'),
});
export type PrHeadRunMetadata = z.infer<typeof prHeadRunMetadataSchema>;

/**
 * The pull-request head a run was started on, or undefined when it was not. A value that
 * does not parse throws: reading it as none would start the run from the base branch.
 */
export function readPrHead(run: {
  id: string;
  metadata: Readonly<Record<string, unknown>> | null | undefined;
}): PrHeadRunMetadata | undefined {
  const value = run.metadata?.[PR_HEAD_METADATA_KEY];
  if (value === undefined) return undefined;
  const parsed = prHeadRunMetadataSchema.safeParse(value);
  if (!parsed.success) throw new Error(`Run '${run.id}' has an invalid ${PR_HEAD_METADATA_KEY}`);
  return parsed.data;
}

/**
 * Where a top-level run is started again: from its record (`workflow restart`), or,
 * for a run started on a pull request's head, from its binding, which reads the head again. A
 * restart from the record has no lane that fetches a head, so it would run on the base branch;
 * the restart route refuses it, an unreadable head record included.
 */
export function restartFrom(run: {
  metadata: Readonly<Record<string, unknown>> | null | undefined;
}): 'record' | 'binding' {
  return run.metadata?.[PR_HEAD_METADATA_KEY] === undefined ? 'record' : 'binding';
}

/**
 * Run metadata key of the checkout a run left for the start that follows it later: a run
 * that completed leaving asks while an asks-settled binding with `checkout: "asking-run"`
 * matched it, or any run that completed leaving waits, which a wake binding with
 * `checkout: "waiting-run"` may hand on (the name predates waits). It holds the checkout
 * read at completion and the worktree that holds it (the run's own, or for a run that
 * worked on a copy, the one its source left). The settling or waking transaction, and for
 * asks the started run's execution, refuse the hand-off when that worktree is gone, so the
 * checkout is never recreated.
 */
export const ASKS_CHECKOUT_METADATA_KEY = 'asks_checkout';

/**
 * A record that carries `refused` is a refusal, whatever else it carries: its hand-off is
 * never read, and a refusal without a valid reason does not parse.
 */
export const asksCheckoutSchema = z.preprocess(
  value =>
    typeof value === 'object' && value !== null && 'refused' in value
      ? { refused: value.refused }
      : value,
  z.union([
    z.object({ refused: z.string().min(1) }),
    z.object({ handoff: checkoutHandoffSchema, worktree: z.string().min(1) }),
  ])
);
export type AsksCheckout = z.infer<typeof asksCheckoutSchema>;

/** The metadata that records an asking run's checkout. */
export function asksCheckoutMetadata(checkout: AsksCheckout): Record<string, AsksCheckout> {
  return { [ASKS_CHECKOUT_METADATA_KEY]: checkout };
}

/**
 * The checkout an asking or waiting run recorded, or undefined when it recorded none. A
 * value that does not parse reads as a refusal, not a throw: this runs inside the
 * transaction that closes an ask or accepts a receipt, and a throw there would refuse the
 * operator's answer or the event.
 */
export function readAsksCheckout(run: {
  id: string;
  metadata: Readonly<Record<string, unknown>>;
}): AsksCheckout | undefined {
  const value = run.metadata[ASKS_CHECKOUT_METADATA_KEY];
  if (value === undefined) return undefined;
  const parsed = asksCheckoutSchema.safeParse(value);
  return parsed.success
    ? parsed.data
    : { refused: `run '${run.id}' has an invalid recorded ${ASKS_CHECKOUT_METADATA_KEY}` };
}
