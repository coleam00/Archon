/**
 * A file store read as it is on disk, for inspection: no lock, no recovery, nothing
 * written. Opening the store (`openFileStore`) creates it and replays a pending commit
 * under the lock, and reading a run can rewrite its snapshot; this reads only each run's
 * committed log. A commit another process has decided but not yet applied is not seen, so
 * the snapshot is the store as it was just before that commit.
 */
import { existsSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { WorkflowRun } from '../schemas/workflow-run';
import type { IWorkflowStore, RunFilesRetention } from '../store';
import { readRunState } from './commit';
import { createTransactionView } from './transaction-view';

/**
 * The store's event log (`runs/<id>/log.jsonl`) never rewrites a committed line, so
 * retracting events would grow it, not shrink it: retention keeps every event here. It is
 * not the project transcript under `logs/` that the file pass removes.
 */
export const fileStoreEventRetention = async (): Promise<{ kind: 'append_only' }> => ({
  kind: 'append_only',
});

export interface FileStoreSnapshot {
  runs: ReadonlyMap<string, WorkflowRun>;
  /** Committed event rows per run. */
  events: ReadonlyMap<string, number>;
  /** What the store's `listRunFilesRetention` answers for these runs. */
  listRunFilesRetention(olderThanDays: number): Promise<RunFilesRetention>;
}

/** The snapshot, or 'absent' when no file store was ever opened at `root`. */
export async function readFileStoreSnapshot(
  root: string,
  getCodebase: IWorkflowStore['getCodebase']
): Promise<FileStoreSnapshot | 'absent'> {
  if (!existsSync(join(root, 'head.json'))) return 'absent';
  const runs = new Map<string, WorkflowRun>();
  const events = new Map<string, number>();
  for (const dir of await readdir(join(root, 'runs'), { withFileTypes: true })) {
    if (!dir.isDirectory()) continue;
    const state = await readRunState(root, dir.name);
    if (!state) continue;
    runs.set(state.run.id, state.run);
    events.set(state.run.id, state.events.length);
  }
  // The same view the store answers through; retention reads no events.
  const view = createTransactionView(runs, [], getCodebase, new Map());
  return { runs, events, listRunFilesRetention: days => view.listRunFilesRetention(days) };
}
