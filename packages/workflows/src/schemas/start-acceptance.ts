import type { SourceReceiptAcceptance } from './resource-start';

/** Another start on the item was recorded since the caller read it, so its receipt was not. */
export class ItemStartsMovedError extends Error {
  constructor(readonly itemKey: string) {
    super(`Another start on item '${itemKey}' was recorded while this one was being decided.`);
    this.name = 'ItemStartsMovedError';
  }
}

/** Recording a start as a receipt (`IResourceStartStore`). */
export interface IStartAcceptanceStore {
  /**
   * Record a receipt and the starts its bindings make. A binding with `wake` is resolved
   * here, in the same transaction, against the open waits (see `wake` on the binding
   * intent): it starts on the wait's item or is recorded as not started, so an event that
   * arrives twice wakes a set once. A replayed delivery resolves nothing.
   */
  acceptStartReceipt(
    input: SourceReceiptAcceptance
  ): Promise<{ receiptId: string; replay: boolean }>;
  /**
   * How many receipts name item key `itemKey`, on the receipt or on one of its bindings. Every
   * start on an item is a receipt and none is deleted, so the number moves whenever one
   * arrives. The key goes without its project, so a start on the same key elsewhere costs a
   * second look and never hides one.
   */
  countItemStartReceipts(itemKey: string): Promise<number>;
  /**
   * `acceptStartReceipt` for a start decided on how its item stands: read the count first, then
   * the item, then write with that count (`startsSeen`). It is refused with
   * `ItemStartsMovedError`, writing nothing, unless the receipt's item key still has as many,
   * and two such writes on one key never both pass on the same number. A store without items
   * refuses this and the count.
   */
  acceptStartReceiptIfUnmoved(
    input: SourceReceiptAcceptance,
    startsSeen: number
  ): Promise<{ receiptId: string; replay: boolean }>;
}
