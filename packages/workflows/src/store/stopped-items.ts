/**
 * What a read of stops and failures covers (`IWorkflowStore.listStoppedItemRuns`,
 * `listRunFailures`): those among `runs`, and on each item in `items` its open failures and the
 * stop its last step (not an `observes: true` run) left. A reader names the items whose stops a
 * change may show or hide (`itemsAffectedBy`).
 */
export interface StoppedItemRunsScope {
  runs: readonly string[];
  items: readonly string[];
}
