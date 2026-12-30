/**
 * `archon trigger withdraw`: which start an id names, and whether it can still be withdrawn. The
 * id is a queued start request's, or the receipt's that `archon workflow run` prints. A start is
 * withdrawn while nobody has prepared it, as one a hold keeps, while it waits in its queue, or
 * once it was refused and stops no item; each is one compare-and-set, so a start another process
 * took is left to it. With `sameFault` the id names one message its rule refused, and every
 * message attention lists with it is withdrawn, up to that one. Everything else is refused with
 * what the id names and where that stands, and no more.
 */
import type {
  BindingWithdrawal,
  StartBindingInspection,
  StartReceiptInspection,
} from '@archon/workflows/resource-start-store';
import { bindingRefusalText } from '@archon/workflows/attention-text';
import { endItemCommand } from '@archon/workflows/item-end-command';
import {
  type BindingRefusal,
  refusalRouteLine,
  refusedStartRetryable,
} from '@archon/workflows/schemas/binding-refusal';
import type { ItemAct } from '@archon/workflows/schemas/item-act';
import { CLAIMABLE_START_BINDING_STATUSES } from '@archon/workflows/schemas/resource-start';
import { refusalStandingText } from '@archon/workflows/schemas/start-grant';
import type { IWorkflowStore } from '@archon/workflows/store';
import {
  recoverPreparationCommand,
  refusalRetryCommand,
  withdrawCommand,
} from '@archon/workflows/trigger-commands';
import { startStateOf, type StartState } from './start-state';
import { withdrawQueuedStart, type WithdrawnSource } from './queued-launch-source';

export type WithdrawStartStore = Pick<
  IWorkflowStore,
  | 'withdrawQueuedResourceStart'
  | 'withdrawStartBinding'
  | 'getStartReceipt'
  | 'refusedStartStanding'
  | 'refusedMessagesUpTo'
>;

/** A start left as it was, and why. */
type NotWithdrawn =
  | {
      code: 'unknown_start' | 'preparing' | 'not_queued' | 'stops_item' | 'no_message_fault';
      message: string;
    }
  | { code: 'binding_required'; message: string; bindings: string[] }
  | { code: 'start_unreadable'; message: string; receiptId: string };

/**
 * What was withdrawn: a queued request with its source, or a start that had captured none, either
 * unprepared or refused, with how many `messages` were withdrawn when it was to take all that
 * share its fault.
 */
type Withdrawn =
  | ({ requestId: string } & WithdrawnSource)
  | ({ source: 'not_captured'; messages?: number } & Omit<BindingWithdrawal, 'act'>);

/**
 * Withdraw the start `id` names, by `act`; `bindingId` picks one of a receipt that made several.
 * Who acted is recorded on the start's binding; a queued request has no place for it.
 */
export async function withdrawStart(
  store: WithdrawStartStore,
  act: ItemAct,
  id: string,
  bindingId?: string
): Promise<Withdrawn | NotWithdrawn> {
  const queued = await withdrawQueuedStart(store, id);
  if (queued !== null) {
    if ('source' in queued) return { requestId: id, ...queued };
    // A drain may have taken the start back to preparation, which leaves its request withdrawn:
    // its receipt says whether it still waits.
    if (queued.status === 'withdrawn' && queued.origin !== null)
      return withdrawFromReceipt(store, act, queued.origin.receiptId, queued.origin.bindingId);
    return {
      code: 'not_queued',
      message: `Start request ${id} cannot be withdrawn: it was ${queued.status === 'withdrawn' ? 'already withdrawn' : queued.status}. ${readIt(id)}`,
    };
  }
  return withdrawFromReceipt(store, act, id, bindingId);
}

/**
 * Withdraw every message attention lists in one entry with the one receipt `id` recorded, up to
 * that one: a message that came since stays listed. Each is a withdrawal of its own, which takes
 * turns with a message being sent again, so one that started meanwhile is left to its start; a
 * process that stops part way leaves the rest listed.
 */
export async function withdrawSameFault(
  store: WithdrawStartStore,
  act: ItemAct,
  id: string,
  named?: string
): Promise<Withdrawn | NotWithdrawn> {
  const receipt = await store.getStartReceipt(id);
  if (receipt === null)
    return {
      code: 'unknown_start',
      message: `No start receipt has id ${id}. Name the receipt of a refused message, as attention does.`,
    };
  if (named !== undefined && !hasBinding(receipt, named)) return noSuchBinding(receipt, named);
  const faulty = receipt.bindings.filter(({ refusal }) => refusal?.fault !== undefined);
  if (named === undefined && faulty.length > 1)
    return {
      code: 'binding_required',
      message: `Receipt ${id} was refused by several bindings; name one: ${listed(faulty)}.`,
      bindings: faulty.map(binding => binding.bindingId),
    };
  const bindingId = named ?? faulty[0]?.bindingId;
  const held =
    bindingId === undefined ? null : await store.refusedMessagesUpTo({ receiptId: id, bindingId });
  if (bindingId === undefined || held === null)
    return {
      code: 'no_message_fault',
      message: `Receipt ${id} holds no message its binding refused for a fault attention lists messages by, so it has no others to withdraw. Withdraw its start alone (on the CLI: ${withdrawCommand(id, bindingId)}).`,
    };
  let messages = 0;
  for (const receiptId of held)
    if (await store.withdrawStartBinding({ receiptId, bindingId, from: 'refused', act }))
      messages += 1;
  return messages === 0
    ? {
        code: 'not_queued',
        message: `No message that binding ${bindingId} refused for this fault up to receipt ${id} is left to withdraw: each was sent again or withdrawn. ${readIt(id)}`,
      }
    : { source: 'not_captured', receiptId: id, bindingId, from: 'refused', messages };
}

/** Withdraw the start of receipt `id`: unprepared, queued, or refused and stopping no item. */
async function withdrawFromReceipt(
  store: WithdrawStartStore,
  act: ItemAct,
  id: string,
  bindingId: string | undefined
): Promise<Withdrawn | NotWithdrawn> {
  const start = await startOf(store, id, bindingId);
  if ('code' in start) return start;
  if (start.status === 'rejected' && start.refusal !== undefined) {
    const kept = await onItsItem(store, start, start.refusal);
    if (kept !== null) return kept;
  }
  const withdrawn = await withdrawBinding(store, act, start);
  if (withdrawn !== null) return withdrawn;
  // Another process moved it since that read: say where it stands now, and leave it there.
  const moved = await startOf(store, id, start.bindingId);
  if ('code' in moved) return moved;
  return {
    code: 'preparing',
    message: `Another process took the start of receipt ${id} (binding ${start.bindingId}) meanwhile, so nothing was withdrawn. Try again (on the CLI: ${withdrawCommand(id, start.bindingId)}).`,
  };
}

/** Withdraw a binding's start in the phase it was read in; null when it has moved on since. */
async function withdrawBinding(
  store: WithdrawStartStore,
  act: ItemAct,
  { receiptId, bindingId, status, disposition }: StartBindingInspection
): Promise<Withdrawn | null> {
  if (disposition?.status !== 'queued') {
    const start = {
      receiptId,
      bindingId,
      from: status === 'rejected' ? ('refused' as const) : ('unprepared' as const),
    };
    return (await store.withdrawStartBinding({ ...start, act }))
      ? { ...start, source: 'not_captured' }
      : null;
  }
  const { requestId } = disposition;
  const withdrawn = await withdrawQueuedStart(store, requestId);
  return withdrawn !== null && 'source' in withdrawn ? { requestId, ...withdrawn } : null;
}

/**
 * Why the refused start `binding` is not withdrawn, or null when it is on no item this install
 * can place, which is when attention offers the withdrawal (`leavesAttentionLine`). One that
 * stops its item is never dropped: the item would sit still with nothing showing it.
 */
async function onItsItem(
  store: Pick<WithdrawStartStore, 'refusedStartStanding'>,
  { receiptId, bindingId, intent }: StartBindingInspection,
  refusal: BindingRefusal
): Promise<NotWithdrawn | null> {
  const found = await store.refusedStartStanding(receiptId, bindingId);
  if (found === null) return null;
  const { item, standing } = found;
  const refused = `The refused start of binding ${bindingId} on receipt ${receiptId}`;
  if (standing.state === 'moved_on' || standing.state === 'ended')
    return {
      code: 'not_queued',
      message: `${refused} no longer stops its item, so there is nothing to withdraw: ${refusalStandingText(standing, item.key)}.`,
    };
  const held = standing.state === 'held' ? ` (now ${refusalStandingText(standing, item.key)})` : '';
  const again = refusedStartRetryable(intent, refusal)
    ? `Retry it once its cause allows it (on the CLI: ${refusalRetryCommand({ receipt: receiptId, binding: bindingId }, refusal)})`
    : `It is not retried: ${refusalRouteLine(refusal)}`;
  return {
    code: 'stops_item',
    message: `${refused} (${bindingRefusalText(refusal)}) stops item '${item.key}'${held}, so it was not withdrawn. ${again}. Or, when nothing more will happen on the item, end it (on the CLI: ${endItemCommand(item, null)}).`,
  };
}

/** The start receipt `id` has to withdraw, as it reads now, or why there is none. */
async function startOf(
  store: WithdrawStartStore,
  id: string,
  bindingId: string | undefined
): Promise<StartBindingInspection | NotWithdrawn> {
  const receipt = await store.getStartReceipt(id);
  return receipt === null
    ? { code: 'unknown_start', message: `No start receipt and no start request has id ${id}.` }
    : withdrawableStart(receipt, bindingId);
}

const readIt = (id: string): string =>
  `Read where it stands (on the CLI: archon trigger inspect ${id}).`;

const allBindings = (receipt: StartReceiptInspection): { bindingId: string }[] => [
  ...receipt.bindings,
  ...receipt.damagedBindings,
];

const hasBinding = (receipt: StartReceiptInspection, bindingId: string): boolean =>
  allBindings(receipt).some(binding => binding.bindingId === bindingId);

const noSuchBinding = (receipt: StartReceiptInspection, bindingId: string): NotWithdrawn => ({
  code: 'unknown_start',
  message: `Receipt ${receipt.id} has no binding ${bindingId}; it has ${listed(allBindings(receipt))}.`,
});

/** The start a withdrawal of `receipt` is for: the binding named, or the only one it can take. */
function withdrawableStart(
  receipt: StartReceiptInspection,
  bindingId: string | undefined
): StartBindingInspection | NotWithdrawn {
  const named = <T extends { bindingId: string }>(bindings: readonly T[]): T[] =>
    bindingId === undefined
      ? [...bindings]
      : bindings.filter(binding => binding.bindingId === bindingId);
  const bindings = named(receipt.bindings);
  const damaged = named(receipt.damagedBindings);
  if (bindingId !== undefined && !hasBinding(receipt, bindingId))
    return noSuchBinding(receipt, bindingId);
  const open = bindings.filter(
    ({ status, disposition, refusal, retriedBy }) =>
      CLAIMABLE_START_BINDING_STATUSES.includes(status) ||
      disposition?.status === 'queued' ||
      (status === 'rejected' && refusal !== undefined && retriedBy === null)
  );
  const [only, ...others] = open;
  if (only !== undefined && others.length === 0) return only;
  if (only !== undefined)
    return {
      code: 'binding_required',
      message: `Receipt ${receipt.id} made several starts that can be withdrawn; name one binding: ${listed(open)}.`,
      bindings: open.map(binding => binding.bindingId),
    };
  const preparing = bindings.find(binding => binding.status === 'preparing');
  if (preparing) return beingPrepared(receipt.id, preparing);
  const [unread] = damaged;
  if (unread)
    return {
      code: 'start_unreadable',
      message: `Receipt ${receipt.id} has a start that does not read, so it was not withdrawn: ${unread.error}`,
      receiptId: receipt.id,
    };
  const stand = bindings.map(
    ({ bindingId: id, retriedBy }) =>
      `binding ${id} ${pastWithdrawal(startStateOf(receipt, id))}${retriedBy === null ? '' : ` and retried as receipt ${retriedBy}`}`
  );
  return {
    code: 'not_queued',
    message: `Receipt ${receipt.id} has no start left to withdraw: ${stand.join('; ') || (receipt.reason ?? 'it started nothing')}. ${readIt(receipt.id)}`,
  };
}

const listed = (bindings: readonly { bindingId: string }[]): string =>
  bindings.map(binding => binding.bindingId).join(', ') || 'none';

function beingPrepared(
  receiptId: string,
  { bindingId, ownerId }: StartBindingInspection
): NotWithdrawn {
  const recover =
    ownerId === null
      ? ''
      : ` If that process has stopped, recover the preparation (on the CLI: ${recoverPreparationCommand({ receipt: receiptId, binding: bindingId, owner: ownerId })}), then withdraw the start again.`;
  return {
    code: 'preparing',
    message: `Binding ${bindingId} of receipt ${receiptId} is being prepared by owner ${ownerId ?? '(not recorded)'}, so it was not withdrawn. Wait for the preparation, then read where the start stands (on the CLI: archon trigger inspect ${receiptId}).${recover}`,
  };
}

/** Where a start that can no longer be withdrawn stands. */
function pastWithdrawal(state: StartState): string {
  switch (state.status) {
    case 'withdrawn':
      return 'was already withdrawn';
    case 'admitted':
      return `was admitted as run ${state.runId}`;
    case 'skipped':
      return 'was skipped, so it will not run';
    case 'refused':
      return 'was refused';
    case 'unmatched':
      return 'matched nothing to start';
    case 'unreadable':
      return 'was prepared, but its start request does not read';
    // `withdrawableStart` answers for these two before it asks.
    case 'pending':
    case 'queued':
      return 'still waits';
  }
}
