import type {
  DeletedWorkflowRun,
  RunEventRetention,
  RunEventRetentionBatch,
  RunFilesRetention,
} from './run-writes';

/** Removing old runs, their events, and the files and streamed events of runs that stay. */
export interface IRunCleanupStore {
  /**
   * Delete the ended runs older than the window that nothing keeps, and return them, so the
   * caller can remove their files. A SQL store deletes a few runs at a time: when a later step
   * fails, `runs` are those already deleted and `failure` says why the rest stay.
   * `sweepDeletedRunEvents` removes the copies it keeps of their events.
   */
  deleteOldWorkflowRuns(
    olderThanDays: number
  ): Promise<{ runs: DeletedWorkflowRun[]; failure?: Error }>;
  /** The runs `deleteOldWorkflowRuns` would delete now, by its own rule. Reads only. */
  listOldWorkflowRuns(olderThanDays: number): Promise<{ runs: DeletedWorkflowRun[] }>;
  /** Runs ended over `olderThanDays` days ago with unretired files: eligible, or kept. Reads only. */
  listRunFilesRetention(olderThanDays: number): Promise<RunFilesRetention>;
  /**
   * Record `files_retired_at` on each of `runIds` that `listRunFilesRetention` would still
   * call eligible, re-checking every guard in the write; returns exactly the ids it stamped.
   * The row and its events stay, and a run it returns can no longer be resumed or adopted,
   * so the caller may remove its files. A run claimed once is never returned again.
   */
  retireRunFiles(runIds: readonly string[], olderThanDays: number): Promise<{ runIds: string[] }>;
  /**
   * How many rows retention would delete (`DISPOSABLE_PROVIDER_EVENT_TYPES`), in the events
   * table or its archive, of every run `listRunFilesRetention` would call eligible, whether
   * or not its files were retired. Reads only.
   */
  countRunEventsPastRetention(olderThanDays: number): Promise<RunEventRetention>;
  /**
   * One bounded batch of the deletion `countRunEventsPastRetention` counts, for good: it
   * examines at most `limit` rows from `after` (null to start), deletes those the rule
   * matches with their archive copies, and checks the guards again inside its transaction.
   * A caller repeats with `next` until it is null.
   */
  deleteRunEventsPastRetention(
    olderThanDays: number,
    batch: { after: string | null; limit: number }
  ): Promise<RunEventRetentionBatch>;
  /**
   * How many event rows are gone once `deleteOldWorkflowRuns(olderThanDays)` and then every
   * batch of `sweepDeletedRunEvents` ran: those of the runs it would delete, and the copies left
   * of runs deleted before. Reads only.
   */
  countDeletedRunEvents(olderThanDays: number): Promise<RunEventRetention>;
  /**
   * One bounded batch that removes the copies the store keeps of the events of deleted runs,
   * whichever cleanup deleted them. A caller repeats with `next` until it is null. The store's
   * newest event stays, also when its run is deleted, so no event position is given twice; a
   * sweep after any newer event removes it.
   */
  sweepDeletedRunEvents(batch: {
    after: string | null;
    limit: number;
  }): Promise<RunEventRetentionBatch>;
}
