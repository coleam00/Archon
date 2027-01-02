/**
 * How the commands that act on one start are spelled on the CLI (`archon start`), as the operator
 * table's `startRetry`, `startWithdraw` and `startRecoverPreparation` take them, and the one offer
 * of a retry (`retryLine`): one spelling for attention, an item's read, a refusal's fix and every
 * command's text. It imports no text module, so a schema module can print it without pulling in
 * the attention text.
 */
import { OPERATOR_START_BINDING_ID, RESTART_BINDING_ID } from './schemas/resource-start';

/** A start that its receipt names when it has no id, with the binding when that may have made several. */
export interface ReceiptStartName {
  /** Null only when there is none: an older binary recorded the start, or its receipt does not say. */
  startId: string | null;
  receiptId: string;
  bindingId?: string;
}

/**
 * A start as every text and command names it, through the functions here: by its id, else by its
 * receipt. A caller that holds only a receipt must say so with `startId: null`.
 */
export type StartName = { startId: string } | ReceiptStartName;

function startFlags(name: StartName): string {
  if (!('receiptId' in name) || name.startId !== null) return `--start ${name.startId}`;
  return `--start ${name.receiptId}${name.bindingId === undefined ? '' : ` --binding ${name.bindingId}`}`;
}

/** A start as text names it: by its id, else by its receipt and binding. */
export function startText(name: StartName): string {
  if (!('receiptId' in name) || name.startId !== null) return `start ${name.startId}`;
  return `the start of receipt ${name.receiptId}${name.bindingId === undefined ? '' : ` (binding ${name.bindingId})`}`;
}

/** {@link startText} at the head of a sentence. */
export function startSubject(name: StartName): string {
  const text = startText(name);
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** How a refused start that later work ended reads, after its subject: `by` is that run or start. */
export const replacedStartText = (by: string): string =>
  `was refused, and later work replaced it: ${by}`;

/**
 * The command that makes the start of binding `bindingId` anew when an operator's command, not a
 * trigger file or a source, made it; undefined for any other start.
 */
export function operatorStartCommand(bindingId: string | undefined): string | undefined {
  if (bindingId === OPERATOR_START_BINDING_ID) return 'archon workflow run';
  return bindingId === RESTART_BINDING_ID ? 'archon workflow restart' : undefined;
}

/** `archon start inspect`: what is recorded of a start and where it stands. */
export function inspectStartCommand(name: StartName): string {
  const id = 'receiptId' in name ? (name.startId ?? name.receiptId) : name.startId;
  return `archon start inspect ${id}`;
}

/** `archon start execute`: run an admitted start nobody runs, once. */
export function executeStartCommand(startId: string, hostId: string): string {
  return `archon start execute ${startId} --host ${hostId}`;
}

/**
 * `archon start retry`: a refused start, started again. With `grant`, an admin's grant of one more
 * start past the start limit that refused it. With `sameFault`, every kept message its rule refused
 * for the same fault that came no later than it.
 */
export function retryStartCommand(
  name: StartName,
  { grant = false, sameFault = false }: { grant?: boolean; sameFault?: boolean } = {}
): string {
  return `archon start retry ${startFlags(name)}${grant ? ' --grant' : ''}${sameFault ? ' --same-fault' : ''}`;
}

/**
 * The retry that moves a refused start on, by its refusal's reason: past a used start limit
 * only an admin's grant does (`--grant`), since the limit refuses a plain retry again; any other
 * is retried plainly once its cause is fixed. Every offer of a retry reads this.
 */
export function refusalRetryCommand(
  name: StartName,
  refusal: { reason: string } | null | undefined
): string {
  return retryStartCommand(name, { grant: refusal?.reason === 'start_limit' });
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
  name: ReceiptStartName,
  refusal: { reason: string; limit?: { name: string } } | null | undefined
): string {
  const retry = refusalRetryCommand(name, refusal);
  if (refusal?.reason === 'start_limit')
    return `one more start: an answer to an asks-settled binding that grants ${refusal.limit === undefined ? 'its limit' : `'${refusal.limit.name}'`}, or an admin's ${retry}`;
  if (refusal?.reason === 'rejected_by_source')
    return `once that is fixed, start it from the message Archon kept, by the binding as it is then: ${retry}`;
  const unchanged =
    operatorStartCommand(name.bindingId) === undefined
      ? ' (a start a run caused starts again only while its trigger file is unchanged since the refusal)'
      : '';
  return `once that is fixed, start it again from its recorded start: ${retry}${unchanged}`;
}

/**
 * `archon start withdraw`: a start that has not run is dropped. A refused one is too, unless it is
 * the newest thing on a quiet item (`withdrawable`). With `sameFault`, so is every message its rule
 * refused for the same fault that came no later than it.
 */
export function withdrawCommand(
  name: StartName,
  { sameFault = false }: { sameFault?: boolean } = {}
): string {
  return `archon start withdraw ${startFlags(name)}${sameFault ? ' --same-fault' : ''}`;
}

/**
 * `archon start recover-preparation`: a start whose preparation owner stopped is pending again,
 * while that owner is still the one recorded.
 */
export function recoverPreparationCommand(name: StartName, ownerId: string): string {
  return `archon start recover-preparation ${startFlags(name)} --owner ${ownerId} --yes`;
}
