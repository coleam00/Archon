import type {
  PreparedWorkflowLaunch,
  ResourceStartRunMetadata,
  resourceStartRequestStatusSchema,
} from '../schemas/resource-start';
import { itemActFields, type ItemAct } from '../schemas/item-act';
import type { WithdrawnItemStart } from '../schemas/item-held-start';
import type { WebhookSourceRequest } from '../webhook-source-plugin';
import { z } from 'zod';

type RequestStatus = z.infer<typeof resourceStartRequestStatusSchema>;

/**
 * What `withdrawQueuedResourceStart` did: the launch the withdrawn request held (null when its
 * stored launch does not read), or the status of a request that was not queued, with the
 * receipt and binding its launch was prepared for (null when it names none). `withdrawn` alone
 * does not say the start is gone: a drain that takes a queued start back to preparation leaves
 * its request so (`returnQueuedStartToPreparation`), and the receipt says where the start stands.
 */
export type QueuedWithdrawal =
  | { launch: PreparedWorkflowLaunch | null }
  | { status: RequestStatus; origin: ResourceStartRunMetadata | null };

/**
 * Whether a binding's start was withdrawn: unprepared or refused, which only the binding
 * records (`withdrawnAt`), or once queued, which its request does.
 */
export function startWithdrawn(binding: {
  withdrawnAt: unknown;
  requestStatus: RequestStatus | null;
}): boolean {
  return binding.withdrawnAt != null || binding.requestStatus === 'withdrawn';
}

/** Who withdrew a binding's start, through which surface and when, as its binding records it. */
export const startWithdrawalSchema = z.object(itemActFields);
export type StartWithdrawal = z.infer<typeof startWithdrawalSchema>;

/** How a binding's start ended without a run, on its inspection: withdrawn, or replaced. */
export interface StartEnded {
  /** The start was withdrawn before it ran (`startWithdrawn`). */
  withdrawn: boolean;
  /**
   * Who withdrew it, when its binding records it: a start withdrawn from its queue is recorded on
   * its request, which names nobody, and one an older binary withdrew named nobody either.
   */
  withdrawal?: StartWithdrawal;
  /**
   * Set when later work replaced the refused start: when, and the run or later start (`by`, whose
   * id is its run's) that did. Never set beside a retry of it (`retriedBy`).
   */
  replaced?: { at: string; by: string };
}

/** A binding's start to withdraw, in the phase the caller read it in, and who withdraws it. */
export interface BindingWithdrawal {
  receiptId: string;
  bindingId: string;
  /** `unprepared`: nobody has prepared it. `refused`: its refusal is recorded, and not retried. */
  from: 'unprepared' | 'refused';
  act: ItemAct;
}

/** A message a binding refused, as it is kept: under its first receipt, whose identity it has. */
export interface KeptMessage {
  /** Its first receipt, which every retry of it follows. */
  receiptId: string;
  sourceInstanceId: string;
  deliveryId: string | null;
  contentDigest: string;
  /** What its source maps again: the sender's content, never logged or shown. */
  request: WebhookSourceRequest;
}

/** Withdrawing a start that has not run (`archon start withdraw`), and reading those withdrawn. */
export interface IStartWithdrawalStore {
  /**
   * Withdraw a queued request (`QueuedWithdrawal`). One whose stored launch does not read is
   * withdrawn all the same, so it no longer holds the queue behind it. Null when no request
   * has the id.
   */
  withdrawQueuedResourceStart(id: string): Promise<QueuedWithdrawal | null>;
  /**
   * Withdraw a binding's start while it is still in the phase `from` names, compared and set in
   * one write: false when it left it, because a process took it, it was prepared, refused or
   * withdrawn, or its refusal was retried. A refused start keeps its refusal, and a retry of it
   * is refused from then on (`RefusedStartWithdrawnError`). Whether it stops an item is the
   * caller's to ask first (`refusedStartStanding`).
   */
  withdrawStartBinding(input: BindingWithdrawal): Promise<boolean>;
  /**
   * The receipts of the messages attention still lists in one entry (`RefusedMessages`) with the
   * message binding `bindingId` refused on receipt `receiptId`, that one included, received no
   * later than it. The named message may have left the entry since. Null when that binding
   * refused no message for a fault on no item, as in a store that lists no refused starts.
   */
  refusedMessagesUpTo(message: { receiptId: string; bindingId: string }): Promise<string[] | null>;
  /**
   * The message receipt `receiptId` recorded, or the one it retries, while a refusal still needs
   * it; null when it is not kept.
   */
  keptMessage(receiptId: string): Promise<KeptMessage | null>;
  /**
   * The starts on item `itemId` that were withdrawn, oldest first. A
   * store without items returns none.
   */
  listWithdrawnItemStarts(itemId: string): Promise<WithdrawnItemStart[]>;
}
