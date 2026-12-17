/**
 * How the trigger operations are spelled on the CLI, as the operator table's `triggerRetry`,
 * `triggerWithdraw` and `triggerRecoverPreparation` take them: one spelling for attention, an
 * item's read, a refusal's fix and every command's text. It imports nothing, so a schema
 * module can print it without pulling in the attention text.
 */

/**
 * `archon trigger retry`, by its two targets: a refused start, by the receipt that recorded it
 * (and its binding when the receipt refused several), or a stopped item whose hand-off is
 * incomplete, by its ref. `grant` admits a start refused at its start limit as one more,
 * granted start of that limit. One spelling for attention, the causing stage's output and the
 * operation's own messages.
 */
export function retryCommand(
  target: { receipt: string; binding?: string; grant?: true } | { ref: string }
): string {
  if ('ref' in target) return `archon trigger retry --ref ${target.ref}`;
  return `archon trigger retry --receipt ${target.receipt}${target.binding === undefined ? '' : ` --binding ${target.binding}`}${target.grant === true ? ' --grant' : ''}`;
}

/** `archon trigger withdraw`: an untouched queued start leaves its queue, its source with it. */
export function withdrawCommand(requestId: string): string {
  return `archon trigger withdraw --request ${requestId}`;
}

/**
 * `archon trigger recover-preparation`: a binding whose preparation owner stopped is pending
 * again, while that owner is still the one recorded.
 */
export function recoverPreparationCommand(target: {
  receipt: string;
  binding: string;
  owner: string;
}): string {
  return `archon trigger recover-preparation --receipt ${target.receipt} --binding ${target.binding} --owner ${target.owner} --yes`;
}
