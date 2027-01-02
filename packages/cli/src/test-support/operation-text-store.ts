import type { OperationTextStore } from '../commands/operator-operations';

/** A store that holds nothing, as operation texts read it, with `reads` answering instead. */
export const operationTextStore = (
  reads: Partial<OperationTextStore> = {}
): OperationTextStore => ({
  getWorkflowRun: async () => null,
  findChildRuns: async () => [],
  listQueuedStartsOffHosts: async () => [],
  getProjectByKey: async () => null,
  listEventsForRuns: async () => new Map(),
  getResourceStartRequest: async () => null,
  listResourceSlots: async () => [],
  listHeldStarts: async () => [],
  listHolds: async () => ({ holds: [], allows: [] }),
  listUsageLimitedStarts: async () => [],
  listItemsLimitedStarts: async () => [],
  ...reads,
});
