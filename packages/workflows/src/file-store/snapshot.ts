/**
 * A file store read as it is on disk, for inspection: no lock, no recovery, nothing
 * written. Opening the store (`openFileStore`) creates it and replays a pending commit
 * under the lock, and reading a run can rewrite its snapshot; this reads only the committed
 * logs, of live runs and of deleted runs the archive keeps for the feed. A commit another
 * process has decided but not yet applied is not seen, so the snapshot is the store as it
 * was just before that commit.
 */
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { WorkflowRun } from '../schemas/workflow-run';
import type { IWorkflowStore, RunFilesRetention } from '../store';
import { listArchivedRunIds, readRunEventCount } from './commit';
import { type FileStartReads, fileStartReads } from './admission';
import { readHeldRuns } from './admission-transaction';
import { readReplacedFile } from './lock';
import { createTransactionView } from './transaction-view';

/**
 * The store's event log (`runs/<id>/log.jsonl`) never rewrites a committed line, so
 * retracting events would grow it, not shrink it: every cleanup keeps every event here. It is
 * not the project transcript under `logs/` that the file pass removes.
 */
export const fileStoreEventRetention = async (): Promise<{ kind: 'append_only' }> => ({
  kind: 'append_only',
});

export interface FileStoreSnapshot {
  runs: ReadonlyMap<string, WorkflowRun>;
  /**
   * Committed event rows per run, as the feed delivers them: every event of the run's log,
   * live or archived, retracted ones included. A key with no entry in `runs` is a deleted
   * run.
   */
  events: ReadonlyMap<string, number>;
  /** The store's reads of a start by id, each over the documents as they are when it is called. */
  starts: FileStartReads;
  /** What the store's `listRunFilesRetention` answers for these runs. */
  listRunFilesRetention(olderThanDays: number): Promise<RunFilesRetention>;
}

/** The snapshot, or 'absent' when no file store was ever opened at `root`. */
export async function readFileStoreSnapshot(
  root: string,
  getCodebase: IWorkflowStore['getCodebase']
): Promise<FileStoreSnapshot | 'absent'> {
  if ((await readReplacedFile(join(root, 'head.json'))).value === undefined) return 'absent';
  const runs = new Map<string, WorkflowRun>();
  const events = new Map<string, number>();
  for (const dir of await readdir(join(root, 'runs'), { withFileTypes: true })) {
    if (!dir.isDirectory()) continue;
    const log = await readRunEventCount(root, dir.name);
    if (!log) continue;
    runs.set(log.run.id, log.run);
    events.set(log.run.id, log.events);
  }
  // A deleted run stays out of `runs`, so it is never a retention candidate or readable as
  // a run, and gets an entry only when its log holds rows. Deletion makes the archive
  // directory before it moves the log there, so an archive with no log yet must not
  // replace the live count; ids are never reused, so no run is counted twice.
  for (const id of await listArchivedRunIds(root)) {
    const log = await readRunEventCount(root, id, true);
    if (log && log.events > 0) events.set(id, log.events);
  }
  // The same view the store answers through; retention reads no events.
  const view = createTransactionView(runs, [], getCodebase, new Map(), () => readHeldRuns(root));
  return {
    runs,
    events,
    starts: fileStartReads(root),
    listRunFilesRetention: days => view.listRunFilesRetention(days),
  };
}
