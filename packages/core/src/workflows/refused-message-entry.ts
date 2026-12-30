/**
 * The messages one attention entry holds, by the receipt an operator names: what `--same-fault`
 * takes, for the retry that starts them (`kept-message-retry.ts`) and the withdrawal that drops
 * them (`withdraw-start.ts`).
 */
import { recordedStart } from '@archon/workflows/recorded-starts';
import { startSubject } from '@archon/workflows/start-commands';
import type { StartReceiptInspection } from '@archon/workflows/resource-start-store';
import type { IWorkflowStore } from '@archon/workflows/store';

/** Why a receipt names no entry; its caller says what else to do. */
export type NoMessageEntry =
  | { code: 'unknown_start' | 'unknown_binding'; message: string }
  | { code: 'binding_required'; message: string; bindings: string[] }
  | { code: 'no_message_fault'; message: string; bindingId: string | undefined };

/**
 * The receipts of the messages still listed with the one receipt `id` recorded, up to that one,
 * oldest first: a message that came since is not among them, and the id of the start it names.
 * `named` picks the binding when several refused it. Empty when each has started or was withdrawn since.
 */
export async function refusedMessageEntry(
  store: Pick<IWorkflowStore, 'getStartReceipt' | 'refusedMessagesUpTo'>,
  id: string,
  named: string | undefined
): Promise<{ startId: string | null; bindingId: string; receiptIds: string[] } | NoMessageEntry> {
  const receipt = await store.getStartReceipt(id);
  if (receipt === null)
    return {
      code: 'unknown_start',
      message: `No start and no start receipt has id ${id}. Name a refused message's start, as attention does.`,
    };
  if (named !== undefined && !hasBinding(receipt, named))
    return { code: 'unknown_binding', message: noSuchBindingText(receipt, named) };
  const faulty = receipt.bindings.filter(({ refusal }) => refusal?.fault !== undefined);
  if (named === undefined && faulty.length > 1)
    return {
      code: 'binding_required',
      message: `Receipt ${id} was refused by several bindings; name one: ${listedBindings(faulty)}.`,
      bindings: faulty.map(binding => binding.bindingId),
    };
  const bindingId = named ?? faulty[0]?.bindingId;
  const none = (subject: string): NoMessageEntry => ({
    code: 'no_message_fault',
    message: `${subject} holds no message its binding refused for a fault attention lists messages by`,
    bindingId,
  });
  if (bindingId === undefined) return none(`Receipt ${id}`);
  const start = recordedStart(receipt, id, bindingId);
  const receiptIds = await store.refusedMessagesUpTo({ receiptId: id, bindingId });
  return receiptIds === null
    ? none(startSubject(start))
    : { startId: start.startId, bindingId, receiptIds };
}

const allBindings = (receipt: StartReceiptInspection): { bindingId: string }[] => [
  ...receipt.bindings,
  ...receipt.damagedBindings,
];

export const hasBinding = (receipt: StartReceiptInspection, bindingId: string): boolean =>
  allBindings(receipt).some(binding => binding.bindingId === bindingId);

export const noSuchBindingText = (receipt: StartReceiptInspection, bindingId: string): string =>
  `Receipt ${receipt.id} has no binding ${bindingId}; it has ${listedBindings(allBindings(receipt))}.`;

export const listedBindings = (bindings: readonly { bindingId: string }[]): string =>
  bindings.map(binding => binding.bindingId).join(', ') || 'none';
