/**
 * The head a `checkout: pr-head` start checks out, read through the forge's `pr.head` the
 * way the run's own forge calls go (`forgeThroughCli`), before the start takes a slot.
 */
import type { PrRef } from '@archon/forge';
import {
  forgeThroughCli,
  type ForgeCliContext,
  type ForgeRequirementFailure,
} from './run-forge-access';
import {
  prHeadRunMetadataSchema,
  type ForgeRefusalFailure,
  type PrHeadRunMetadata,
} from './schemas/resource-start';

/**
 * The forge could not say where a pull request's head is, so the start is refused: never
 * started on the base branch instead. `failure` holds only typed reasons and text written
 * to be shown, so preparation stores it as the binding's forge refusal.
 */
export class PrHeadUnavailableError extends Error {
  constructor(
    readonly pr: PrRef,
    readonly failure: ForgeRefusalFailure
  ) {
    const remedy = failure.remedy === undefined ? '' : ` ${failure.remedy}`;
    super(
      `Pull request #${String(pr.number)} of ${pr.repo.host}/${pr.repo.path}: its head cannot be read: ` +
        `${failure.message} (${failure.reason}).${remedy}`
    );
    this.name = 'PrHeadUnavailableError';
  }
}

/**
 * Read `pr`'s head through `pr.head`. A plugin that does not advertise the operation, a
 * pull request the forge does not have, and a call that could not answer each refuse with
 * the forge's own reason.
 */
export async function resolvePrHead(
  context: ForgeCliContext | ForgeRequirementFailure,
  pr: PrRef,
  call: typeof forgeThroughCli = forgeThroughCli
): Promise<PrHeadRunMetadata> {
  if ('reason' in context) throw new PrHeadUnavailableError(pr, context);
  const answer = await call('pr.head', { ref: pr }, context);
  if ('unanswered' in answer)
    throw new PrHeadUnavailableError(pr, { reason: 'check_failed', message: answer.unanswered });
  const { response } = answer;
  if (!response.ok) {
    const { error, remedy } = response;
    throw new PrHeadUnavailableError(pr, {
      reason: error.kind,
      message: error.message,
      ...(error.kind === 'unsupported_op' ? { unsupported: ['pr.head'] } : {}),
      ...(remedy === undefined ? {} : { remedy }),
    });
  }
  const { result } = response;
  const head =
    result.op === 'pr.head'
      ? prHeadRunMetadataSchema.safeParse({
          pr,
          commit: result.value.revision,
          ref: result.value.ref,
        })
      : undefined;
  if (!head?.success)
    throw new PrHeadUnavailableError(pr, {
      reason: 'check_failed',
      message: 'the forge did not answer with a full commit id for the head',
    });
  return head.data;
}
