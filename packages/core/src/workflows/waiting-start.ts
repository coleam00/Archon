import type { StartReceiptInspection } from '@archon/workflows/resource-start-store';
import {
  formOfSource,
  type ResourceStartBindingIntent,
} from '@archon/workflows/schemas/resource-start';
import { rebuildAsksSettledStart } from './asks-settled';
import { rebuildRunFailedStart } from './run-failed';
import {
  rebuildRunEndedStart,
  startRevision,
  type OnBinding,
  type RebuiltStart,
} from './run-ended';
import { type RebuildReads } from './rebuild-reads';
import { startFileKey, type StartFiles } from './trigger-files';

/** A waiting start's receipt, and its binding as recorded. */
export interface WaitingStart {
  receipt: Pick<
    StartReceiptInspection,
    'sourceActor' | 'sourceInstanceId' | 'itemKey' | 'retries' | 'firedSource'
  >;
  bindingRevision: string | null;
  intent: ResourceStartBindingIntent;
}

export type StartFile =
  /**
   * Run it as it is: with the file that made it, unchanged since (its recorded revision), when
   * it has one; undefined for a start no `on` file made, or whose file is gone.
   */
  | { keep: OnBinding | undefined }
  /** Its own file does not read, or two files register it: it waits for the operator. */
  | { unknown: Error }
  /** Its file can no longer start it. */
  | { refused: Extract<RebuiltStart, { refused: unknown }>['refused'] }
  /** Its file changed, or it recorded no revision of it: rebuild it from this file. */
  | { changed: OnBinding };

/**
 * The trigger file registering a start a run's end or settled asks caused: the file
 * registering its `sourceInstanceId` on its host. `none` when its source is another cause or
 * no file registers it; `unknown` when its own file does not read or two files register it;
 * `refused` when the file now binds another start.
 */
export function registeredStartFile(
  start: Pick<WaitingStart, 'receipt' | 'intent'>,
  files: StartFiles
):
  | { file: OnBinding }
  | { none: true }
  | { unknown: Error }
  | Extract<StartFile, { refused: unknown }> {
  const { receipt, intent } = start;
  const form = formOfSource(receipt.sourceActor?.source);
  if (form === undefined) return { none: true };
  const entries = files.byStart.get(startFileKey(receipt.sourceInstanceId, intent.hostId)) ?? [];
  const [entry] = entries;
  if (!entry) return { none: true };
  if (entries.length > 1)
    return {
      unknown: new Error(
        `${String(entries.length)} trigger files register '${receipt.sourceInstanceId}' on host '${intent.hostId}'`
      ),
    };
  if ('unreadable' in entry) return { unknown: entry.unreadable };
  const file = entry.binding;
  if (!file || !(form in file) || file.binding.bindingId !== intent.bindingId)
    return {
      refused: {
        reason: 'launch_preparation_failed',
        detail: `the trigger file of '${receipt.sourceInstanceId}' now binds another start`,
      },
    };
  return { file };
}

/**
 * The trigger file a retry of a start a run caused may start from: the file registering it,
 * unchanged since the start was recorded (its revision). A removed, changed or rebound file
 * refuses it, since a retry starts only the binding as it was refused; `unknown` when its file
 * does not read or two files register it. One rule for the retry when it is asked for
 * (`retryRefusedStart`) and while it waits (`startFile`).
 */
export function retryStartFile(
  start: Pick<WaitingStart, 'receipt' | 'intent' | 'bindingRevision'>,
  files: StartFiles
): { file: OnBinding } | Extract<StartFile, { unknown: unknown } | { refused: unknown }> {
  const found = registeredStartFile(start, files);
  const refused = (detail: string) => ({
    refused: { reason: 'launch_preparation_failed' as const, detail },
  });
  if ('none' in found)
    return refused(
      `no trigger file registers '${start.receipt.sourceInstanceId}' on host '${start.intent.hostId}' any more: the binding was removed`
    );
  if (!('file' in found)) return found;
  if (startRevision(found.file) !== start.bindingRevision)
    return refused(`${found.file.file} changed since the start was refused`);
  return found;
}

/**
 * Whether a waiting start a run's end or settled asks caused still matches its trigger
 * file (`registeredStartFile`). One comparison decides it, the file's revision
 * (`startRevision`, over `binding` and `on`) against the start's recorded one; a revision
 * recorded before it covered `on`, or none, differs, so such a start is rebuilt once. A file
 * of another source never affects the answer. A start with no file is kept as it is, and
 * other sources' starts keep the binding their receipt froze. A retry (`retries`) of a start
 * a run caused is never rebuilt and never runs without its file: `retryStartFile` decides it.
 */
export function startFile(start: WaitingStart, files: StartFiles): StartFile {
  if (
    start.receipt.retries !== null &&
    formOfSource(start.receipt.sourceActor?.source) !== undefined
  ) {
    const found = retryStartFile(start, files);
    return 'file' in found ? { keep: found.file } : found;
  }
  const found = registeredStartFile(start, files);
  if ('none' in found) return { keep: undefined };
  if (!('file' in found)) return found;
  return startRevision(found.file) === start.bindingRevision
    ? { keep: found.file }
    : { changed: found.file };
}

/** A waiting start as its changed file builds it now, through the matcher's own pieces. */
export function rebuildStart(
  file: OnBinding,
  start: WaitingStart,
  reads: RebuildReads
): Promise<RebuiltStart> {
  if ('runEnded' in file) return rebuildRunEndedStart(file, start.receipt, start.intent, reads);
  if ('runFailed' in file) return rebuildRunFailedStart(file, start.receipt, start.intent, reads);
  return rebuildAsksSettledStart(file, start.receipt, start.intent, reads);
}
