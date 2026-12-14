/**
 * What a stopped-item read covers (`IWorkflowStore.listStoppedItemRuns`): the stops among
 * `runs`, and the stop of each item in `items` whose last step (not an `observes: true` run)
 * stopped it. A reader names the items whose stops a change may show or hide
 * (`itemsAffectedBy`).
 */
export interface StoppedItemRunsScope {
  runs: readonly string[];
  items: readonly string[];
}
