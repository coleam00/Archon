/**
 * How the trigger operations are spelled on the CLI, as the operator table's `triggerRetry`,
 * `triggerWithdraw` and `triggerRecoverPreparation` take them, and the one offer of a retry
 * (`retryLine`): one spelling for attention, an item's read, a refusal's fix and every
 * command's text. It imports nothing, so a schema module can print it without pulling in the
 * attention text.
 */

/**
 * `archon trigger retry`, by its two targets: a refused start, by the receipt that recorded it
 * (and its binding when the receipt refused several), or a stopped item whose hand-off is
 * incomplete, by its ref. With `grant`, an admin's grant of one more start past the start limit
 * that refused it. One spelling for attention, the causing stage's output and the operation's
 * own messages.
 */
export function retryCommand(
  target: { receipt: string; binding?: string; grant?: true } | { ref: string }
): string {
  if ('ref' in target) return `archon trigger retry --ref ${target.ref}`;
  return `archon trigger retry --receipt ${target.receipt}${target.binding === undefined ? '' : ` --binding ${target.binding}`}${target.grant === true ? ' --grant' : ''}`;
}

/**
 * The retry that moves a refused start on, by its refusal's reason: past a used start limit
 * only an admin's grant does (`--grant`), since the limit refuses a plain retry again; any other
 * is retried plainly once its cause is fixed. Every offer of a retry reads this.
 */
export function refusalRetryCommand(
  target: { receipt: string; binding?: string },
  refusal: { reason: string } | null | undefined
): string {
  return retryCommand(refusal?.reason === 'start_limit' ? { ...target, grant: true } : target);
}

/**
 * The offer to move a refused start on, for one whose start was recorded
 * (`refusedStartRetryable`): every surface that offers it says this, and none claims more. A
 * start refused at its used limit is offered an answer that grants the limit or an admin's
 * granted retry (`refusalRetryCommand`). Whether a run-caused start's trigger file is unchanged
 * is the retry's to check, so the offer names that condition rather than asserting it.
 */
export function retryLine(
  receiptId: string,
  bindingId: string | undefined,
  refusal: { reason: string; limit?: { name: string } } | null | undefined
): string {
  const retry = refusalRetryCommand(
    { receipt: receiptId, ...(bindingId === undefined ? {} : { binding: bindingId }) },
    refusal
  );
  if (refusal?.reason === 'start_limit')
    return `one more start: an answer to an asks-settled binding that grants ${refusal.limit === undefined ? 'its limit' : `'${refusal.limit.name}'`}, or an admin's ${retry}`;
  return `once that is fixed, start it again from its recorded start: ${retry} (a start a run caused starts again only while its trigger file is unchanged since the refusal)`;
}

/**
 * `archon trigger withdraw`: a start that has not run is dropped, by its queued request or by the
 * receipt that recorded it (and its binding when the receipt made several starts).
 */
export function withdrawCommand(id: string, bindingId?: string): string {
  return `archon trigger withdraw --request ${id}${bindingId === undefined ? '' : ` --binding ${bindingId}`}`;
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
