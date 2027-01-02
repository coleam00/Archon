/**
 * Whose a run's stored workflow files are, and whether they are still there.
 *
 * Several Archon homes can open one database, and a run's files live in the home that stored
 * them. Only that home can tell missing files from files it never had, so every path that would
 * settle, refuse or skip a run over missing files asks {@link locateRunSource}.
 */
import { readStoreId } from '@archon/paths/server-discovery';
import { readExecutionOwner, readWorkflowSourceState } from '../schemas/run-metadata';
import type { WorkflowSourceMetadata } from '../schemas/run-metadata';
import type { WorkflowRun } from '../schemas/workflow-run';
import type { IWorkflowStore } from '../store';
import { isSourceReadFailure, WorkflowSourceGoneError } from './integrity';
import { assertRecordedEntry } from './store';

export type RunSourceWhereabouts =
  /** This home may read the files. Anything else wrong with them is for that read to report. */
  | { kind: 'here' }
  /** This home stored them, or no other can have, and they are missing: no resume works again. */
  | { kind: 'gone'; error: WorkflowSourceGoneError }
  /** Another home stored them. `host` is where the run last ran, when it says. */
  | { kind: 'other_home'; host: string | undefined }
  /** They are missing here, and the run does not say which home has them. */
  | { kind: 'home_unknown'; path: string };

/**
 * Whether another Archon home stored this source, so only that home says what becomes of its runs:
 * it may have other files than this one can see, and another Archon version.
 */
export const isOtherHomesSource = ({ home_id: home }: WorkflowSourceMetadata): boolean =>
  home !== undefined && home !== readStoreId();

/**
 * Where the stored workflow files of `run` are, as this home can tell. The home is compared
 * before any file is looked at: another home's files can be readable here, as on a shared disk,
 * and the run is still that home's to continue.
 */
export async function locateRunSource(
  store: Pick<IWorkflowStore, 'canBeShared'>,
  run: Pick<WorkflowRun, 'metadata'>
): Promise<RunSourceWhereabouts> {
  const state = readWorkflowSourceState(run.metadata);
  if (state.kind !== 'recorded') return { kind: 'here' };
  if (isOtherHomesSource(state.record))
    return { kind: 'other_home', host: readExecutionOwner(run.metadata)?.host };
  const error = await missingEntry(state.record);
  if (error === undefined) return { kind: 'here' };
  return state.record.home_id === undefined && store.canBeShared()
    ? { kind: 'home_unknown', path: error.path }
    : { kind: 'gone', error };
}

/**
 * Whether the stored files of `run`, which `error` kept this process from reading, may be read
 * again: a failed read, or files missing in a home that cannot say they are gone. An executor then
 * pauses the run instead of failing it.
 */
export async function sourceCanReturn(
  store: Pick<IWorkflowStore, 'canBeShared'>,
  run: Pick<WorkflowRun, 'metadata'>,
  error: unknown
): Promise<boolean> {
  return error instanceof WorkflowSourceGoneError
    ? (await locateRunSource(store, run)).kind !== 'gone'
    : isSourceReadFailure(error);
}

/**
 * The missing store entry, or missing link to it, of a recorded source. Undefined for a capture
 * from before the store, and for any other failure (a replaced link, an unreadable directory).
 */
async function missingEntry({
  root,
  store_key: key,
}: WorkflowSourceMetadata): Promise<WorkflowSourceGoneError | undefined> {
  if (key === undefined) return undefined;
  try {
    await assertRecordedEntry(root, key);
    return undefined;
  } catch (error) {
    return error instanceof WorkflowSourceGoneError ? error : undefined;
  }
}
