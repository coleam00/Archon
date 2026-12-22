import type { SourceReceiptAcceptance } from '../schemas/resource-start';

/** Another start on the item was recorded since the caller read it, so its receipt was not. */
export class ItemStartsMovedError extends Error {
  constructor(readonly itemKey: string) {
    super(`Another start on item '${itemKey}' was recorded while this one was being decided.`);
    this.name = 'ItemStartsMovedError';
  }
}

/**
 * Recording a start only while its item stands as the caller read it. Every start on an item
 * is a receipt and no receipt is deleted, so their number moves whenever one arrives: read it
 * first, then the item, then write with it. Both take the item key without its project, so a
 * start on the same key elsewhere costs a second look and never hides one.
 */
export interface IGuardedStartStore {
  /** How many receipts name item key `itemKey`, on the receipt or on one of its bindings. */
  countItemStartReceipts(itemKey: string): Promise<number>;
  /**
   * `acceptStartReceipt` for a receipt that names its item, refused with
   * `ItemStartsMovedError`, writing nothing, unless the item key still has `startsSeen`
   * receipts. Two such writes on one key never both pass on the same number. A store without
   * items refuses both methods.
   */
  acceptStartReceiptIfUnmoved(
    input: SourceReceiptAcceptance,
    startsSeen: number
  ): Promise<{ receiptId: string; replay: boolean }>;
}
