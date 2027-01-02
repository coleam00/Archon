/**
 * `archon start withdraw`: whether the start an id names (`startTarget`) can still be withdrawn. A
 * start is withdrawn while nobody has prepared it, as one a hold keeps, while it waits in its
 * queue, or once it was refused, unless it is the newest thing on a quiet item; each is one
 * compare-and-set, so a start another process took is left to it. With `sameFault` the id names one
 * message its rule refused, and every message attention lists with it is withdrawn, up to that one.
 * Everything else is refused with what the id names and where that stands, and no more.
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
  refusalRetryable,
} from '@archon/workflows/schemas/binding-refusal';
import type { ItemAct } from '@archon/workflows/schemas/item-act';
import { CLAIMABLE_START_BINDING_STATUSES } from '@archon/workflows/schemas/resource-start';
import { refusalStandingText } from '@archon/workflows/schemas/start-grant';
import type { IWorkflowStore } from '@archon/workflows/store';
import { recordedStart } from '@archon/workflows/recorded-starts';
import {
  inspectStartCommand,
  recoverPreparationCommand,
  refusalRetryCommand,
  replacedStartText,
  startSubject,
  startText,
  type StartName,
  withdrawCommand,
} from '@archon/workflows/start-commands';
import {
  hasBinding,
  listedBindings,
  noSuchBindingText,
  refusedMessageEntry,
} from './refused-message-entry';
import { type NotItsBinding, startStateOf, startTarget, type StartState } from './start-state';
import { withdrawQueuedStart, type WithdrawnSource } from './queued-launch-source';

export type WithdrawStartStore = Pick<
  IWorkflowStore,
  | 'withdrawQueuedResourceStart'
  | 'withdrawStartBinding'
  | 'findStart'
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
  | NotItsBinding
  | { code: 'binding_required'; message: string; bindings: string[] }
  | { code: 'start_unreadable'; message: string; startId: string | null; receiptId: string };

/**
 * What was withdrawn: a queued request with its source, or a start that had captured none, either
 * unprepared or refused, with how many `messages` were withdrawn when it was to take all that
 * share its fault.
 */
type Withdrawn =
  | ({ startId: string; requestId: string } & WithdrawnSource)
  | ({ source: 'not_captured'; startId: string | null; messages?: number } & Omit<
      BindingWithdrawal,
      'act'
    >);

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
  const target = await startTarget(store, id, bindingId);
  if ('code' in target) return target;
  const queued = await withdrawQueuedStart(store, id);
  if (queued !== null) {
    if ('source' in queued) return { startId: id, requestId: id, ...queued };
    // A drain may have taken the start back to preparation, which leaves its request withdrawn:
    // its receipt says whether it still waits.
    if (queued.status === 'withdrawn' && queued.origin !== null)
      return withdrawFromReceipt(store, act, queued.origin.receiptId, queued.origin.bindingId);
    return {
      code: 'not_queued',
      message: `Start ${id} cannot be withdrawn: it was ${queued.status === 'withdrawn' ? 'already withdrawn' : queued.status}. ${readIt({ startId: id })}`,
    };
  }
  return withdrawFromReceipt(store, act, target.receiptId, target.bindingId);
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
  const target = await startTarget(store, id, named);
  if ('code' in target) return target;
  const entry = await refusedMessageEntry(store, target.receiptId, target.bindingId);
  if ('code' in entry)
    switch (entry.code) {
      case 'unknown_start':
      case 'unknown_binding':
        return { code: 'unknown_start', message: entry.message };
      case 'binding_required':
        return entry;
      case 'no_message_fault':
        return {
          code: entry.code,
          message: `${entry.message}, so it has no others to withdraw. Withdraw its start alone (on the CLI: ${withdrawCommand({ ...target, bindingId: entry.bindingId })}).`,
        };
    }
  const { startId, bindingId, receiptIds } = entry;
  const start = { startId, receiptId: target.receiptId, bindingId };
  let messages = 0;
  for (const receiptId of receiptIds)
    if (await store.withdrawStartBinding({ receiptId, bindingId, from: 'refused', act }))
      messages += 1;
  return messages === 0
    ? {
        code: 'not_queued',
        message: `No message that binding ${bindingId} refused for this fault up to ${startText(start)} is left to withdraw: each was started, refused again or withdrawn. ${readIt(start)}`,
      }
    : {
        ...start,
        source: 'not_captured',
        from: 'refused',
        messages,
      };
}

/** Withdraw the start of receipt `id`: unprepared, queued, or refused (`onItsItem`). */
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
    message: `Another process took ${startText(start)} meanwhile, so nothing was withdrawn. Try again (on the CLI: ${withdrawCommand(start)}).`,
  };
}

/** Withdraw a binding's start in the phase it was read in; null when it has moved on since. */
async function withdrawBinding(
  store: WithdrawStartStore,
  act: ItemAct,
  { startId, receiptId, bindingId, status, disposition }: StartBindingInspection
): Promise<Withdrawn | null> {
  if (disposition?.status !== 'queued') {
    const start = {
      receiptId,
      bindingId,
      from: status === 'rejected' ? ('refused' as const) : ('unprepared' as const),
    };
    return (await store.withdrawStartBinding({ ...start, act }))
      ? { ...start, startId, source: 'not_captured' }
      : null;
  }
  const { requestId } = disposition;
  const withdrawn = await withdrawQueuedStart(store, requestId);
  return withdrawn !== null && 'source' in withdrawn
    ? { startId: requestId, requestId, ...withdrawn }
    : null;
}

/**
 * Why the refused start `binding` is not withdrawn, or null when it is on no item this install
 * can place, or its item went on or is done beside it (`withdrawable`), which is when attention
 * offers the withdrawal (`leavesAttentionLine`). One that is the newest thing on its item is never
 * dropped: the item would sit still with nothing showing it.
 */
async function onItsItem(
  store: Pick<WithdrawStartStore, 'refusedStartStanding'>,
  start: StartBindingInspection,
  refusal: BindingRefusal
): Promise<NotWithdrawn | null> {
  const { receiptId, bindingId, intent, messageKept } = start;
  const found = await store.refusedStartStanding(receiptId, bindingId);
  if (found === null) return null;
  const { item, standing } = found;
  if (standing.state === 'outstanding' && standing.withdrawable) return null;
  const refused = `Refused ${startText(start)}`;
  if (standing.state !== 'outstanding' && standing.state !== 'held')
    return {
      code: 'not_queued',
      message: `${refused} no longer stands on its item, so there is nothing to withdraw: ${refusalStandingText(standing, item.key)}.`,
    };
  const held = standing.state === 'held' ? ` (now ${refusalStandingText(standing, item.key)})` : '';
  const again = refusalRetryable({ intent, refusal, messageKept })
    ? `Retry it once its cause allows it (on the CLI: ${refusalRetryCommand(start, refusal)})`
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
    ? { code: 'unknown_start', message: `No start and no start receipt has id ${id}.` }
    : withdrawableStart(store, receipt, bindingId);
}

const readIt = (start: StartName): string =>
  `Read where it stands (on the CLI: ${inspectStartCommand(start)}).`;

/** The start a withdrawal of `receipt` is for: the binding named, or the only one it can take. */
async function withdrawableStart(
  store: Pick<WithdrawStartStore, 'getStartReceipt'>,
  receipt: StartReceiptInspection,
  bindingId: string | undefined
): Promise<StartBindingInspection | NotWithdrawn> {
  const named = <T extends { bindingId: string }>(bindings: readonly T[]): T[] =>
    bindingId === undefined
      ? [...bindings]
      : bindings.filter(binding => binding.bindingId === bindingId);
  const bindings = named(receipt.bindings);
  const damaged = named(receipt.damagedBindings);
  if (bindingId !== undefined && !hasBinding(receipt, bindingId))
    return { code: 'unknown_start', message: noSuchBindingText(receipt, bindingId) };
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
      message: `Receipt ${receipt.id} made several starts that can be withdrawn; name one binding: ${listedBindings(open)}.`,
      bindings: open.map(binding => binding.bindingId),
    };
  const preparing = bindings.find(binding => binding.status === 'preparing');
  if (preparing) return beingPrepared(preparing);
  const [unread] = damaged;
  if (unread)
    return {
      code: 'start_unreadable',
      message: `${startSubject({ ...unread, receiptId: receipt.id })} does not read, so it was not withdrawn: ${unread.error}`,
      startId: unread.startId,
      receiptId: receipt.id,
    };
  const [asked] = bindings;
  if (bindingId !== undefined && asked !== undefined)
    return {
      code: 'not_queued',
      message: `${startSubject(asked)} cannot be withdrawn: it ${await pastWithdrawal(store, receipt, asked)}. ${readIt(asked)}`,
    };
  const stand = await Promise.all(
    bindings.map(
      async binding =>
        `binding ${binding.bindingId} ${await pastWithdrawal(store, receipt, binding)}`
    )
  );
  return {
    code: 'not_queued',
    message: `Receipt ${receipt.id} has no start left to withdraw: ${stand.join('; ') || (receipt.reason ?? 'it started nothing')}. ${readIt({ startId: null, receiptId: receipt.id })}`,
  };
}

function beingPrepared(start: StartBindingInspection): NotWithdrawn {
  const { ownerId } = start;
  const recover =
    ownerId === null
      ? ''
      : ` If that process has stopped, recover the preparation (on the CLI: ${recoverPreparationCommand(start, ownerId)}), then withdraw the start again.`;
  return {
    code: 'preparing',
    message: `Owner ${ownerId ?? '(not recorded)'} is preparing ${startText(start)}, so it was not withdrawn. Wait for the preparation, then read where the start stands (on the CLI: ${inspectStartCommand(start)}).${recover}`,
  };
}

/** Where the start of `binding`, which can no longer be withdrawn, stands, and what retried it. */
async function pastWithdrawal(
  store: Pick<WithdrawStartStore, 'getStartReceipt'>,
  receipt: StartReceiptInspection,
  { bindingId, retriedBy }: StartBindingInspection
): Promise<string> {
  const stands = pastWithdrawalText(startStateOf(receipt, bindingId));
  if (retriedBy === null) return stands;
  const retry = recordedStart(await store.getStartReceipt(retriedBy), retriedBy, bindingId);
  return `${stands} and retried as ${startText(retry)}`;
}

function pastWithdrawalText(state: StartState): string {
  switch (state.status) {
    case 'replaced':
      return replacedStartText(state.by);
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
