import type { IWorkflowStore } from './store';

/**
 * The store methods that only read: what a reader of the store (the server's routes and its Web
 * hosting) may call. Each is classified by what its implementation does, never by its name.
 * Writes stay off this list, so a holder of `WorkflowStoreReader` cannot call one: a write a
 * route still makes goes through a named writer (`services/route-writers.ts` in the server),
 * and an operator operation's writes through the operator table. A method a reader needs joins
 * here once its implementation is read and found to write nothing.
 */
export type WorkflowStoreReadMethod =
  | 'findChildRuns'
  | 'findOpenWorkRuns'
  | 'findWorkflowRunsByIdPrefix'
  | 'getCodebase'
  | 'getHoldingItemEnd'
  | 'getItem'
  | 'getItemLanding'
  | 'getItemMerge'
  | 'getItemPriority'
  | 'getItemRunConfig'
  | 'getItemRuns'
  | 'getResourceStartRequest'
  | 'getRunLimit'
  | 'getStartReceipt'
  | 'getWorkflowEventHead'
  | 'getWorkflowRun'
  | 'getWorkflowRunForAttention'
  | 'getWorkflowRunItemIds'
  | 'getWorkflowRunsByIds'
  | 'holdsKeeping'
  | 'listAllHeldItemStarts'
  | 'listAttentionClaims'
  | 'listAttentionQueueRows'
  | 'listDueWorkflowContinuations'
  | 'listEventsForRuns'
  | 'listHeldItemStarts'
  | 'listHolds'
  | 'listItemAsks'
  | 'listItemLinks'
  | 'listItemRulings'
  | 'listItemStarts'
  | 'listItemsInWindow'
  | 'listMetricRecords'
  | 'listOpenItemAsks'
  | 'listOpenItemWaits'
  | 'listPreparingStarts'
  | 'listProviderEvents'
  | 'listQueuedItemStarts'
  | 'listRefusedStarts'
  | 'listRunFailures'
  | 'listSkippedItemStarts'
  | 'listStoppedItemRuns'
  | 'listUnfinishedRuns'
  | 'listUnreadableQueuedStarts'
  | 'listUsageHistories'
  | 'listUsageLimitedStarts'
  | 'listWorkflowRuns'
  | 'readItemStartLimits'
  | 'readWorkflowEventsAfter';

/** The store as a reader holds it: its read methods only (`WorkflowStoreReadMethod`). */
export type WorkflowStoreReader = Pick<IWorkflowStore, WorkflowStoreReadMethod>;
