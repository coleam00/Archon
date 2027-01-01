/**
 * The selected store opened for inspection only. No data is created, migrated, recovered or
 * written: SQLite is opened read-only, PostgreSQL in read-only transactions, and the file
 * store is read from its committed logs without its lock. A store that does not exist yet
 * is reported absent, not created. Reading a SQLite WAL database uses its `-shm` index, as
 * any SQLite reader does; that index holds no data.
 */
import { pathBytes } from '@archon/paths/path-bytes';
import { getFileStoreRoot } from '@archon/paths/archon-paths';
import type { IWorkflowStore } from '@archon/workflows/store';
import { fileStoreEventRetention, readFileStoreSnapshot } from '@archon/workflows/file-store';
import type { ArchonStoreKind } from '@archon/paths';
import { loadOpenedStoreKind } from '../../config/store-selection';
import type { NamedRunReads } from '../../workflows/start-state';
import { codebaseRowSchema } from '../../schemas/codebase';
import type { DatabaseStorage } from '../../db/database-storage';

/** What a store keeps on disk and the event rows it holds; the database's shape is the one. */
export type StoreStorage = DatabaseStorage;

export type InspectionStore = Pick<
  IWorkflowStore,
  | 'canBeShared'
  | 'listRunFilesRetention'
  | 'retireRunFiles'
  | 'countRunEventsPastRetention'
  | 'deleteRunEventsPastRetention'
  | 'getCodebase'
  | 'getProjectByKey'
  | keyof NamedRunReads
>;

export interface StoreInspection {
  kind: ArchonStoreKind;
  store: InspectionStore;
  measure(): Promise<StoreStorage>;
}

/** The writes exist in the type because the retention pass's store has them. */
const refuse = (write: string) => async (): Promise<never> => {
  throw new Error(`This store was opened for inspection; it ${write}`);
};
const refuseRetire: IWorkflowStore['retireRunFiles'] = refuse('retires no run files');
const refuseEventDelete: IWorkflowStore['deleteRunEventsPastRetention'] =
  refuse('removes no event rows');

export async function openStoreForInspection(): Promise<StoreInspection | { absent: string }> {
  const kind = await loadOpenedStoreKind();
  if (kind === 'files') return inspectFileStore();
  const [{ getDatabase }, { DatabaseAbsentError }] = await Promise.all([
    import('../../db/connection'),
    import('../../db/adapters/read-only'),
  ]);
  try {
    // PostgreSQL checks its schema on the first query: run one, so a refusal comes from here.
    await getDatabase({ readOnly: true }).query('SELECT 1');
  } catch (error) {
    if (error instanceof DatabaseAbsentError) return { absent: error.path };
    throw error;
  }
  const [
    { listRunFilesRetention, countRunEventsPastRetention },
    { canBeShared, getWorkflowRun },
    { getCodebase },
    { getProjectByKey },
    { measureDatabaseStorage },
    { findStart, getStartReceipt },
    { getResourceStartRequest },
  ] = await Promise.all([
    import('../../db/workflow-run-writes'),
    import('../../db/workflow-run-reads'),
    import('../../db/codebases'),
    import('../../db/codebase-project-key'),
    import('../../db/database-storage'),
    import('../../db/start-receipt-reads'),
    import('../../db/resource-starts'),
  ]);
  return {
    kind,
    store: {
      canBeShared,
      listRunFilesRetention,
      retireRunFiles: refuseRetire,
      countRunEventsPastRetention,
      deleteRunEventsPastRetention: refuseEventDelete,
      getCodebase,
      getProjectByKey,
      getWorkflowRun,
      findStart,
      getStartReceipt,
      getResourceStartRequest,
    },
    measure: measureDatabaseStorage,
  };
}

async function inspectFileStore(): Promise<StoreInspection | { absent: string }> {
  const root = getFileStoreRoot();
  const { readFileHostCodebases } = await import('../../workflows/file-host');
  const { projectsByKey } = await import('../../db/codebase-project-key');
  const getCodebase: IWorkflowStore['getCodebase'] = async id => {
    const row = (await readFileHostCodebases(root)).find(codebase => codebase.id === id);
    return row ? codebaseRowSchema.parse(row) : null;
  };
  const snapshot = await readFileStoreSnapshot(root, getCodebase);
  if (snapshot === 'absent') return { absent: root };
  return {
    kind: 'files',
    store: {
      canBeShared: () => false,
      listRunFilesRetention: days => snapshot.listRunFilesRetention(days),
      retireRunFiles: refuseRetire,
      countRunEventsPastRetention: fileStoreEventRetention,
      deleteRunEventsPastRetention: refuseEventDelete,
      getCodebase,
      getProjectByKey: async key =>
        projectsByKey(await readFileHostCodebases(root)).get(key) ?? null,
      getWorkflowRun: async id => snapshot.runs.get(id) ?? null,
      ...snapshot.starts,
    },
    measure: async () => {
      // A deleted run's rows have no owner, as SQL's LEFT JOIN leaves them.
      const eventsByOwner = [...snapshot.events].map(([id, events]) => {
        const run = snapshot.runs.get(id);
        return {
          output_root: run?.output_root ?? null,
          codebase_id: run?.codebase_id ?? null,
          events,
        };
      });
      return {
        paths: [root],
        bytes: await pathBytes(root),
        events: eventsByOwner.reduce((sum, owner) => sum + owner.events, 0),
        eventsByOwner,
        // The file store's logs are append-only: `events` has every event, and none goes.
        archivedEvents: 0,
        deletedRunEvents: 0,
      };
    },
  };
}
