import type {
  PreparedWorkflowLaunch,
  ResourceStartRunMetadata,
  resourceStartRequestStatusSchema,
} from '../schemas/resource-start';
import type { WithdrawnItemStart } from '../schemas/item-held-start';
import type { z } from 'zod';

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
 * Whether a binding's start was withdrawn: before it was prepared, which only the binding
 * records (`withdrawnAt`), or once queued, which its request does.
 */
export function startWithdrawn(binding: {
  withdrawnAt: unknown;
  requestStatus: RequestStatus | null;
}): boolean {
  return binding.withdrawnAt != null || binding.requestStatus === 'withdrawn';
}

/** Withdrawing a start that has not run (`archon trigger withdraw`), and reading those withdrawn. */
export interface IStartWithdrawalStore {
  /**
   * Withdraw a queued request (`QueuedWithdrawal`). One whose stored launch does not read is
   * withdrawn all the same, so it no longer holds the queue behind it. Null when no request
   * has the id.
   */
  withdrawQueuedResourceStart(id: string): Promise<QueuedWithdrawal | null>;
  /**
   * Withdraw a binding's start nobody has prepared, compared and set in one write: false when
   * it is not claimable, because a process is preparing it, it was prepared or it ended.
   */
  withdrawUnpreparedStart(input: { receiptId: string; bindingId: string }): Promise<boolean>;
  /**
   * The starts on item `itemId` that were withdrawn, unprepared or queued, oldest first. A
   * store without items returns none.
   */
  listWithdrawnItemStarts(itemId: string): Promise<WithdrawnItemStart[]>;
}
