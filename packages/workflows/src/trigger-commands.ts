/**
 * How the trigger operations are spelled on the CLI, as the operator table's `triggerRetry`,
 * `triggerWithdraw` and `triggerRecoverPreparation` take them, and the one offer of a retry
 * (`retryLine`): one spelling for attention, an item's read, a refusal's fix and every
 * command's text. It imports no text module, so a schema module can print it without pulling in
 * the attention text.
 */
import { OPERATOR_START_BINDING_ID, RESTART_BINDING_ID } from './schemas/resource-start';
import { MAX_LISTED_START_RECEIPTS } from './schemas/start-receipt-limit';

/**
 * The command that makes the start of binding `bindingId` anew when an operator's command, not a
 * trigger file or a source, made it; undefined for any other start.
 */
export function operatorStartCommand(bindingId: string | undefined): string | undefined {
  if (bindingId === OPERATOR_START_BINDING_ID) return 'archon workflow run';
  return bindingId === RESTART_BINDING_ID ? 'archon workflow restart' : undefined;
}

/**
 * `archon trigger retry`, by its two targets: a refused start, by the receipt that recorded it
 * (and its binding when the receipt refused several), or a stopped item whose hand-off is
 * incomplete, by its ref. With `grant`, an admin's grant of one more start past the start limit
 * that refused it. With `sameFault`, every kept message its rule refused for the same fault that
 * came no later than that receipt. One spelling for attention, the causing stage's output and the operation's
 * own messages.
 */
export function retryCommand(
  target: { receipt: string; binding?: string; grant?: true; sameFault?: true } | { ref: string }
): string {
  if ('ref' in target) return `archon trigger retry --ref ${target.ref}`;
  return `archon trigger retry --receipt ${target.receipt}${target.binding === undefined ? '' : ` --binding ${target.binding}`}${target.grant === true ? ' --grant' : ''}${target.sameFault === true ? ' --same-fault' : ''}`;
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
 * The offer to move a refused start on, for one that can be retried
 * (`refusalRetryable`): every surface that offers it says this, and none claims more. A
 * start refused at its used limit is offered an answer that grants the limit or an admin's
 * granted retry (`refusalRetryCommand`), and an event its source rejected one from its kept
 * message. Whether a run-caused start's trigger file is unchanged
 * is the retry's to check, so the offer names that condition rather than asserting it; an
 * operator's own start or restart has no trigger file.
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
  if (refusal?.reason === 'rejected_by_source')
    return `once that is fixed, start it from the message Archon kept, by the binding as it is then: ${retry}`;
  const unchanged =
    operatorStartCommand(bindingId) === undefined
      ? ' (a start a run caused starts again only while its trigger file is unchanged since the refusal)'
      : '';
  return `once that is fixed, start it again from its recorded start: ${retry}${unchanged}`;
}

/**
 * `archon trigger withdraw`: a start that has not run is dropped, by its queued request or by the
 * receipt that recorded it (and its binding when the receipt made several starts). A refused one
 * is too, unless it stops an item. With `sameFault`, so is every message its rule refused for the
 * same fault that came no later than it.
 */
export function withdrawCommand(
  id: string,
  bindingId?: string,
  { sameFault = false }: { sameFault?: boolean } = {}
): string {
  return `archon trigger withdraw --request ${id}${bindingId === undefined ? '' : ` --binding ${bindingId}`}${sameFault ? ' --same-fault' : ''}`;
}

/** `archon trigger list` with as many receipts as it prints; without `--limit` it prints far fewer. */
export function latestReceiptsCommand(): string {
  return `archon trigger list --limit ${String(MAX_LISTED_START_RECEIPTS)}`;
}

/** `archon trigger drain`: prepare and admit what waits on a host now. */
export function drainCommand(hostId: string): string {
  return `archon trigger drain --host ${hostId}`;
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
