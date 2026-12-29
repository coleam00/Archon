import type { IWorkflowStore } from './store';

/**
 * The store methods that only read: what a reader of the store (the server's routes and its Web
 * hosting, and CLI commands) may call. Each is classified by what its implementation does,
 * never by its name. Writes stay off this list, so a holder of `WorkflowStoreReader` cannot
 * call one: a write a route or CLI command still makes goes through a named writer
 * (`services/route-writers.ts` in the server, `utils/cli-host-writers.ts` in the CLI), and an
 * operator operation's writes through the operator table. A method a reader needs joins here
 * once its implementation is read and found to write nothing.
 */
export type WorkflowStoreReadMethod =
  | 'findAdoptingRuns'
  | 'findChildRuns'
  | 'findOpenWorkRuns'
  | 'findWorkflowRunsByIdPrefix'
  | 'getCodebase'
  | 'getCodebaseEnvVars'
  | 'getHoldingItemEnd'
  | 'getItem'
  | 'getItemLanding'
  | 'getItemMerge'
  | 'getItemPriority'
  | 'getItemRunConfig'
  | 'getItemRuns'
  | 'getProjectByKey'
  | 'getProjectIdentity'
  | 'getResourceStartRequest'
  | 'getRunLimit'
  | 'getStartReceipt'
  | 'getStateDocument'
  | 'getStateDocuments'
  | 'getWorkflowEventHead'
  | 'getWorkflowRun'
  | 'getWorkflowRunForAttention'
  | 'getWorkflowRunItemIds'
  | 'getWorkflowRunsByIds'
  | 'holdsKeeping'
  | 'listAllHeldItemStarts'
  | 'listAttentionClaims'
  | 'listAttentionQueueRows'
  | 'listAttentionWaitStarts'
  | 'listDueWorkflowContinuations'
  | 'listEventsForRuns'
  | 'listFailedHostDrains'
  | 'listHeldItemStarts'
  | 'listHeldStarts'
  | 'listHolds'
  | 'listItemAsks'
  | 'listItemLinks'
  | 'listItemRulings'
  | 'listItemStarts'
  | 'listItemsInWindow'
  | 'listMetricRecords'
  | 'listOpenItemAsks'
  | 'listOpenItemWaits'
  | 'listPendingStartBindings'
  | 'listPreparingStarts'
  | 'listProviderEvents'
  | 'listQueuedItemStarts'
  | 'listRefusedStarts'
  | 'listResourceSlots'
  | 'listRunFailures'
  | 'listSkippedItemStarts'
  | 'listStartsNotPrepared'
  | 'listStateDocuments'
  | 'listStateRevisions'
  | 'listStoppedItemRuns'
  | 'listUnfinishedRuns'
  | 'listUnreadableQueuedStarts'
  | 'listQueuedStartsOffHosts'
  | 'openRestarts'
  | 'listUsageHistories'
  | 'listUsageLimitedStarts'
  | 'listWithdrawnItemStarts'
  | 'listWorkflowEvents'
  | 'listWorkflowNoticeRows'
  | 'listWorkflowRuns'
  | 'readItemStartLimits'
  | 'readWorkflowEventsAfter'
  | 'subscribeAttention';

/** The store as a reader holds it: its read methods only (`WorkflowStoreReadMethod`). */
export type WorkflowStoreReader = Pick<IWorkflowStore, WorkflowStoreReadMethod>;
