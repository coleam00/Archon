/**
 * A refused start as every surface names it (`refusedStartSchema`), built from its refusal: the
 * one builder, for attention's own entry and for the report of the drain that refused it.
 */
import type { RefusedStartQueueItem } from './attention-queue';
import { refusalReasonText } from './attention-text';
import type { RefusedStart } from './resource-start-store';

export type RefusedStartFields = RefusedStartQueueItem['start'];

export function refusedStartFields({
  startId,
  receiptId,
  bindingId,
  hostId,
  workflow,
  itemKey,
  refusal,
  causedBy,
  restartOf,
  timer,
  standsAlone,
  withdrawable,
  retryable,
}: Omit<RefusedStart, 'refusedAt' | 'messages' | 'codebase' | 'item'>): RefusedStartFields {
  return {
    startId,
    receiptId,
    bindingId,
    hostId,
    workflow,
    itemKey,
    // The refusal as its row records it: its reason and the detail that goes with it.
    ...refusal,
    reasonText: refusalReasonText(refusal),
    ...(causedBy === null ? {} : { causedBy }),
    ...(restartOf === null ? {} : { restartOf }),
    ...(timer ? { timer } : {}),
    ...(standsAlone ? { standsAlone } : {}),
    ...(withdrawable ? { withdrawable } : {}),
    retryable,
  };
}
